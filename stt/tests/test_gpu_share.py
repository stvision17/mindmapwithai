import asyncio
import threading
import time


def test_runner_records_oldest_and_newest_sample_arrival():
    async def send(m):
        pass

    async def main():
        r = LiveRunner(LiveSession(lambda a: []), PriorityGpuLock(), send, step=1.0)
        r._last = time.monotonic()  # the throttle holds the next decode back ~1 s
        t_first = time.monotonic()
        await r.feed(pcm(0.5))
        await asyncio.sleep(0.3)
        t_second = time.monotonic()
        await r.feed(pcm(0.5))
        await asyncio.sleep(1.0)  # the decode has run
        assert r.decoded_oldest_at <= t_first + 0.01
        assert r.decoded_input_at >= t_second
        await r.feed(pcm(0.5))  # next decode: its oldest sample is the one fed after the snapshot
        t_third = time.monotonic()
        await asyncio.sleep(1.2)
        assert t_second < r.decoded_oldest_at <= t_third
        await r.end()

    asyncio.run(main())

from conftest import FakeEngine, pcm
from stt_service.batch import run_job
from stt_service.diarize import fill_short
from stt_service.gpu import ModelHolder, PriorityGpuLock
from stt_service.live import LiveRunner, LiveSession


def job_req(**kw):
    return {"audioPath": __file__, "maxSpeakers": 1, "hotwords": [], "model": "large-v3-turbo", **kw}


def test_live_update_waits_at_most_one_batch_window():  # fake model with sleeps: live waits ≤ window time while a job runs
    window = 0.4
    eng = FakeEngine(window_s=window, windows=[(i * 16000, (i + 1) * 16000) for i in range(8)])
    job = threading.Thread(target=run_job, args=(eng, job_req()))
    job.start()
    waits = []
    time.sleep(0.15)
    for _ in range(3):
        t = time.monotonic()
        with eng.lock.hold("live"):
            waits.append(time.monotonic() - t)
            time.sleep(0.05)
        time.sleep(0.1)
    job.join()
    assert max(waits) < 2 * window, waits  # one window, not the rest of the job
    assert len(eng.calls) == 8  # the job still finished every window


def test_batch_waits_while_live_is_queued():
    lock = PriorityGpuLock()
    order = []

    def take(kind):
        with lock.hold(kind):
            order.append(kind)

    lock.acquire("live")
    tb = threading.Thread(target=take, args=("batch",))
    tb.start()
    time.sleep(0.05)
    tl = threading.Thread(target=take, args=("live",))
    tl.start()
    time.sleep(0.05)
    lock.release()
    tb.join()
    tl.join()
    assert order == ["live", "batch"]


def test_live_decodes_coalesce():  # 5 frames while busy → 1 extra decode, not 5
    calls = []

    def slow(audio):
        calls.append(len(audio))
        time.sleep(0.3)
        return [(0.0, 0.5, "말")]

    sent = []

    async def send(m):
        sent.append(m)

    async def main():
        r = LiveRunner(LiveSession(slow), PriorityGpuLock(), send, step=0.0)
        await r.feed(pcm(1))
        await asyncio.sleep(0.05)  # first decode is now running
        for _ in range(5):
            await r.feed(pcm(0.2))
        await asyncio.sleep(0.9)  # first decode ends, the merged one runs and ends
        await r.end()

    asyncio.run(main())
    assert calls[:2] == [16000, 16000 * 2]  # the second decode got all 5 frames merged
    assert len(calls) == 3  # + the flush on "end"
    assert sent[-1]["type"] == "final"


def test_large_v3_job_keeps_turbo_loaded():
    now = [0.0]
    loads, unloads = [], []
    h = ModelHolder(loader=lambda n: loads.append(n) or f"model:{n}", unloader=lambda n, m: unloads.append(n),
                    clock=lambda: now[0], idle_s=600)
    assert h.get("large-v3-turbo") == "model:large-v3-turbo"
    h.get("large-v3")
    assert h.loaded() == {"large-v3-turbo", "large-v3"} and loads == ["large-v3-turbo", "large-v3"]
    h.get("large-v3-turbo")
    assert loads == ["large-v3-turbo", "large-v3"]  # no reload, no swap
    now[0] = 601
    h.unload_idle(in_use={"large-v3-turbo"})  # a live session keeps turbo
    assert h.loaded() == {"large-v3-turbo"} and unloads == ["large-v3"]
    now[0] = 1000
    h.unload_idle(in_use=set())
    assert h.loaded() == {"large-v3-turbo"}  # idle only since 601
    now[0] = 1202
    h.unload_idle(in_use=set())
    assert h.loaded() == set()


def test_loading_large_v3_does_not_block_loaded_turbo():
    gate = threading.Event()

    def loader(n):
        if n == "large-v3":
            gate.wait(5)
        return n

    h = ModelHolder(loader=loader)
    h.get("large-v3-turbo")
    t = threading.Thread(target=h.get, args=("large-v3",))
    t.start()
    time.sleep(0.05)
    t0 = time.monotonic()
    assert h.get("large-v3-turbo") == "large-v3-turbo"
    assert time.monotonic() - t0 < 0.1
    gate.set()
    t.join()
    assert h.loaded() == {"large-v3-turbo", "large-v3"}


def test_job_loads_models_outside_the_gpu_lock():
    eng = FakeEngine(segments=[(0.0, 2.0, "첫째"), (3.0, 5.0, "둘째")])
    run_job(eng, job_req(maxSpeakers=None, model="large-v3"))
    assert eng.prepared == [("large-v3", False), ("ecapa", False)]  # (what, GPU lock held?)


def test_large_v3_job_uses_large_v3_with_beam_5():
    eng = FakeEngine()
    run_job(eng, job_req(maxSpeakers=None, hotwords=["스트비전"], model="large-v3"))
    assert {c["model"] for c in eng.calls} == {"large-v3"} and eng.calls[0]["beam"] == 5
    assert eng.calls[0]["hotwords"] == "스트비전"


def test_window_offsets_are_added():
    eng = FakeEngine(windows=[(0, 16000 * 10), (16000 * 12, 16000 * 20)], segments=[(1.0, 2.0, "말")])
    out = run_job(eng, job_req())
    # same text twice is kept: ≤ 8 characters
    assert [(s["startMs"], s["endMs"]) for s in out["segments"]] == [(1000, 2000), (13000, 14000)]


def test_short_segment_takes_nearest_neighbour_speaker():
    segs = [{"startMs": 0, "endMs": 3000, "speaker": 0}, {"startMs": 3100, "endMs": 3500, "speaker": None},
            {"startMs": 9000, "endMs": 12000, "speaker": 1}]
    assert [s["speaker"] for s in fill_short(segs)] == [0, 0, 1]


def test_batch_windows_are_at_most_20_s():
    from stt_service.gpu import WINDOW_MAX_S, group_chunks

    assert WINDOW_MAX_S == 20.0
    sr = 16000
    chunks = [{"start": 0, "end": 8 * sr}, {"start": 9 * sr, "end": 18 * sr},  # 18 s together: one window
              {"start": 19 * sr, "end": 25 * sr},  # would make 25 s: starts a new window
              {"start": 30 * sr, "end": 75 * sr}]  # one 45 s speech run: hard cuts at 20 s
    w = group_chunks(chunks, int(WINDOW_MAX_S * sr))
    assert w == [(0, 18 * sr), (19 * sr, 25 * sr), (30 * sr, 50 * sr), (50 * sr, 70 * sr), (70 * sr, 75 * sr)]
    assert max(e - s for s, e in w) <= WINDOW_MAX_S * sr


def test_batch_gets_a_turn_after_waiting_too_long():  # live work back to back must not starve a job forever
    lock = PriorityGpuLock(batch_starve_s=0.3)
    stop = threading.Event()
    got = []

    def live_worker():
        while not stop.is_set():
            with lock.hold("live"):
                time.sleep(0.02)

    lives = [threading.Thread(target=live_worker) for _ in range(3)]
    for t in lives:
        t.start()
    time.sleep(0.05)
    t0 = time.monotonic()
    with lock.hold("batch"):
        got.append(time.monotonic() - t0)
    stop.set()
    for t in lives:
        t.join()
    assert 0.25 <= got[0] < 1.5, got


def test_default_batch_starve_is_10_s():
    assert PriorityGpuLock().batch_starve_s == 10.0


def test_live_backlog_is_decoded_in_bounded_holds():  # 2 min arriving at once after a reconnect
    from conftest import SR
    from stt_service.live import MAX_DECODE_S

    lengths = []

    def tr(audio):
        lengths.append(len(audio))
        n = len(audio) / SR
        return [(i * 5.0, i * 5.0 + 4.5, f"문장{i}") for i in range(int(n // 5))]

    s = LiveSession(tr)
    s.add_pcm(pcm(120))
    finals = []
    for _ in range(20):
        if not s.has_new_audio():
            break
        for m in s.decode():
            if m["type"] == "final":
                finals.extend(m["segments"])
    assert max(lengths) <= MAX_DECODE_S * SR
    assert s.buffer_samples <= MAX_DECODE_S * SR
    starts = [f["startMs"] for f in finals]
    assert starts == sorted(starts) and starts[0] == 0 and starts[-1] >= 80000


def test_large_v3_falls_back_to_turbo_when_vram_is_short():
    from stt_service.gpu import Engine

    eng = Engine()
    loads = []
    eng.models = ModelHolder(loader=lambda n: loads.append(n) or n)
    eng._free_vram_mb = lambda: 3000
    assert eng.prepare("large-v3") == "large-v3-turbo"
    assert loads == ["large-v3-turbo"] and "large-v3" in eng.last_load_error and "3000" in eng.last_load_error
    eng._free_vram_mb = lambda: 9000
    assert eng.prepare("large-v3") == "large-v3"


def test_large_v3_load_error_falls_back_and_is_reported():
    from stt_service.gpu import Engine

    def loader(n):
        if n == "large-v3":
            raise RuntimeError("CUDA failed to allocate memory")
        return n

    eng = Engine()
    eng.models = ModelHolder(loader=loader)
    eng._free_vram_mb = lambda: 9000
    assert eng.prepare("large-v3") == "large-v3-turbo"
    assert "CUDA failed to allocate memory" in eng.last_load_error


def test_job_uses_the_model_prepare_returns():
    eng = FakeEngine()
    eng.prepare = lambda m: "large-v3-turbo"
    run_job(eng, job_req(model="large-v3"))
    assert {c["model"] for c in eng.calls} == {"large-v3-turbo"}


def test_end_after_reconnect_backlog_uses_bounded_holds():
    from conftest import SR
    from stt_service.live import MAX_DECODE_S

    lengths, finals = [], []

    def tr(audio):
        lengths.append(len(audio))
        return [(i * 5.0, i * 5.0 + 4.5, f"문장{i}") for i in range(int(len(audio) / SR // 5))]

    async def send(m):
        if m["type"] == "final":
            finals.extend(m["segments"])

    async def main():
        r = LiveRunner(LiveSession(tr), PriorityGpuLock(), send, step=1.0)
        r._last = time.monotonic()  # throttled: the first decode has not run yet when "end" arrives
        await r.feed(pcm(100))
        await r.end()

    asyncio.run(main())
    assert max(lengths) <= MAX_DECODE_S * SR
    assert finals[-1]["endMs"] >= 95000  # the whole backlog was transcribed


def test_batch_never_hangs_under_busy_live_threads():  # regression: _batch_due set while the lock was free
    trials, worst = 30, 0.0  # the pre-fix lock hung within the first few trials
    for trial in range(trials):
        lock = PriorityGpuLock(batch_starve_s=0.01)
        stop = threading.Event()

        def live_worker():
            while not stop.is_set():
                with lock.hold("live"):
                    pass  # no sleep inside the hold: maximum contention

        lives = [threading.Thread(target=live_worker, daemon=True) for _ in range(5)]
        for t in lives:
            t.start()
        got = threading.Event()

        def batch():
            for _ in range(3):
                with lock.hold("batch"):
                    pass
            got.set()

        t0 = time.monotonic()
        tb = threading.Thread(target=batch, daemon=True)
        tb.start()
        ok = got.wait(2.0)
        worst = max(worst, time.monotonic() - t0)
        stop.set()
        for t in lives:
            t.join(2.0)
        assert ok, f"trial {trial}: batch did not get the lock within 2 s"
        assert not any(t.is_alive() for t in lives), f"trial {trial}: live threads hung"
    assert worst < 2.0


def test_successful_load_clears_last_load_error():
    from stt_service.gpu import Engine

    eng = Engine()
    eng.models = ModelHolder(loader=lambda n: n)
    eng._free_vram_mb = lambda: 3000
    eng.prepare("large-v3")
    assert eng.last_load_error
    eng._free_vram_mb = lambda: 9000
    eng.prepare("large-v3")
    assert eng.last_load_error is None


def test_flush_resets_backlog_flag():
    from stt_service.live import MAX_DECODE_S

    s = LiveSession(lambda a: [])
    s.add_pcm(pcm(MAX_DECODE_S + 5))
    s.take()
    s.flush()
    assert s._truncated is False


def test_decode_failure_during_end_backlog_is_reported():
    from stt_service.live import MAX_DECODE_S

    errors = []

    def tr(audio):
        raise RuntimeError("CUDA error")

    async def on_error(e):
        errors.append(e)

    async def send(m):
        pass

    async def main():
        r = LiveRunner(LiveSession(tr), PriorityGpuLock(), send, step=1.0, on_error=on_error)
        r._last = time.monotonic()  # throttled: no decode before "end"
        await r.feed(pcm(MAX_DECODE_S + 10))
        await r.end()
        return r

    r = asyncio.run(main())
    assert isinstance(r.error, RuntimeError) and len(errors) == 1
