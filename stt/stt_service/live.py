"""Live rolling-window transcription (ported from E:\\webServer\\StvisionSTT\\live_mic.py).

Every update decodes the whole current buffer. Once the buffer is longer than WINDOW_MAX_S and has
more than one segment, every segment but the last is committed ("final") and the buffer is cut at the
end of the second-to-last one; the last segment stays live ("partial").

Two additions to the prototype so the buffer never grows without bound in a long meeting:
- no speech in a buffer longer than WINDOW_MAX_S → keep only its last KEEP_SILENCE_S;
- a single segment in a buffer longer than FORCE_COMMIT_S → commit it whole.

A backlog (e.g. minutes of audio resent at once after a reconnect) is decoded at most MAX_DECODE_S
from the buffer head per GPU hold: each chunk commits what it can, releases the lock, and the runner
loops without the 1 s throttle until the backlog is gone.
"""
import asyncio
import threading
import time

import numpy as np

from .text_filter import clean_segments

SR = 16000
STEP_S = 1.0
WINDOW_MAX_S = 15.0
FORCE_COMMIT_S = 30.0
KEEP_SILENCE_S = 1.0
MIN_DECODE_S = 0.5
MAX_DECODE_S = 30.0  # audio per live decode (one GPU hold, ~0.5 s with turbo beam 1)


class LiveSession:
    """Pure buffer logic. transcribe(audio float32) -> [(start_s, end_s, text)] relative to the buffer."""

    def __init__(self, transcribe):
        self._transcribe = transcribe
        self._buf = np.zeros(0, dtype=np.float32)
        self._carry = b""
        self.offset_ms = 0  # session time of the buffer's first sample
        self._new = 0  # samples added since the last decode
        self._prev_final = None
        self._truncated = False  # the last take() left audio behind (backlog)
        self._mutex = threading.Lock()  # feed (event loop) vs decode/cut (worker thread)

    @property
    def buffer_samples(self):
        return len(self._buf)

    def add_pcm(self, data):
        with self._mutex:
            data = self._carry + bytes(data)
            cut = len(data) - (len(data) % 2)
            self._carry = data[cut:]
            if cut:
                x = np.frombuffer(data[:cut], dtype="<i2").astype(np.float32) / 32768.0
                self._buf = np.concatenate([self._buf, x])
                self._new += len(x)

    def has_new_audio(self):
        return self._new > 0 and len(self._buf) >= SR * MIN_DECODE_S

    def backlogged(self):
        return len(self._buf) > MAX_DECODE_S * SR

    def _ms(self, t):
        return self.offset_ms + int(round(t * 1000))

    def _cut(self, t_s):
        with self._mutex:
            n = min(len(self._buf), max(0, int(round(t_s * SR))))
            self._buf = self._buf[n:]
            self.offset_ms += int(round(n * 1000 / SR))

    def _final(self, segs):
        out = clean_segments([{"startMs": self._ms(s), "endMs": self._ms(e), "text": t} for s, e, t in segs if t],
                             prev_text=self._prev_final)
        if out:
            self._prev_final = out[-1]["text"]
        return {"type": "final", "segments": out}

    def take(self):
        """Snapshot the head of the buffer (<= MAX_DECODE_S) for the next decode."""
        with self._mutex:
            n = min(len(self._buf), int(MAX_DECODE_S * SR))
            self._truncated = n < len(self._buf)
            self._new = len(self._buf) - n  # audio left behind still counts as new
            return self._buf[:n]

    def decode(self, audio=None):
        """Decode the latest buffer (caller holds the GPU lock). Returns the messages to send."""
        if audio is None:
            audio = self.take()
        segs = [s for s in self._transcribe(audio) if s[2].strip()]
        dur = len(audio) / SR
        backlog = self._truncated  # more audio follows this chunk: commit everything we can
        msgs = []
        if dur > WINDOW_MAX_S and len(segs) > 1:
            msgs.append(self._final(segs[:-1]))
            cut = segs[-2][1]
            tail = [(s - cut, e - cut, t) for s, e, t in segs[-1:]]
            self._cut(cut)
            segs = tail
        elif (dur > FORCE_COMMIT_S or backlog) and len(segs) == 1:
            msgs.append(self._final(segs))
            self._cut(segs[0][1])
            segs = []
        elif (dur > WINDOW_MAX_S or backlog) and not segs:
            self._cut(dur - KEEP_SILENCE_S)
        start = self._ms(segs[0][0]) if segs else self.offset_ms
        msgs.append({"type": "partial", "text": " ".join(t.strip() for _, _, t in segs), "startMs": start})
        return msgs

    def flush(self):
        """End of session: the tail becomes a last final; the buffer is emptied."""
        with self._mutex:
            audio = self._buf
            self._new = 0
            self._truncated = False
        segs = self._transcribe(audio) if len(audio) >= SR * 0.1 else []
        msg = self._final([s for s in segs if s[2].strip()])
        self._cut(len(audio) / SR)
        return [msg]


class LiveRunner:
    """Drives one LiveSession: at most one decode at a time; audio that arrives meanwhile is merged
    into the next decode (never queued as separate work). Decodes run in a thread under the GPU lock."""

    def __init__(self, session, lock, send, step=STEP_S, on_error=None):
        self.session = session
        self.on_error = on_error  # async fn(exc): a failed decode ends the session (no silent retries)
        self.error = None
        self.lock = lock
        self.send = send
        self.step = step
        self._task = None
        self._last = 0.0
        self._fed_at = 0.0
        self._first_new_at = None  # arrival of the oldest audio not yet taken by a decode
        self._times = threading.Lock()
        self.decoded_input_at = 0.0  # arrival time of the newest sample in the last decode
        self.decoded_oldest_at = 0.0  # arrival time of the oldest new sample in the last decode
        self._closed = False

    async def feed(self, data):
        if self._closed:
            return
        now = time.monotonic()
        with self._times:
            self.session.add_pcm(data)
            self._fed_at = now
            if self._first_new_at is None:
                self._first_new_at = now
        if self._task is None or self._task.done():
            self._task = asyncio.get_running_loop().create_task(self._loop())

    def _locked(self, fn):
        with self.lock.hold("live"):
            return fn()

    def _decode_locked(self):
        with self.lock.hold("live"):
            with self._times:  # the buffer snapshot and its arrival times are taken together
                newest, oldest = self._fed_at, self._first_new_at
                self._first_new_at = None
                audio = self.session.take()
            return self.session.decode(audio), newest, oldest

    async def _loop(self):
        while not self._closed and self.session.has_new_audio():
            wait = 0 if self.session.backlogged() else self._last + self.step - time.monotonic()
            if wait > 0:
                await asyncio.sleep(wait)
                if self._closed:
                    return
            self._last = time.monotonic()
            try:
                msgs, newest, oldest = await asyncio.to_thread(self._decode_locked)
            except Exception as e:  # noqa: BLE001
                self.error = e
                self._closed = True
                if self.on_error is not None:
                    await self.on_error(e)
                return
            self.decoded_input_at = newest
            self.decoded_oldest_at = oldest if oldest is not None else newest
            for m in msgs:
                await self.send(m)

    async def end(self):
        """Finish the running decode, then flush the tail as the last final."""
        self._closed = True
        if self._task is not None:
            await self._task
        if self.error is not None:
            return
        while self.session.backlogged():  # bounded holds for a backlog, then the tail
            try:
                msgs, _, _ = await asyncio.to_thread(self._decode_locked)
            except Exception as e:  # noqa: BLE001 — same handling as a failed live decode
                self.error = e
                if self.on_error is not None:
                    await self.on_error(e)
                return
            for m in msgs:
                await self.send(m)
        for m in await asyncio.to_thread(self._locked, self.session.flush):
            await self.send(m)

    async def cancel(self):
        self._closed = True
        if self._task is not None and not self._task.done():
            try:
                await self._task
            except Exception:
                pass
