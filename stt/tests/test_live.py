from conftest import SR, pcm
from stt_service.live import LiveSession


class Scripted:
    """Fake transcriber: returns the scripted answers in order, then repeats the last one."""

    def __init__(self, *answers):
        self.answers = list(answers)
        self.lengths = []

    def __call__(self, audio):
        self.lengths.append(len(audio))
        return self.answers.pop(0) if len(self.answers) > 1 else self.answers[0]


def test_partial_then_commit_after_window():  # >15 s buffer with 2 segments → one final, tail stays partial
    t = Scripted([(0.0, 7.0, "첫 문장"), (7.5, 15.5, "둘째 문장")], [(0.4, 9.0, "둘째 문장 계속")])
    s = LiveSession(t)
    s.add_pcm(pcm(16))
    assert s.decode() == [
        {"type": "final", "segments": [{"startMs": 0, "endMs": 7000, "text": "첫 문장"}]},
        {"type": "partial", "text": "둘째 문장", "startMs": 7500},
    ]
    assert s.buffer_samples == 9 * SR  # cut at the end of the committed segment
    s.add_pcm(pcm(1))
    assert s.decode() == [{"type": "partial", "text": "둘째 문장 계속", "startMs": 7400}]
    assert t.lengths[-1] == 10 * SR  # only the latest buffer is decoded


def test_short_buffer_only_partial():
    s = LiveSession(Scripted([(0.0, 3.0, "하나"), (3.0, 6.0, "둘")]))
    s.add_pcm(pcm(6))
    assert s.decode() == [{"type": "partial", "text": "하나 둘", "startMs": 0}]


def test_end_flushes_tail_as_final():
    s = LiveSession(Scripted([(0.2, 2.8, "끝 문장")]))
    s.add_pcm(pcm(3))
    s.decode()
    assert s.flush() == [{"type": "final", "segments": [{"startMs": 200, "endMs": 2800, "text": "끝 문장"}]}]
    assert s.flush() == [{"type": "final", "segments": []}]  # nothing left


def test_silence_does_not_grow_buffer():
    s = LiveSession(Scripted([]))
    s.add_pcm(pcm(20))
    assert s.decode() == [{"type": "partial", "text": "", "startMs": 19000}]
    assert s.buffer_samples == 1 * SR
    s.add_pcm(pcm(2))
    s.decode()
    assert s.offset_ms + s.buffer_samples * 1000 // SR == 22000


def test_one_long_segment_is_force_committed():
    s = LiveSession(Scripted([(0.0, 31.0, "아주 긴 문장")]))
    s.add_pcm(pcm(31.5))
    msgs = s.decode()
    assert msgs[0] == {"type": "final", "segments": [{"startMs": 0, "endMs": 31000, "text": "아주 긴 문장"}]}
    assert msgs[1] == {"type": "partial", "text": "", "startMs": 31000}
    assert s.buffer_samples == SR // 2


def test_odd_sized_frames_keep_alignment():
    s = LiveSession(Scripted([]))
    data = pcm(1)
    s.add_pcm(data[:3])
    assert s.buffer_samples == 1
    s.add_pcm(data[3:])
    assert s.buffer_samples == SR


def test_finals_are_filtered():
    s = LiveSession(Scripted([(0.0, 3.0, "하하하하하하하하"), (3.0, 16.0, "본론")]))
    s.add_pcm(pcm(16))
    assert s.decode()[0] == {"type": "final", "segments": []}
