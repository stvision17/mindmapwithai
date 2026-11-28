import threading
import time

import numpy as np

from stt_service.gpu import PriorityGpuLock

SR = 16000


def pcm(seconds, value=1000):
    """PCM16LE bytes of a constant signal (the fake models ignore content)."""
    return np.full(int(SR * seconds), value, dtype=np.int16).tobytes()


class FakeEngine:
    """Stand-in for gpu.Engine: no torch, no CUDA. Scripted transcripts and embeddings."""

    def __init__(self, window_s=0.0, windows=None, segments=None, embeddings=None):
        self.lock = PriorityGpuLock()
        self.window_s = window_s
        self.windows = windows
        self.segments = segments if segments is not None else [(0.0, 2.0, "안녕하세요"), (2.5, 3.0, "네")]
        self.embeddings = embeddings
        self.loaded = set()
        self.calls = []
        self.prepared = []
        self.last_load_error = None
        self.mutex = threading.Lock()

    def gpu_available(self):
        return False

    def model_loaded(self):
        return "large-v3-turbo" in self.loaded

    def warm(self):
        self.loaded.add("large-v3-turbo")

    def prepare(self, model):
        self.prepared.append((model, self.lock.held))
        return model

    def prepare_embed(self):
        self.prepared.append(("ecapa", self.lock.held))

    def load_audio(self, path):
        return np.zeros(SR * 10, dtype=np.float32)

    def split(self, audio):
        if self.windows is not None:
            return self.windows
        return [(0, len(audio))]

    def transcribe(self, model, audio, *, beam_size, hotwords=None):
        with self.mutex:
            self.calls.append({"model": model, "n": len(audio), "beam": beam_size, "hotwords": hotwords})
        self.loaded.add(model)
        time.sleep(self.window_s)
        return list(self.segments)

    def embed(self, clips):
        if self.embeddings is not None:
            return self.embeddings[: len(clips)]
        rng = np.random.default_rng(0)
        x = rng.normal(size=(len(clips), 192))
        return x / np.linalg.norm(x, axis=1, keepdims=True)

    def unload_idle(self, in_use):
        pass


import pytest  # noqa: E402


@pytest.fixture(autouse=True)
def _no_stt_secret(monkeypatch):
    """Tests opt in to STT_SECRET explicitly; a developer's own env must not change them."""
    monkeypatch.delenv("STT_SECRET", raising=False)
