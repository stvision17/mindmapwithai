import json
import os

import numpy as np
import pytest

from stt_service.diarize import SINGLE_SPEAKER_COS, cluster, estimate_speakers, fill_short

DIM = 192


def centers(k, rng):
    q, _ = np.linalg.qr(rng.normal(size=(DIM, k)))
    return q.T  # k orthonormal directions


def group(c, n, rng, noise=0.08):
    x = c[None, :] + rng.normal(scale=noise / np.sqrt(DIM) * 4, size=(n, DIM))
    return x / np.linalg.norm(x, axis=1, keepdims=True)


def test_two_clear_groups():
    rng = np.random.default_rng(1)
    c = centers(2, rng)
    X = np.vstack([group(c[0], 10, rng), group(c[1], 8, rng)])
    lab = cluster(X, 2)
    assert len(set(lab[:10])) == 1 and len(set(lab[10:])) == 1 and lab[0] != lab[10]


def test_estimate_speakers_three_groups():
    rng = np.random.default_rng(2)
    c = centers(3, rng)
    X = np.vstack([group(c[i], 8, rng) for i in range(3)])
    assert estimate_speakers(X) == 3


def test_estimate_single_speaker():
    rng = np.random.default_rng(3)
    c = centers(1, rng)
    X = group(c[0], 20, rng)
    assert estimate_speakers(X, max_speakers=4) == 1


def test_attendee_count_is_upper_bound():
    rng = np.random.default_rng(4)
    c = centers(3, rng)
    X = np.vstack([group(c[i], 8, rng) for i in range(3)])
    assert estimate_speakers(X, max_speakers=2) == 2


def test_tiny_inputs():
    assert estimate_speakers(np.zeros((0, DIM))) == 0
    rng = np.random.default_rng(5)
    assert estimate_speakers(group(centers(1, rng)[0], 1, rng)) == 1
    assert estimate_speakers(np.vstack([group(c, 4, rng) for c in centers(3, rng)]), max_speakers=1) == 1


def test_threshold_is_a_cosine():
    assert 0.0 < SINGLE_SPEAKER_COS < 1.0


MEETING = r"E:\webServer\StvisionSTT\meeting"


@pytest.mark.local
@pytest.mark.gpu
def test_real_meeting_estimates_three():
    npy = os.path.join(MEETING, "audio16k.npy")
    js = os.path.join(MEETING, "large-v3-turbo_offline.json")
    if not (os.path.isfile(npy) and os.path.isfile(js)):
        pytest.skip("real meeting data not on this PC")
    from stt_service.diarize import EcapaEmbedder

    audio = np.load(npy)
    segs = json.load(open(js, encoding="utf-8"))
    clips = [audio[int(s["start"] * 16000): int(s["end"] * 16000)] for s in segs if s["end"] - s["start"] >= 1.0]
    X = EcapaEmbedder().embed(clips)
    assert estimate_speakers(X) == 3
