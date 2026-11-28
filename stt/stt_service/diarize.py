"""Speaker split: ECAPA embeddings + spectral clustering, with an estimated speaker count.

Ported from E:\\webServer\\StvisionSTT\\meeting_diarize.py.
"""
import numpy as np

MIN_EMBED_S = 1.0
MAX_SPEAKERS = 6
# One speaker when the two halves of a k=2 split still sound alike: cosine between the two cluster
# centroids >= this. Independent of talk share (the mean pairwise cosine was not: one voice at 85% of
# the segments pushed it towards 1). Calibrated 2026-11-28 (task-1 report, fix round 3):
# sample_ko.wav (one TTS voice) 0.812; the 3-person meeting 0.651-0.657, and 0.632-0.657 with the main
# voice subsampled to 85-95% share.
SINGLE_SPEAKER_COS = 0.75
# A cluster holding fewer than this share of the embedded segments is an outlier group (odd clips:
# coughs, very short low-level replies), not a speaker; its segments join the nearest real speaker.
# Found on the 2026-11-28 meeting with 20 s windows: a 3-segment group (0.4%) made the eigengap say 4.
MIN_CLUSTER_FRAC = 0.02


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


def split_centroid_cos(X):
    """Cosine between the centroids of a k=2 spectral split."""
    X = _normalize(X)
    lab = np.asarray(cluster(X, 2))
    c = _normalize(np.array([X[lab == k].mean(axis=0) for k in (0, 1)]))
    return float(c[0] @ c[1])


def cluster(X, n):
    """Labels 0..n-1 for each embedding."""
    if n <= 1 or len(X) <= n:
        return np.zeros(len(X), dtype=int) if n <= 1 else np.arange(len(X))
    from sklearn.cluster import SpectralClustering

    return SpectralClustering(n_clusters=n, affinity="precomputed", random_state=0).fit_predict(affinity(X))


def estimate_speakers(X, max_speakers=None):
    """N = 1 if a two-way split still sounds alike (split_centroid_cos), else the eigengap of the normalized Laplacian over 2..kmax.

    max_speakers (the attendee count) is only an upper bound: listed attendees may not speak.
    """
    n = len(X)
    if n == 0:
        return 0
    cap = MAX_SPEAKERS if max_speakers is None else max(1, min(MAX_SPEAKERS, max_speakers))
    if n == 1 or cap == 1 or split_centroid_cos(X) >= SINGLE_SPEAKER_COS:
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


def speaker_labels(X, max_speakers=None):
    """Estimate N, cluster, then fold outlier groups (< MIN_CLUSTER_FRAC of segments) into real speakers."""
    X = _normalize(X)
    n = estimate_speakers(X, max_speakers)
    labels = np.asarray(cluster(X, n))
    if n <= 1:
        return labels
    sizes = np.bincount(labels, minlength=n)
    tiny = [k for k in range(n) if sizes[k] < MIN_CLUSTER_FRAC * len(X)]
    n2 = n - len(tiny)
    if not tiny or n2 < 1:
        return labels
    keep = ~np.isin(labels, tiny)
    lk = np.asarray(cluster(X[keep], n2))
    cent = _normalize(np.array([X[keep][lk == k].mean(axis=0) for k in range(n2)]))
    out = np.empty(len(X), dtype=int)
    out[keep] = lk
    out[~keep] = np.argmax(X[~keep] @ cent.T, axis=1)
    return out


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
    labels = speaker_labels(X, max_speakers)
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
