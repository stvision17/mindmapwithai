"""Real-GPU smoke tests: turbo on fixtures/sample_ko.wav. Run with -m gpu on the STT PC."""
import asyncio
import os
import re
import subprocess
import time
import wave

import numpy as np
import pytest

FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "sample_ko.wav")
# The script the fixture was synthesised from (E:\webServer\StvisionSTT\make_sample.ps1).
SCRIPT = """오늘 회의는 마인드맵 서비스 2단계 기획 회의입니다. 먼저 지난주 진행 상황을 공유하겠습니다.
1단계 MVP는 11월 28일에 운영 서버에 배포했고, 외부 접속도 정상입니다.
이번 단계에서는 회의 녹음과 실시간 받아쓰기를 만듭니다. 음성 인식은 RTX 3060 PC에서 위스퍼 터보 모델로 처리합니다.
예산은 월 10만 원 이내로 잡았고, 크레딧 사용량은 관리자 화면에서 확인할 수 있습니다.
다음 회의는 12월 5일 금요일 오후 2시입니다. 할 일은 첫째, 녹음 파일 업로드 기능 설계. 둘째, 화자 분리 모델 선정. 셋째, 회의 자료 업로드 검토입니다."""


def norm(t):
    return re.sub(r"[^0-9A-Za-z가-힣]", "", t).lower()


def cer(ref, hyp):
    r, h = norm(ref), norm(hyp)
    prev = list(range(len(h) + 1))
    for i, rc in enumerate(r, 1):
        cur = [i]
        for j, hc in enumerate(h, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rc != hc)))
        prev = cur
    return prev[-1] / len(r)


def load_pcm():
    with wave.open(FIXTURE, "rb") as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2
        return w.readframes(w.getnframes())


@pytest.fixture(scope="module")
def engine():
    from stt_service.gpu import Engine

    e = Engine()
    if not e.gpu_available():
        pytest.skip("no CUDA GPU")
    e.warm()
    return e


@pytest.mark.gpu
def test_sample_ko_transcribes(engine):  # real turbo on fixtures/sample_ko.wav: CER vs known script < 10%
    from stt_service.batch import run_job

    out = run_job(engine, {"audioPath": FIXTURE, "maxSpeakers": None, "hotwords": [], "model": "large-v3-turbo"})
    text = " ".join(s["text"] for s in out["segments"])
    c = cer(SCRIPT, text)
    print(f"\nCER={c:.3f} speakers={out['speakers']}\n{text}")
    assert c < 0.10
    assert out["speakers"] == 1  # one TTS voice


def run_live_sessions(engine, n):
    """n sessions fed sample_ko.wav in real time (250 ms frames). Per partial update, two latencies:
    newest = text ready − arrival of the newest sample in that decode;
    oldest = text ready − arrival of the oldest not-yet-decoded sample (includes the throttle wait)."""
    from stt_service.live import LiveRunner, LiveSession

    data = load_pcm()
    frame = 16000 * 2 // 4
    newest, oldest, finals = [], [], [[] for _ in range(n)]

    async def one(i):
        t0 = time.monotonic()
        runner = []

        async def send(m):
            if m["type"] == "final":
                finals[i].extend(m["segments"])
            else:
                now = time.monotonic()
                newest.append(now - runner[0].decoded_input_at)
                oldest.append(now - runner[0].decoded_oldest_at)

        r = LiveRunner(LiveSession(lambda audio: engine.live_transcribe(audio, None)), engine.lock, send, step=1.0)
        runner.append(r)
        for k, off in enumerate(range(0, len(data), frame)):
            await asyncio.sleep(max(0.0, t0 + (k + 1) * 0.25 - time.monotonic()))
            await r.feed(data[off: off + frame])
        await r.end()

    async def main():
        await asyncio.gather(*(one(i) for i in range(n)))

    asyncio.run(main())

    def stats(xs):
        return f"median={np.median(xs):.3f}s p90={np.percentile(xs, 90):.3f}s max={max(xs):.3f}s"

    gpu = subprocess.run(["nvidia-smi", "--query-gpu=utilization.gpu,memory.used", "--format=csv,noheader"],
                         capture_output=True, text=True).stdout.strip()
    print(f"\n{n} session(s), updates={len(newest)}, GPU after run: {gpu}"
          f"\n  newest-sample latency: {stats(newest)}\n  oldest-sample latency: {stats(oldest)}")
    for f in finals:
        assert cer(SCRIPT, " ".join(s["text"] for s in f)) < 0.2
    return float(np.percentile(oldest, 90))


@pytest.mark.gpu
def test_one_live_session_latency_baseline(engine):  # baseline for the three-session number
    assert run_live_sessions(engine, 1) < 5.0


@pytest.mark.gpu
def test_three_live_sessions_latency(engine):  # 3 sessions fed sample_ko.wav in real time; record p90 update latency
    # The brief's 2.0 s maxConcurrent threshold applies to the oldest-sample p90 printed here.
    assert run_live_sessions(engine, 3) < 5.0  # the product target: text within 5 s of speech
