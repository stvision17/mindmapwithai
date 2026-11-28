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
    """The service's own path (VAD windows → turbo → filter → ECAPA → estimate) on the real 3-person meeting.

    Nothing is written to the repo; the audio is read from the .npy in place of an ffmpeg decode.
    """
    npy = os.path.join(MEETING, "audio16k.npy")
    if not os.path.isfile(npy):
        pytest.skip("real meeting data not on this PC")
    import time

    from stt_service.batch import run_job
    from stt_service.gpu import WINDOW_MAX_S, Engine

    eng = Engine()
    eng.load_audio = np.load
    holds = []
    real = eng.transcribe

    def timed(*a, **k):
        t = time.monotonic()
        try:
            return real(*a, **k)
        finally:
            holds.append(time.monotonic() - t)

    eng.transcribe = timed
    windows = eng.split(np.load(npy))
    out = run_job(eng, {"audioPath": npy, "maxSpeakers": None, "hotwords": [], "model": "large-v3-turbo"})
    print(f"\nreal meeting: windows={len(windows)} longest={max(b - a for a, b in windows) / 16000:.2f}s "
          f"segments={len(out['segments'])} speakers={out['speakers']} "
          f"lock hold max={max(holds):.2f}s p90={np.percentile(holds, 90):.2f}s")
    assert max(b - a for a, b in windows) <= WINDOW_MAX_S * 16000
    assert out["speakers"] == 3


def test_tiny_outlier_group_is_not_a_speaker():  # 3 voices + 3 odd clips (< 2% of segments) → 3 speakers
    from stt_service.diarize import speaker_labels

    rng = np.random.default_rng(6)
    c = centers(4, rng)
    X = np.vstack([group(c[0], 60, rng), group(c[1], 60, rng), group(c[2], 60, rng), group(c[3], 3, rng)])
    assert estimate_speakers(X) == 4  # the eigengap alone counts the odd clips as a speaker
    lab = speaker_labels(X)
    assert len(set(lab)) == 3 and len(lab) == len(X)
    assert len(set(lab[:60])) == 1 and len(set(lab[60:120])) == 1 and len(set(lab[120:180])) == 1
    assert len({lab[0], lab[60], lab[120]}) == 3


def test_small_meeting_keeps_a_rare_speaker():  # 2% of 20 segments is < 1: nothing is dropped
    from stt_service.diarize import speaker_labels

    rng = np.random.default_rng(7)
    c = centers(2, rng)
    # real ECAPA voices are far less self-similar than TTS (mean cosine ~0.3-0.4): noise=0.3 gives ~0.4
    X = np.vstack([group(c[0], 17, rng, noise=0.3), group(c[1], 3, rng, noise=0.3)])
    assert len(set(speaker_labels(X))) == 2
