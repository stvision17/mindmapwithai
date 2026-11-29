"""Full pass over a recording: transcribe (per VAD window) + speaker split, with progress.

The GPU lock is taken once per window (<= gpu.WINDOW_MAX_S = 20 s of audio, about 2 s of GPU), never for the whole file, so a live update
waits for at most one window.
"""
import os

from .diarize import MIN_EMBED_S, assign_speakers
from .text_filter import clean_segments

SR = 16000
FINAL_BEAM = 5
TRANSCRIBE_SHARE = 85  # progress % spent transcribing; the rest is the speaker split


def run_job(engine, req, progress=None, state=None):
    """req: {audioPath, maxSpeakers, hotwords, model}. Returns {segments, speakers}.

    progress(int 0..100) and state(str) are optional callbacks.
    """
    progress = progress or (lambda p: None)
    state = state or (lambda s: None)
    path = req["audioPath"]
    if not os.path.isfile(path):
        raise FileNotFoundError(f"audio file not found: {path}")
    model = req.get("model") or "large-v3-turbo"
    hotwords = ", ".join(h.strip() for h in (req.get("hotwords") or []) if h and h.strip()) or None

    state("transcribing")
    progress(0)
    audio = engine.load_audio(path)
    # load outside the GPU lock (a live update must not wait for a load); large-v3 may fall back to turbo
    model = engine.prepare(model) or model
    windows = engine.split(audio)
    total = sum(e - s for s, e in windows) or 1
    done = 0
    raw = []
    for wi, (s0, s1) in enumerate(windows):
        with engine.lock.hold("batch"):
            segs = engine.transcribe(model, audio[s0:s1], beam_size=FINAL_BEAM, hotwords=hotwords)
        off = s0 / SR
        for a, b, text in segs:
            if text.strip():
                raw.append({"startMs": int(round((off + a) * 1000)), "endMs": int(round((off + b) * 1000)),
                            "text": text.strip(), "_w": wi})
        done += s1 - s0
        progress(int(TRANSCRIBE_SHARE * done / total))

    segments = clean_segments(raw)  # keeps extra keys, so each segment still knows its window
    seg_win = [s["_w"] for s in segments]
    segments = [{k: v for k, v in s.items() if k != "_w"} for s in segments]

    state("diarizing")
    max_speakers = req.get("maxSpeakers")
    if max_speakers == 1 or not segments:
        out = [{**s, "speaker": 0} for s in segments]
        progress(100)
        return {"segments": out, "speakers": 1 if out else 0}

    engine.prepare_embed()
    # ECAPA under the same lock, one window at a time
    embedded_idx, embs = [], []
    by_win = {}
    for i, (s, wi) in enumerate(zip(segments, seg_win)):
        if (s["endMs"] - s["startMs"]) / 1000 >= MIN_EMBED_S:
            by_win.setdefault(wi, []).append(i)
    n_win = max(len(by_win), 1)
    for k, (wi, idx) in enumerate(sorted(by_win.items())):
        clips = [audio[int(segments[i]["startMs"] * SR / 1000): int(segments[i]["endMs"] * SR / 1000)] for i in idx]
        with engine.lock.hold("batch"):
            e = engine.embed(clips)
        embedded_idx.extend(idx)
        embs.extend(list(e))
        progress(TRANSCRIBE_SHARE + int((100 - TRANSCRIBE_SHARE - 1) * (k + 1) / n_win))
    out, n = assign_speakers(segments, embs, embedded_idx, max_speakers)
    progress(100)
    return {"segments": out, "speakers": n}
