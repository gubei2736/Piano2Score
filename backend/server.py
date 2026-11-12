"""FastAPI local inference sidecar with env-injected auth, handshake, and watchdog."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import json
import os
import socket
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Optional

import psutil
import uvicorn
from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from backend.job_store import JobStore
from backend.pipeline.runner import (
    export_job_midi_from_state,
    requantize_from_state,
    run_full_pipeline,
)
from backend.pipeline.step0_audio_decode import AudioSecurityError, validate_audio_path
from backend.pipeline.step1_transcribe import resolve_torch_device


class JobCreatePayload(BaseModel):
    audio_path: str
    quantize_grid: str = Field(default="1/16")
    simplicity_mode: str = Field(default="standard")
    enable_pedal_clean: bool = Field(default=True)


class NotePatchPayload(BaseModel):
    id: str
    hand: Optional[str] = None
    midi_offset: Optional[int] = None
    deleted: Optional[bool] = None
    keep_grace: Optional[bool] = None
    accept_review: Optional[bool] = None


class RequantizePayload(BaseModel):
    override_key: Optional[str] = None
    override_time_signature: Optional[str] = None
    simplicity_mode: Optional[str] = None
    note_patches: list[NotePatchPayload] = Field(default_factory=list)


def _start_parent_watchdog(parent_pid: int) -> None:
    """Terminate sidecar immediately if Electron parent exits or PID is reused."""
    if parent_pid <= 0:
        return
    try:
        expected_create_time = psutil.Process(parent_pid).create_time()
    except psutil.Error:
        os._exit(0)
        return

    def _watch() -> None:
        while True:
            time.sleep(2.0)
            try:
                if not psutil.pid_exists(parent_pid):
                    os._exit(0)
                curr_create_time = psutil.Process(parent_pid).create_time()
                if abs(curr_create_time - expected_create_time) > 1.0:
                    os._exit(0)
            except psutil.Error:
                os._exit(0)

    t = threading.Thread(target=_watch, name="p2s-parent-watchdog", daemon=True)
    t.start()


def _write_handshake_atomic(handshake_file: Path, port: int, auth_token: str) -> None:
    handshake_file.parent.mkdir(parents=True, exist_ok=True)
    token_sha = hashlib.sha256(auth_token.encode("utf-8")).hexdigest()
    payload = {
        "port": int(port),
        "pid": os.getpid(),
        "token_sha256": token_sha,
        "status": "ready",
    }
    tmp_path = handshake_file.with_suffix(".tmp")
    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(payload))
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, handshake_file)


def create_app(
    data_dir: str | Path,
    auth_token: str,
    handshake_file: Optional[Path] = None,
    bound_port: Optional[int] = None,
) -> FastAPI:
    """Construct the FastAPI application (also importable directly by tests)."""
    store = JobStore(data_dir)
    executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="p2s-worker")
    device = resolve_torch_device()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store.bind_event_loop(asyncio.get_running_loop())
        if handshake_file is not None and bound_port is not None:
            _write_handshake_atomic(handshake_file, bound_port, auth_token)
        yield
        executor.shutdown(wait=False)

    app = FastAPI(title="Piano2Score Local Sidecar", version="1.0.0", lifespan=lifespan)
    app.state.job_store = store
    app.state.device = device

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    @app.middleware("http")
    async def auth_middleware(request: Request, call_next):
        path = request.url.path
        if request.method == "OPTIONS" or path in {"/health", "/api/v1/health"}:
            return await call_next(request)

        if path.startswith("/api/v1/"):
            supplied = request.headers.get("X-P2S-Token") or request.query_params.get("token") or ""
            if not auth_token or not hmac.compare_digest(supplied, auth_token):
                return JSONResponse(status_code=401, content={"detail": "Unauthorized"})

        return await call_next(request)

    def _health_payload() -> dict[str, Any]:
        models_dir = os.environ.get("P2S_MODELS_DIR")
        if models_dir:
            m_dir = Path(models_dir)
        else:
            m_dir = Path(__file__).resolve().parents[1] / "resources" / "models"
        models_ready = (m_dir / "transkun_v2.pt").is_file() and (
            m_dir / "beat_this_final0.ckpt"
        ).is_file()
        return {"status": "ok", "device": device, "models_loaded": models_ready}

    @app.get("/health")
    def health_root():
        return _health_payload()

    @app.get("/api/v1/health")
    def health_v1():
        return _health_payload()

    def _execute_job_sync(job_id: str) -> None:
        rec = store.get_job(job_id)
        if rec is None:
            return
        rec.status = "running"

        def _cb(stage: str, percent: int, message: str) -> None:
            store.publish_event(
                job_id,
                "progress",
                {"stage": stage, "percent": percent, "message": message},
            )

        try:
            state = run_full_pipeline(
                job_id=job_id,
                audio_path=rec.audio_path,
                work_dir=store.job_dir(job_id),
                quantize_grid=rec.quantize_grid,
                simplicity_mode=rec.simplicity_mode,
                enable_pedal_clean=rec.enable_pedal_clean,
                device=device,
                progress_cb=_cb,
            )
            store.save_state_to_disk(job_id, state)
            store.publish_event(
                job_id,
                "completed",
                {"job_id": job_id, "result_url": f"/api/v1/jobs/{job_id}/result"},
            )
        except Exception as exc:
            rec.status = "failed"
            rec.error = str(exc)
            store.publish_event(
                job_id,
                "error",
                {"job_id": job_id, "message": str(exc)},
            )

    @app.post("/api/v1/jobs", status_code=202)
    def create_job(payload: JobCreatePayload):
        try:
            validated = validate_audio_path(payload.audio_path)
        except AudioSecurityError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

        rec = store.create_job(
            audio_path=str(validated),
            quantize_grid=payload.quantize_grid,
            simplicity_mode=payload.simplicity_mode,
            enable_pedal_clean=payload.enable_pedal_clean,
        )
        executor.submit(_execute_job_sync, rec.job_id)
        return {"job_id": rec.job_id, "status": rec.status}

    @app.get("/api/v1/jobs/{job_id}/events")
    async def job_events(job_id: str, request: Request):
        rec = store.get_job(job_id)
        if rec is None:
            raise HTTPException(status_code=404, detail="Job not found")

        q, history = store.subscribe(job_id)

        async def event_generator():
            try:
                for item in history:
                    yield {"event": item["event"], "data": json.dumps(item["data"], ensure_ascii=False)}
                    if item["event"] in {"completed", "error"}:
                        return

                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        item = await asyncio.wait_for(q.get(), timeout=15.0)
                        yield {
                            "event": item["event"],
                            "data": json.dumps(item["data"], ensure_ascii=False),
                        }
                        if item["event"] in {"completed", "error"}:
                            break
                    except asyncio.TimeoutError:
                        yield {"event": "ping", "data": "{}"}
            finally:
                store.unsubscribe(job_id, q)

        return EventSourceResponse(event_generator())

    @app.get("/api/v1/jobs/{job_id}/result")
    def get_result(job_id: str):
        rec = store.get_job(job_id)
        if rec is None:
            raise HTTPException(status_code=404, detail="Job not found")
        if rec.status == "failed":
            raise HTTPException(status_code=500, detail=rec.error or "Transcription failed")
        if rec.result is None:
            raise HTTPException(status_code=409, detail="Job not completed yet")
        return rec.result

    @app.post("/api/v1/jobs/{job_id}/requantize")
    def requantize(job_id: str, payload: RequantizePayload):
        rec = store.get_job(job_id)
        state = rec.state if (rec is not None and rec.state is not None) else store.load_state_from_disk(job_id)
        if state is None:
            raise HTTPException(status_code=404, detail="Persisted job state not found")

        next_state, result = requantize_from_state(
            state=state,
            override_key=payload.override_key,
            override_time_signature=payload.override_time_signature,
            simplicity_mode=payload.simplicity_mode,
            note_patches=[p.model_dump() for p in payload.note_patches],
        )
        if state.get("staged"):
            next_state["staged"] = True
            next_state["staged_at"] = time.time()
        store.save_state_to_disk(job_id, next_state)
        return result

    @app.get("/api/v1/jobs/{job_id}/audio")
    def get_audio(job_id: str):
        rec = store.get_job(job_id)
        if rec is None:
            raise HTTPException(status_code=404, detail="Job not found")
        wav_path = Path(rec.wav_path) if rec.wav_path else store.job_dir(job_id) / "decoded.wav"
        if wav_path.is_file():
            return FileResponse(str(wav_path), media_type="audio/wav", filename=wav_path.name)
        src_path = Path(rec.audio_path)
        if src_path.is_file():
            return FileResponse(str(src_path))
        raise HTTPException(status_code=404, detail="Audio file not found")

    @app.get("/api/v1/jobs/{job_id}/midi")
    def get_midi(job_id: str):
        rec = store.get_job(job_id)
        state = rec.state if (rec is not None and rec.state is not None) else store.load_state_from_disk(job_id)
        if state is None:
            raise HTTPException(status_code=404, detail="Persisted job state not found")
        midi_bytes = export_job_midi_from_state(state)
        return Response(
            content=midi_bytes,
            media_type="audio/midi",
            headers={"Content-Disposition": f'attachment; filename="{job_id}.mid"'},
        )

    @app.post("/api/v1/jobs/{job_id}/stage")
    def stage_job(job_id: str):
        if not store.stage_job(job_id):
            raise HTTPException(status_code=404, detail="Persisted job state not found")
        return {"staged": True, "job_id": job_id}

    @app.get("/api/v1/staged")
    def list_staged_jobs():
        return {"items": store.list_staged_jobs()}

    @app.delete("/api/v1/jobs/{job_id}")
    def delete_job(job_id: str):
        deleted = store.delete_job(job_id)
        return {"deleted": deleted, "job_id": job_id}

    return app


def main() -> None:
    parser = argparse.ArgumentParser(description="Piano2Score FastAPI Sidecar")
    parser.add_argument("--handshake-file", type=str, required=True)
    parser.add_argument("--parent-pid", type=int, default=0)
    parser.add_argument("--data-dir", type=str, required=True)
    parser.add_argument("--host", type=str, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=0)
    args = parser.parse_args()

    auth_token = os.environ.get("P2S_AUTH_TOKEN", "").strip()
    if not auth_token:
        raise RuntimeError("P2S_AUTH_TOKEN environment variable is required.")

    _start_parent_watchdog(args.parent_pid)

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind((args.host, args.port))
    sock.listen(128)
    free_port = sock.getsockname()[1]

    app = create_app(
        data_dir=args.data_dir,
        auth_token=auth_token,
        handshake_file=Path(args.handshake_file),
        bound_port=free_port,
    )

    config = uvicorn.Config(app=app, host=args.host, port=free_port, log_level="info")
    server = uvicorn.Server(config)
    asyncio.run(server.serve(sockets=[sock]))


if __name__ == "__main__":
    main()
