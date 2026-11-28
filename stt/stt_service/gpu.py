"""GPU plumbing: CUDA DLL dirs, one priority GPU lock, lazy model holder with idle unload, the Engine.

Nothing here imports torch / faster-whisper at module load; they are imported on first real use.
"""
import os
import site
import subprocess
import threading
import time
from contextlib import contextmanager

import numpy as np

SR = 16000
LIVE_MODEL = "large-v3-turbo"
MODELS = ("large-v3-turbo", "large-v3")
IDLE_UNLOAD_S = 600.0
WAIT_RECHECK_S = 0.5  # belt and braces: waiters re-check the lock state at least this often
BATCH_STARVE_S = 10.0  # a batch window that has waited this long goes before waiting live work
# Free VRAM needed before large-v3 is loaded beside turbo. Measured 2026-11-28 on the RTX 3060: load
# +3616 MiB, beam-5 decode of a 20 s window +370 MiB on top, i.e. ~4.0 GB; ~1 GB margin for the shared
# GPU. Below this, the job runs on turbo and /health shows lastLoadError.
LARGE_V3_MIN_FREE_MB = 5000
WINDOW_MAX_S = 20.0  # batch window: one lock hold; ~2-3 s of GPU with turbo beam 5, so live waits <= that
STT_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ECAPA_DIR = os.path.join(STT_DIR, "models", "ecapa")

_dll_done = False


def setup_cuda_dlls():
    """Windows: make cuBLAS / cuDNN from the nvidia-* pip packages loadable by ctranslate2."""
    global _dll_done
    if _dll_done:
        return
    _dll_done = True
    for sp in site.getsitepackages():
        for sub in ("nvidia/cublas/bin", "nvidia/cudnn/bin"):
            d = os.path.join(sp, sub)
            if os.path.isdir(d):
                if hasattr(os, "add_dll_directory"):
                    os.add_dll_directory(d)
                os.environ["PATH"] = d + os.pathsep + os.environ.get("PATH", "")


class PriorityGpuLock:
    """One GPU, two kinds of work. A waiting "live" holder goes before a waiting "batch" holder, except
    that a batch waiter that has waited batch_starve_s gets the next turn (live work back to back, e.g.
    several busy sessions, must not starve a job forever).

    Batch work takes the lock once per window, so a live update waits for at most one window.
    """

    def __init__(self, batch_starve_s=BATCH_STARVE_S):
        self.batch_starve_s = batch_starve_s
        self._cond = threading.Condition()
        self._held = False
        self._live_waiting = 0
        self._batch_due = False

    def acquire(self, kind):
        # Every wait is bounded (WAIT_RECHECK_S) and every state change that can unblock someone
        # notifies, so the lock can never sleep with no holder left to wake it.
        with self._cond:
            if kind == "live":
                self._live_waiting += 1
                try:
                    while self._held or self._batch_due:
                        self._cond.wait(timeout=WAIT_RECHECK_S)
                finally:
                    self._live_waiting -= 1
            else:
                t0 = time.monotonic()
                while self._held or (self._live_waiting and not self._batch_due):
                    left = t0 + self.batch_starve_s - time.monotonic()
                    if left <= 0 and not self._batch_due:
                        self._batch_due = True  # live waiters now stand back
                        self._cond.notify_all()
                        continue  # re-check: if the lock is free we take it right away
                    self._cond.wait(timeout=WAIT_RECHECK_S if left <= 0 else min(left, WAIT_RECHECK_S))
                self._batch_due = False
            self._held = True

    @property
    def held(self):
        return self._held

    def release(self):
        with self._cond:
            self._held = False
            self._cond.notify_all()

    @contextmanager
    def hold(self, kind):
        self.acquire(kind)
        try:
            yield
        finally:
            self.release()


class ModelHolder:
    """Lazily loaded models by name; each unloads after idle_s without use unless it is in use."""

    def __init__(self, loader, unloader=None, clock=time.monotonic, idle_s=IDLE_UNLOAD_S):
        self._loader = loader
        self._unloader = unloader or (lambda name, model: None)
        self._clock = clock
        self._idle_s = idle_s
        self._models = {}
        self._last = {}
        self._mutex = threading.Lock()  # guards the dicts only; never held during a load
        self._load_locks = {}  # one per model: two callers never double-load, and loading
        # large-v3 never blocks a caller that wants the already-loaded turbo

    def get(self, name):
        with self._mutex:
            if name in self._models:
                self._last[name] = self._clock()
                return self._models[name]
            load_lock = self._load_locks.setdefault(name, threading.Lock())
        with load_lock:
            with self._mutex:
                if name in self._models:
                    self._last[name] = self._clock()
                    return self._models[name]
            model = self._loader(name)
            with self._mutex:
                self._models[name] = model
                self._last[name] = self._clock()
            return model

    def loaded(self):
        return set(self._models)

    def unload_idle(self, in_use):
        """Call while holding the GPU lock (no decode is running)."""
        with self._mutex:
            now = self._clock()
            for name in list(self._models):
                if name in in_use:
                    self._last[name] = now
                elif now - self._last[name] >= self._idle_s:
                    self._unloader(name, self._models.pop(name))
                    del self._last[name]


def ffmpeg_path():
    return os.environ.get("FFMPEG_PATH") or "ffmpeg"


def decode_file(path):
    """Any audio file → float32 16 kHz mono via ffmpeg (torchaudio.load would need torchcodec)."""
    raw = subprocess.run(
        [ffmpeg_path(), "-nostdin", "-loglevel", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"],
        capture_output=True, check=False)
    if raw.returncode != 0:
        raise RuntimeError(f"ffmpeg could not decode {path}: {raw.stderr.decode('utf-8', 'replace').strip()[:300]}")
    return np.frombuffer(raw.stdout, dtype=np.int16).astype(np.float32) / 32768.0


def group_chunks(chunks, max_n):
    """Merge VAD speech chunks ({start, end} samples) into windows of <= max_n samples, cutting in the
    silences between chunks; a single speech run longer than max_n is hard-cut every max_n samples."""
    windows, start, end = [], None, None
    for c in chunks:
        s, e = int(c["start"]), int(c["end"])
        while e - s > max_n:
            if start is not None:
                windows.append((start, end))
                start = None
            windows.append((s, s + max_n))
            s += max_n
        if start is None:
            start, end = s, e
        elif e - start <= max_n:
            end = e
        else:
            windows.append((start, end))
            start, end = s, e
    if start is not None:
        windows.append((start, end))
    return windows


def split_windows(audio, max_s=WINDOW_MAX_S):
    """Sample ranges of <= max_s seconds, cut in VAD silences (hard cut inside speech longer than max_s)."""
    from faster_whisper.vad import VadOptions, get_speech_timestamps

    chunks = get_speech_timestamps(audio, VadOptions(min_silence_duration_ms=500, max_speech_duration_s=max_s - 1))
    return group_chunks(chunks, int(max_s * SR))


class Engine:
    """Real models: faster-whisper (turbo always the live model; large-v3 loads beside it) + ECAPA."""

    def __init__(self):
        self.lock = PriorityGpuLock()
        self.models = ModelHolder(self._load, self._unload)
        self._ecapa = None
        self._ecapa_mutex = threading.Lock()
        self._gpu = None
        self.last_load_error = None  # shown in /health

    # -- status -------------------------------------------------------------------------------------
    def gpu_available(self):
        if self._gpu is None:
            try:
                setup_cuda_dlls()
                import ctranslate2

                self._gpu = ctranslate2.get_cuda_device_count() > 0
            except Exception:
                self._gpu = False
        return self._gpu

    def model_loaded(self):
        return LIVE_MODEL in self.models.loaded()

    def warm(self):
        self.prepare(LIVE_MODEL)

    @staticmethod
    def _free_vram_mb():
        try:
            out = subprocess.run(["nvidia-smi", "--query-gpu=memory.free", "--format=csv,noheader,nounits"],
                                 capture_output=True, text=True, timeout=5).stdout
            return int(out.strip().splitlines()[0])
        except Exception:
            return None  # unknown: try the load and fall back on error

    def prepare(self, model):
        """Load a Whisper model without holding the GPU lock (a load takes seconds; live must not wait).

        Returns the model actually used: large-v3 falls back to turbo when free VRAM is short or its load
        fails (the reason is kept in last_load_error for /health). A turbo load error is raised.
        """
        requested_in = model
        if model != LIVE_MODEL and model not in self.models.loaded():
            free = self._free_vram_mb()
            if free is not None and free < LARGE_V3_MIN_FREE_MB:
                self.last_load_error = (f"{model}: not enough free VRAM ({free} MiB < {LARGE_V3_MIN_FREE_MB} MiB); "
                                        f"used {LIVE_MODEL}")
                model = LIVE_MODEL
        try:
            self.models.get(model)
            if model == requested_in:
                self.last_load_error = None  # the requested model is up: an older error is stale
        except Exception as e:
            self.last_load_error = f"{model}: {type(e).__name__}: {e}"
            if model == LIVE_MODEL:
                raise
            self.last_load_error += f"; used {LIVE_MODEL}"
            model = LIVE_MODEL
            try:
                self.models.get(model)
            except Exception as e2:
                self.last_load_error = f"{model}: {type(e2).__name__}: {e2}"
                raise
        return model

    def prepare_embed(self):
        """Load ECAPA (and import torch/speechbrain) without holding the GPU lock."""
        from .diarize import EcapaEmbedder

        with self._ecapa_mutex:
            if self._ecapa is None:
                self._ecapa = EcapaEmbedder()

    # -- models -------------------------------------------------------------------------------------
    @staticmethod
    def _load(name):
        setup_cuda_dlls()
        from faster_whisper import WhisperModel

        return WhisperModel(name, device="cuda", compute_type="float16")

    @staticmethod
    def _unload(name, model):
        del model
        import gc

        gc.collect()

    def unload_idle(self, in_use):
        with self.lock.hold("batch"):
            self.models.unload_idle(in_use)
            if not in_use and self._ecapa is not None and not self.models.loaded():
                self._ecapa = None
                try:
                    import torch

                    torch.cuda.empty_cache()
                except Exception:
                    pass

    # -- work (callers hold self.lock) --------------------------------------------------------------
    def transcribe(self, model, audio, *, beam_size, hotwords=None):
        try:
            m = self.models.get(model)
        except Exception as e:
            self.last_load_error = f"{model}: {type(e).__name__}: {e}"
            raise
        segs, _ = m.transcribe(audio, language="ko", beam_size=beam_size, vad_filter=True,
                               condition_on_previous_text=False, hotwords=hotwords or None)
        return [(s.start, s.end, s.text.strip()) for s in segs]  # list(): decode happens inside the lock

    def live_transcribe(self, audio, hotwords):
        return self.transcribe(LIVE_MODEL, audio, beam_size=1, hotwords=hotwords)

    def embed(self, clips):
        self.prepare_embed()  # no-op once run_job has prepared it
        return self._ecapa.embed(clips)

    def load_audio(self, path):
        return decode_file(path)

    def split(self, audio):
        return split_windows(audio)
