import time

import numpy as np
from fastapi.testclient import TestClient

from conftest import FakeEngine, pcm
from stt_service.app import create_app


def wait_job(c, job_id, timeout=10):
    end = time.time() + timeout
    while time.time() < end:
        j = c.get(f"/jobs/{job_id}").json()
        if j["state"] in ("done", "failed"):
            return j
        time.sleep(0.02)
    raise AssertionError("job did not finish")


def eventually(fn, timeout=2.0):
    end = time.time() + timeout
    while time.time() < end and not fn():
        time.sleep(0.01)
    return fn()


def test_health_reports_unloaded_model():
    with TestClient(create_app(FakeEngine())) as c:
        assert c.get("/health").json() == {"ok": True, "gpu": False, "modelLoaded": False, "liveSessions": 0,
                                            "jobRunning": False, "lastLoadError": None}


def test_warm_loads_in_background():
    with TestClient(create_app(FakeEngine())) as c:
        assert c.post("/warm").json() == {"ok": True}
        assert eventually(lambda: c.get("/health").json()["modelLoaded"]) is True


def test_job_lifecycle_done_with_speakers(tmp_path):
    f = tmp_path / "a.wav"
    f.write_bytes(b"x")
    a = np.zeros(192)
    a[0] = 1
    b = np.zeros(192)
    b[1] = 1
    eng = FakeEngine(segments=[(0.0, 2.0, "첫째"), (2.2, 2.6, "응"), (3.0, 5.0, "둘째"), (5.0, 7.0, "셋째")],
                     embeddings=np.array([a, b, a]))
    with TestClient(create_app(eng)) as c:
        r = c.post("/jobs", json={"audioPath": str(f), "maxSpeakers": 2, "hotwords": [], "model": "large-v3-turbo"})
        j = wait_job(c, r.json()["jobId"])
    assert j["state"] == "done" and j["progress"] == 100 and "error" not in j
    assert j["speakers"] == 2
    assert [s["text"] for s in j["segments"]] == ["첫째", "응", "둘째", "셋째"]
    sp = [s["speaker"] for s in j["segments"]]
    assert sp[0] == sp[1] == sp[3] != sp[2]
    assert j["segments"][0] == {"startMs": 0, "endMs": 2000, "text": "첫째", "speaker": sp[0]}


def test_job_failed_on_missing_file(tmp_path):
    missing = str(tmp_path / "nope.wav")
    with TestClient(create_app(FakeEngine())) as c:
        r = c.post("/jobs", json={"audioPath": missing, "maxSpeakers": None, "hotwords": [], "model": "large-v3-turbo"})
        assert r.status_code == 200
        j = wait_job(c, r.json()["jobId"])
    assert j["state"] == "failed" and missing in j["error"]
    assert "segments" not in j


def test_unknown_job_is_404_and_bad_model_rejected():
    with TestClient(create_app(FakeEngine())) as c:
        assert c.get("/jobs/nope").status_code == 404
        r = c.post("/jobs", json={"audioPath": "x", "maxSpeakers": None, "hotwords": [], "model": "tiny"})
        assert r.status_code == 422


def test_jobs_run_one_at_a_time(tmp_path):
    f = tmp_path / "a.wav"
    f.write_bytes(b"x")
    eng = FakeEngine(window_s=0.2)
    req = {"audioPath": str(f), "maxSpeakers": 1, "hotwords": [], "model": "large-v3-turbo"}
    with TestClient(create_app(eng)) as c:
        ids = [c.post("/jobs", json=req).json()["jobId"] for _ in range(2)]
        assert c.get(f"/jobs/{ids[1]}").json()["state"] == "queued"
        assert c.get("/health").json()["jobRunning"] is True
        assert [wait_job(c, i)["state"] for i in ids] == ["done", "done"]


def test_live_socket_partial_and_final():
    eng = FakeEngine(segments=[(0.0, 1.0, "안녕하세요")])
    with TestClient(create_app(eng, live_step=0.0)) as c:
        url = "/live?hotwords=%EC%8A%A4%ED%8A%B8%EB%B9%84%EC%A0%84%2C%EB%A7%88%EC%9D%B8%EB%93%9C%EB%A7%B5"
        with c.websocket_connect(url) as ws:
            ws.send_bytes(pcm(1))
            assert ws.receive_json() == {"type": "partial", "text": "안녕하세요", "startMs": 0}
            assert c.get("/health").json()["liveSessions"] == 1
            ws.send_text("end")
            m = ws.receive_json()
            while m["type"] == "partial":
                m = ws.receive_json()
            assert m == {"type": "final", "segments": [{"startMs": 0, "endMs": 1000, "text": "안녕하세요"}]}
        assert eng.calls[0]["hotwords"] == "스트비전, 마인드맵" and eng.calls[0]["beam"] == 1
        assert eventually(lambda: c.get("/health").json()["liveSessions"] == 0)


def test_live_socket_drop_releases_session():
    with TestClient(create_app(FakeEngine(), live_step=0.0)) as c:
        with c.websocket_connect("/live") as ws:
            ws.send_bytes(pcm(1))
            ws.receive_json()
        assert eventually(lambda: c.get("/health").json()["liveSessions"] == 0)


class BrokenEngine(FakeEngine):
    def transcribe(self, model, audio, *, beam_size, hotwords=None):
        raise RuntimeError("CUDA out of memory")


def test_live_decode_failure_closes_socket():
    import pytest
    from starlette.websockets import WebSocketDisconnect

    with TestClient(create_app(BrokenEngine(), live_step=0.0)) as c:
        with c.websocket_connect("/live") as ws:
            ws.send_bytes(pcm(1))
            with pytest.raises(WebSocketDisconnect) as e:
                ws.receive_json()
            assert e.value.code == 1011
        assert eventually(lambda: c.get("/health").json()["liveSessions"] == 0)


def test_health_reports_last_load_error():
    eng = FakeEngine()
    eng.last_load_error = "large-v3: not enough free VRAM (3000 MiB < 5000 MiB); used large-v3-turbo"
    with TestClient(create_app(eng)) as c:
        assert c.get("/health").json()["lastLoadError"] == eng.last_load_error


def test_requests_with_origin_are_rejected():  # a web page on this PC must not reach the service
    import pytest
    from starlette.websockets import WebSocketDisconnect

    with TestClient(create_app(FakeEngine())) as c:
        assert c.get("/health", headers={"Origin": "http://evil.example"}).status_code == 403
        assert c.post("/warm", headers={"Origin": "null"}).status_code == 403
        with pytest.raises(WebSocketDisconnect) as e:
            with c.websocket_connect("/live", headers={"Origin": "http://evil.example"}) as ws:
                ws.receive_json()
        assert e.value.code == 1008


def test_secret_is_required_when_set():
    import pytest
    from starlette.websockets import WebSocketDisconnect

    with TestClient(create_app(FakeEngine(), secret="s3cret", live_step=0.0)) as c:
        assert c.get("/health").status_code == 401
        assert c.get("/health", headers={"X-STT-Key": "wrong"}).status_code == 401
        assert c.get("/health", headers={"X-STT-Key": "s3cret"}).status_code == 200
        r = c.post("/jobs", json={"audioPath": "x", "maxSpeakers": None, "hotwords": [], "model": "large-v3-turbo"})
        assert r.status_code == 401
        with pytest.raises(WebSocketDisconnect) as e:
            with c.websocket_connect("/live") as ws:
                ws.receive_json()
        assert e.value.code == 1008
        with c.websocket_connect("/live", headers={"X-STT-Key": "s3cret"}) as ws:
            ws.send_bytes(pcm(1))
            assert ws.receive_json()["type"] == "partial"


def test_secret_comes_from_env(monkeypatch):
    monkeypatch.setenv("STT_SECRET", "from-env")
    with TestClient(create_app(FakeEngine())) as c:
        assert c.get("/health").status_code == 401
        assert c.get("/health", headers={"X-STT-Key": "from-env"}).status_code == 200
