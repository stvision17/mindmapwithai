"""FastAPI app on 127.0.0.1:9095: /health, /warm, /live (WS), /jobs.

Run: uvicorn stt_service.app:app --host 127.0.0.1 --port 9095
Importing this module loads no model and no torch; the real Engine loads turbo on /warm or first use.

Access: any request (HTTP or WS) that carries an Origin header is refused (403 / WS close 1008), so a web
page open on this PC cannot reach the service. When env STT_SECRET is set, every request must also send
the header X-STT-Key: <STT_SECRET> (else 401 / WS close 1008). The Node server sets both.
"""
import asyncio
import hmac
import os
import queue
import threading
import time
import uuid
from contextlib import asynccontextmanager
from typing import List, Literal, Optional

from fastapi import FastAPI, HTTPException, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .batch import run_job
from .live import STEP_S, LiveRunner, LiveSession

LIVE_MODEL = "large-v3-turbo"
RESULT_TTL_S = 3600.0
IDLE_CHECK_S = 30.0


class JobRequest(BaseModel):
    audioPath: str
    maxSpeakers: Optional[int] = Field(default=None, ge=1)
    hotwords: List[str] = []
    model: Literal["large-v3-turbo", "large-v3"] = "large-v3-turbo"


class Job:
    def __init__(self, req):
        self.id = uuid.uuid4().hex
        self.req = req
        self.state = "queued"
        self.progress = 0
        self.error = None
        self.result = None
        self.finished_at = None

    def to_json(self):
        out = {"state": self.state, "progress": self.progress}
        if self.error is not None:
            out["error"] = self.error
        if self.result is not None:
            out["segments"] = self.result["segments"]
            out["speakers"] = self.result["speakers"]
        return out


_FROM_ENV = object()


def _refusal(headers, secret):
    """None if the request may pass, else (http status, reason)."""
    if headers.get("origin") is not None:
        return 403, "browser origins are not allowed"
    if secret and not hmac.compare_digest(headers.get("x-stt-key", "").encode(), secret.encode()):
        return 401, "missing or wrong X-STT-Key"
    return None


def create_app(engine=None, live_step=STEP_S, idle_check_s=IDLE_CHECK_S, secret=_FROM_ENV):
    if engine is None:
        from .gpu import Engine

        engine = Engine()
    if secret is _FROM_ENV:
        secret = os.environ.get("STT_SECRET") or None

    jobs = {}
    jobs_mutex = threading.Lock()
    work = queue.Queue()
    status = {"live": 0, "current": None}
    stop = threading.Event()

    def prune():
        now = time.monotonic()
        with jobs_mutex:
            for jid in [j.id for j in jobs.values() if j.finished_at and now - j.finished_at > RESULT_TTL_S]:
                del jobs[jid]

    def worker():  # jobs run one at a time
        while not stop.is_set():
            try:
                job = work.get(timeout=0.2)
            except queue.Empty:
                continue
            status["current"] = job
            try:
                def set_state(s):
                    job.state = s

                def set_progress(p):
                    job.progress = max(job.progress, min(100, int(p)))

                job.result = run_job(engine, job.req, progress=set_progress, state=set_state)
                job.progress = 100
                job.state = "done"
            except Exception as e:  # noqa: BLE001 — any failure is reported on the job
                job.error = f"{type(e).__name__}: {e}" if not isinstance(e, FileNotFoundError) else str(e)
                job.state = "failed"
            finally:
                job.finished_at = time.monotonic()
                status["current"] = None

    def idle_unloader():
        while not stop.wait(idle_check_s):
            job = status["current"]
            in_use = set()
            if status["live"] > 0 or job is not None:
                in_use.add(LIVE_MODEL)
            if job is not None:
                in_use.add(job.req["model"])
            try:
                engine.unload_idle(in_use)
            except Exception:
                pass
            prune()

    @asynccontextmanager
    async def lifespan(_app):
        threads = [threading.Thread(target=worker, daemon=True, name="stt-jobs"),
                   threading.Thread(target=idle_unloader, daemon=True, name="stt-idle")]
        for t in threads:
            t.start()
        yield
        stop.set()
        for t in threads:
            t.join(timeout=2)

    app = FastAPI(title="Stvision STT", lifespan=lifespan)

    @app.middleware("http")
    async def guard(request: Request, call_next):
        refused = _refusal(request.headers, secret)
        if refused:
            return JSONResponse({"detail": refused[1]}, status_code=refused[0])
        return await call_next(request)

    @app.get("/health")
    def health():
        return {"ok": True, "gpu": bool(engine.gpu_available()), "modelLoaded": bool(engine.model_loaded()),
                "liveSessions": status["live"], "jobRunning": status["current"] is not None,
                "lastLoadError": getattr(engine, "last_load_error", None)}

    @app.post("/warm")
    def warm():
        threading.Thread(target=_safe_warm, daemon=True, name="stt-warm").start()
        return {"ok": True}

    def _safe_warm():
        try:
            engine.warm()
        except Exception:
            pass

    @app.post("/jobs")
    def create_job(req: JobRequest):
        prune()
        job = Job(req.model_dump())
        with jobs_mutex:
            jobs[job.id] = job
        work.put(job)
        return {"jobId": job.id}

    @app.get("/jobs/{job_id}")
    def get_job(job_id: str):
        prune()
        with jobs_mutex:
            job = jobs.get(job_id)
        if job is None:
            raise HTTPException(status_code=404, detail="job not found")
        return job.to_json()

    @app.websocket("/live")
    async def live(ws: WebSocket, hotwords: str = ""):
        refused = _refusal(ws.headers, secret)
        if refused:
            await ws.close(code=1008, reason=refused[1])
            return
        await ws.accept()
        hw = ", ".join(h.strip() for h in hotwords.split(",") if h.strip()) or None
        session = LiveSession(lambda audio: engine.transcribe(LIVE_MODEL, audio, beam_size=1, hotwords=hw))
        async def fail(exc):  # tell the client (Node) that live STT broke: close 1011
            try:
                await ws.close(code=1011, reason=f"{type(exc).__name__}: {exc}"[:120])
            except Exception:
                pass

        runner = LiveRunner(session, engine.lock, ws.send_json, step=live_step, on_error=fail)
        status["live"] += 1
        try:
            while True:
                msg = await ws.receive()
                if msg["type"] == "websocket.disconnect":
                    break
                if runner.error is not None:
                    break
                if msg.get("bytes") is not None:
                    await runner.feed(msg["bytes"])
                elif (msg.get("text") or "").strip() == "end":
                    await runner.end()
                    await ws.close()
                    break
        except (WebSocketDisconnect, RuntimeError):  # RuntimeError: receive after our own close
            pass
        finally:
            await runner.cancel()
            status["live"] -= 1

    return app


app = create_app()
