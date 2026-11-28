"""Speaker split: ECAPA embeddings + spectral clustering, with an estimated speaker count.

Ported from E:\\webServer\\StvisionSTT\\meeting_diarize.py.
"""
import numpy as np

MIN_EMBED_S = 1.0
MAX_SPEAKERS = 6
# Mean pairwise cosine at or above this → one speaker. Calibrated 2026-11-28 (task-1 report):
# sample_ko.wav (one TTS voice) 0.725; the 3-person meeting 0.286. Midpoint, rounded.
SINGLE_SPEAKER_COS = 0.5


def _normalize(X):
    X = np.asarray(X, dtype=np.float64)
    return X / np.maximum(np.linalg.norm(X, axis=1, keepdims=True), 1e-12)


def affinity(X):
    X = _normalize(X)
    return np.clip(X @ X.T, 0.0, 1.0)


def mean_pairwise_cos(X):
    X = _normalize(X)
    n = len(X)
    S = X @ X.T
    return float((S.sum() - np.trace(S)) / (n * (n - 1)))


def cluster(X, n):
    """Labels 0..n-1 for each embedding."""
    if n <= 1 or len(X) <= n:
        return np.zeros(len(X), dtype=int) if n <= 1 else np.arange(len(X))
    from sklearn.cluster import SpectralClustering

    return SpectralClustering(n_clusters=n, affinity="precomputed", random_state=0).fit_predict(affinity(X))


def estimate_speakers(X, max_speakers=None):
    """N = 1 if the voices are all alike, else the eigengap of the normalized Laplacian over 2..kmax.

    max_speakers (the attendee count) is only an upper bound: listed attendees may not speak.
    """
    n = len(X)
    if n == 0:
        return 0
    cap = MAX_SPEAKERS if max_speakers is None else max(1, min(MAX_SPEAKERS, max_speakers))
    if n == 1 or cap == 1 or mean_pairwise_cos(X) >= SINGLE_SPEAKER_COS:
        return 1
    kmax = min(cap, n - 1)
    if kmax < 2:
        return 1
    A = affinity(X)
    d = A.sum(axis=1)
    dm = 1.0 / np.sqrt(np.maximum(d, 1e-12))
    L = np.eye(n) - dm[:, None] * A * dm[None, :]
    lam = np.sort(np.linalg.eigvalsh(L))
    gaps = {k: lam[k] - lam[k - 1] for k in range(2, kmax + 1)}
    return max(gaps, key=gaps.get)


def fill_short(segments):
    """Segments without a speaker take the speaker of the nearest (in time) segment that has one."""
    labelled = [s for s in segments if s.get("speaker") is not None]
    out = []
    for s in segments:
        if s.get("speaker") is None and labelled:
            def gap(o):
                if o["endMs"] <= s["startMs"]:
                    return s["startMs"] - o["endMs"]
                if o["startMs"] >= s["endMs"]:
                    return o["startMs"] - s["endMs"]
                return 0

            s = {**s, "speaker": min(labelled, key=gap)["speaker"]}
        out.append(s)
    return out


def assign_speakers(segments, embeddings, embedded_idx, max_speakers=None):
    """Label segments (those at embedded_idx have rows in embeddings) and return (segments, speaker count)."""
    if not segments:
        return [], 0
    X = np.asarray(embeddings)
    if len(X) == 0:
        return [{**s, "speaker": 0} for s in segments], 1
    n = estimate_speakers(X, max_speakers)
    labels = cluster(X, n)
    # number speakers by first appearance so the transcript reads 0, 1, 2, ...
    order = {}
    for lab in labels:
        order.setdefault(int(lab), len(order))
    by_idx = {i: order[int(lab)] for i, lab in zip(embedded_idx, labels)}
    segs = [{**s, "speaker": by_idx.get(i)} for i, s in enumerate(segments)]
    return fill_short(segs), len(order)


class EcapaEmbedder:
    """speechbrain/spkrec-ecapa-voxceleb on cuda:0, cached under stt/models/ecapa."""

    def __init__(self, savedir=None, device="cuda:0"):
        from .gpu import ECAPA_DIR

        from speechbrain.inference.speaker import EncoderClassifier

        try:
            from speechbrain.utils.fetching import LocalStrategy

            kw = {"local_strategy": LocalStrategy.COPY}
        except Exception:
            kw = {}
        self.device = device
        self.enc = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb",
                                                  savedir=savedir or ECAPA_DIR, run_opts={"device": device}, **kw)

    def embed(self, clips):
        import torch

        out = []
        with torch.no_grad():
            for a in clips:
                e = self.enc.encode_batch(torch.tensor(np.asarray(a, dtype=np.float32))[None].to(self.device))
                v = e.squeeze().cpu().numpy()
                out.append(v / np.linalg.norm(v))
        return np.array(out).reshape(len(out), -1) if out else np.zeros((0, 192))
