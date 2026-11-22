"""FastAPI local inference sidecar with env-injected auth, handshake, and watchdog."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import hmac
import io
import json
import os
import socket
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Annotated, Any, Literal, Optional, Union

import psutil
import uvicorn
from fastapi import FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field
from sse_starlette.sse import EventSourceResponse

from backend.job_store import JobStore
from backend.pipeline.audio_verify import analyze_slice_region
from backend.pipeline.runner import (
    compute_file_sha256,
    export_job_midi_from_state,
    extract_agent_reviews_context,
    extract_reference_suggestions,
    redo_from_state,
    requantize_from_state,
    resolve_agent_review_patches,
    run_full_pipeline,
    undo_from_state,
    verify_job_notes_audio,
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
    duration_ql: Optional[float] = Field(default=None, gt=0.0, le=16.0)
    onset_offset_ql: Optional[float] = Field(default=None, ge=-8.0, le=8.0)
    accept_review: Optional[bool] = None


class AddedNotePayload(BaseModel):
    id: Optional[str] = None
    pitch: Optional[str] = None
    midi: int = Field(ge=21, le=108)
    onset_sec: float = Field(ge=0.0)
    duration_sec: Optional[float] = Field(default=None, ge=0.01)
    duration_ql: Optional[float] = Field(default=None, ge=0.05)
    hand: Optional[Literal["left", "right"]] = "right"
    velocity: Optional[int] = Field(default=80, ge=1, le=127)


class RequantizePayload(BaseModel):
    override_key: Optional[str] = None
    override_time_signature: Optional[str] = None
    simplicity_mode: Optional[str] = None
    override_bpm: Optional[float] = Field(default=None, ge=24.0, le=300.0)
    reset_bpm: bool = False
    downbeat_offset: Optional[int] = Field(default=None, ge=-16, le=16)
    note_patches: list[NotePatchPayload] = Field(default_factory=list)
    added_notes: list[AddedNotePayload] = Field(default_factory=list)


class AcceptDecision(BaseModel):
    id: str
    action: Literal["accept"]
    accept_review: bool = True


class DeleteDecision(BaseModel):
    id: str
    action: Literal["delete"]
    deleted: bool = True
    accept_review: bool = True


class SetHandDecision(BaseModel):
    id: str
    action: Literal["set_hand"]
    hand: Literal["left", "right"]
    accept_review: bool = True


class TransposeDecision(BaseModel):
    id: str
    action: Literal["transpose"]
    midi_offset: int = Field(ge=-36, le=36)
    accept_review: bool = True


class KeepGraceDecision(BaseModel):
    id: str
    action: Literal["keep_grace"]
    keep_grace: bool = True
    accept_review: bool = True


class PatchDecision(BaseModel):
    id: str
    action: Literal["patch"]
    hand: Optional[Literal["left", "right"]] = None
    midi_offset: Optional[int] = Field(default=None, ge=-36, le=36)
    deleted: Optional[bool] = None
    keep_grace: Optional[bool] = None
    duration_ql: Optional[float] = Field(default=None, gt=0.0, le=16.0)
    onset_offset_ql: Optional[float] = Field(default=None, ge=-8.0, le=8.0)
    accept_review: Optional[bool] = None


AgentReviewDecisionPayload = Annotated[
    Union[
        AcceptDecision,
        DeleteDecision,
        SetHandDecision,
        TransposeDecision,
        KeepGraceDecision,
        PatchDecision,
    ],
    Field(discriminator="action"),
]


class AgentReviewResolvePayload(BaseModel):
    expected_revision: Optional[int] = None
    include_result: Optional[bool] = None
    decisions: list[AgentReviewDecisionPayload] = Field(default_factory=list)
    added_notes: list[AddedNotePayload] = Field(default_factory=list)


class NotesVerifyPayload(BaseModel):
    ids: Optional[list[str]] = None
    pre_sec: float = Field(default=0.12, ge=0.02, le=1.0)
    post_sec: float = Field(default=0.28, ge=0.05, le=2.0)
    include_spectral_peaks: bool = True
    force_recompute: bool = False


def _cleanup_agent_endpoint_file(data_dir: Optional[str | Path]) -> None:
    if not data_dir:
        return
    try:
        p = Path(data_dir) / "runtime" / "agent_api.json"
        if p.is_file():
            p.unlink(missing_ok=True)
    except OSError:
        pass


def _start_parent_watchdog(parent_pid: int, data_dir: Optional[str | Path] = None) -> None:
    """Terminate sidecar immediately if Electron parent exits or PID is reused."""
    if parent_pid <= 0:
        return
    try:
        expected_create_time = psutil.Process(parent_pid).create_time()
    except psutil.Error:
        _cleanup_agent_endpoint_file(data_dir)
        os._exit(0)
        return

    def _watch() -> None:
        while True:
            time.sleep(2.0)
            try:
                if not psutil.pid_exists(parent_pid):
                    _cleanup_agent_endpoint_file(data_dir)
                    os._exit(0)
                curr_create_time = psutil.Process(parent_pid).create_time()
                if abs(curr_create_time - expected_create_time) > 1.0:
                    _cleanup_agent_endpoint_file(data_dir)
                    os._exit(0)
            except psutil.Error:
                _cleanup_agent_endpoint_file(data_dir)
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

    def _load_job_state(job_id: str) -> tuple[Any, dict[str, Any]]:
        rec = store.get_job(job_id)
        state = rec.state if (rec is not None and rec.state is not None) else store.load_state_from_disk(job_id)
        if state is None:
            raise HTTPException(status_code=404, detail="Persisted job state not found")
        return rec, state

    def _ensure_source_hash(state: dict[str, Any]) -> Optional[str]:
        existing = state.get("source_audio_hash")
        if existing:
            return str(existing)
        for cand_key in ("audio_path", "wav_path"):
            p_str = state.get(cand_key)
            if p_str:
                computed = compute_file_sha256(p_str)
                if computed:
                    state["source_audio_hash"] = computed
                    return computed
        return None

    def _conflict_response(
        job_id: str,
        state: dict[str, Any],
        expected_revision: Optional[int],
    ) -> JSONResponse:
        latest = state.get("latest_result") or {}
        notes_meta = latest.get("notes_metadata") or []
        pending_count = sum(
            1 for n in notes_meta if not n.get("deleted", False) and n.get("needs_review")
        )
        current_rev = int(state.get("revision") or 1)
        return JSONResponse(
            status_code=409,
            content={
                "code": "revision_conflict",
                "detail": f"Revision conflict: expected {expected_revision}, current {current_rev}",
                "job_id": job_id,
                "expected_revision": expected_revision,
                "current_revision": current_rev,
                "updated_at": state.get("updated_at") or latest.get("updated_at"),
                "pending_review_count": pending_count,
                "patches_by_id": state.get("patches_by_id") or {},
            },
        )

    def _prepare_decisions(
        state: dict[str, Any],
        decisions: list[AgentReviewDecisionPayload],
    ) -> dict[str, Any]:
        latest = state.get("latest_result") or {}
        notes_meta = latest.get("notes_metadata") or []
        raw_notes = state.get("raw_notes") or []
        known_ids = {str(n.get("id")) for n in notes_meta if n.get("id") is not None} | {
            str(n.get("id")) for n in raw_notes if n.get("id") is not None
        }
        meta_by_id = {str(n.get("id")): n for n in notes_meta if n.get("id") is not None}
        existing_patches = state.get("patches_by_id") or {}

        resolved_patches: list[dict[str, Any]] = []
        unknown_ids: list[str] = []
        warnings: list[str] = []

        for d in decisions:
            if known_ids and d.id not in known_ids:
                unknown_ids.append(d.id)
                continue
            prev = existing_patches.get(d.id, {})
            patch: dict[str, Any] = {"id": d.id}
            act = d.action
            if act == "delete" or getattr(d, "deleted", None) is True:
                patch["deleted"] = True
            elif getattr(d, "deleted", None) is False:
                patch["deleted"] = False

            hand_val = getattr(d, "hand", None)
            if hand_val in {"left", "right"}:
                patch["hand"] = hand_val

            offset_val = getattr(d, "midi_offset", None)
            if offset_val is not None:
                next_offset = int(prev.get("midi_offset", 0)) + int(offset_val)
                patch["midi_offset"] = next_offset
                cur_m = meta_by_id.get(d.id)
                if cur_m is not None:
                    base_midi = int(cur_m.get("midi", 60)) - int(prev.get("midi_offset", 0))
                    if not (21 <= base_midi + next_offset <= 108):
                        warnings.append(f"{d.id}: 移调后音高将超出钢琴音域 (A0-C8)，已自动钳位")

            keep_grace_val = getattr(d, "keep_grace", None)
            if act == "keep_grace" or keep_grace_val is True:
                patch["keep_grace"] = True
            elif keep_grace_val is False:
                patch["keep_grace"] = False

            dur_val = getattr(d, "duration_ql", None)
            if dur_val is not None:
                patch["duration_ql"] = round(float(dur_val), 4)

            onset_off_val = getattr(d, "onset_offset_ql", None)
            if onset_off_val is not None:
                patch["onset_offset_ql"] = round(
                    float(prev.get("onset_offset_ql", 0.0)) + float(onset_off_val), 4
                )

            accept_val = getattr(d, "accept_review", None)
            patch["accept_review"] = False if accept_val is False else True
            resolved_patches.append(patch)

        return {
            "resolved_patches": resolved_patches,
            "unknown_ids": unknown_ids,
            "warnings": warnings,
        }

    def _wants_sse(request: Request, since: Optional[int], stream: Optional[bool]) -> bool:
        if since is not None or stream is False:
            return False
        if stream is True:
            return True
        accept = (request.headers.get("accept") or "").lower()
        return "text/event-stream" in accept

    @app.get("/api/v1/jobs/{job_id}/events")
    async def job_events(
        job_id: str,
        request: Request,
        since: Optional[int] = Query(default=None, ge=0),
        limit: int = Query(default=100, ge=1, le=500),
        stream: Optional[bool] = Query(default=None),
    ):
        rec = store.get_job(job_id)
        if rec is None:
            raise HTTPException(status_code=404, detail="Job not found")

        if not _wants_sse(request, since, stream):
            return store.get_job_events(job_id, since=since or 0, limit=limit)

        q, history = store.subscribe(job_id)

        async def event_generator():
            try:
                for item in history:
                    yield {"event": item["event"], "data": json.dumps(item["data"], ensure_ascii=False)}
                    if item["event"] in {"completed", "error"} and rec.status in {"completed", "failed"}:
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

    @app.get("/api/v1/jobs")
    def list_jobs():
        return {"items": store.list_jobs()}

    @app.get("/api/v1/agent/events")
    async def stream_agent_events(
        request: Request,
        since: Optional[int] = Query(default=None, ge=0),
        limit: int = Query(default=100, ge=1, le=500),
        stream: Optional[bool] = Query(default=None),
    ):
        if not _wants_sse(request, since, stream):
            return store.get_global_events(since=since or 0, limit=limit)

        q = store.subscribe_global()

        async def event_generator():
            try:
                yield {"event": "connected", "data": json.dumps({"status": "ok"})}
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        evt = await asyncio.wait_for(q.get(), timeout=15.0)
                        yield {
                            "event": evt["event"],
                            "data": json.dumps(evt["data"], ensure_ascii=False),
                        }
                    except asyncio.TimeoutError:
                        yield {"event": "ping", "data": "{}"}
            finally:
                store.unsubscribe_global(q)

        return EventSourceResponse(event_generator())

    @app.get("/api/v1/jobs/{job_id}/reviews")
    def get_job_reviews(
        job_id: str,
        context_measures: int = Query(default=1, ge=0, le=4),
        include_resolved: bool = Query(default=False),
    ):
        _, state = _load_job_state(job_id)
        _ensure_source_hash(state)
        return extract_agent_reviews_context(
            state=state,
            context_measures=context_measures,
            include_resolved=include_resolved,
        )

    @app.get("/api/v1/jobs/{job_id}/reference")
    def get_job_reference(
        job_id: str,
        only_finalized: bool = Query(default=False),
    ):
        _, target_state = _load_job_state(job_id)
        _ensure_source_hash(target_state)
        all_states = store.list_all_states()
        for s in all_states:
            _ensure_source_hash(s)
        return extract_reference_suggestions(
            target_state=target_state,
            candidate_states=all_states,
            only_finalized=only_finalized,
        )

    @app.get("/api/v1/jobs/{job_id}/notes")
    def get_job_notes(
        job_id: str,
        ids: Optional[str] = Query(default=None),
        measure_start: Optional[int] = Query(default=None, ge=1),
        measure_end: Optional[int] = Query(default=None, ge=1),
        needs_review: Optional[bool] = Query(default=None),
        include_deleted: bool = Query(default=False),
    ):
        rec = store.get_job(job_id)
        state = rec.state if (rec is not None and rec.state is not None) else store.load_state_from_disk(job_id)
        if state is None:
            raise HTTPException(status_code=404, detail="Persisted job state not found")

        latest = state.get("latest_result") or (rec.result if rec is not None else None) or {}
        notes_meta = latest.get("notes_metadata") or []
        patches_by_id = state.get("patches_by_id") or {}

        id_filter = (
            {item.strip() for item in ids.split(",") if item.strip()}
            if ids
            else None
        )
        filtered: list[dict[str, Any]] = []
        pending_count = 0
        total_active = 0

        for n in notes_meta:
            is_deleted = bool(n.get("deleted", False))
            if not is_deleted:
                total_active += 1
                if n.get("needs_review"):
                    pending_count += 1
            if not include_deleted and is_deleted:
                continue
            nid = str(n.get("id"))
            if id_filter is not None and nid not in id_filter:
                continue
            m_num = int(n.get("measure", 1))
            if measure_start is not None and m_num < measure_start:
                continue
            if measure_end is not None and m_num > measure_end:
                continue
            if needs_review is not None and bool(n.get("needs_review", False)) != needs_review:
                continue
            item = dict(n)
            if nid in patches_by_id:
                item["patch"] = patches_by_id[nid]
            filtered.append(item)

        return {
            "job_id": job_id,
            "revision": int(state.get("revision") or latest.get("revision") or 1),
            "updated_at": state.get("updated_at") or latest.get("updated_at"),
            "total_notes": total_active,
            "pending_review_count": pending_count,
            "count": len(filtered),
            "notes": filtered,
        }

    @app.post("/api/v1/jobs/{job_id}/notes/verify")
    def verify_job_notes(job_id: str, payload: NotesVerifyPayload):
        rec, state = _load_job_state(job_id)
        wav_path = (
            Path(rec.wav_path)
            if (rec is not None and rec.wav_path)
            else Path(state.get("wav_path") or (store.job_dir(job_id) / "decoded.wav"))
        )
        if not wav_path.is_file():
            raise HTTPException(status_code=404, detail="Decoded WAV audio file not found")

        next_state, verified, cache_mutated = verify_job_notes_audio(
            state=state,
            wav_path=wav_path,
            note_ids=payload.ids,
            pre_sec=payload.pre_sec,
            post_sec=payload.post_sec,
            include_spectral_peaks=payload.include_spectral_peaks,
            force_recompute=payload.force_recompute,
        )
        if cache_mutated:
            store.save_state_to_disk(job_id, next_state)

        return {
            "job_id": job_id,
            "revision": int(next_state.get("revision") or 1),
            "count": len(verified),
            "verified_notes": verified,
        }

    @app.post("/api/v1/jobs/{job_id}/reviews/validate")
    def validate_job_reviews(job_id: str, payload: AgentReviewResolvePayload):
        _, state = _load_job_state(job_id)
        current_rev = int(state.get("revision") or 1)
        if payload.expected_revision is not None and current_rev != payload.expected_revision:
            return _conflict_response(job_id, state, payload.expected_revision)

        prep = _prepare_decisions(state, payload.decisions)
        resolved_patches = prep["resolved_patches"]
        unknown_ids = prep["unknown_ids"]
        warnings = prep["warnings"]

        latest = state.get("latest_result") or {}
        notes_meta = latest.get("notes_metadata") or []
        meta_by_id = {str(n.get("id")): n for n in notes_meta if n.get("id") is not None}
        prev_patches = state.get("patches_by_id") or {}

        pending_ids = {
            str(n.get("id"))
            for n in notes_meta
            if not n.get("deleted", False) and n.get("needs_review")
        }
        would_rerender = False
        would_resolve_count = 0
        for p in resolved_patches:
            nid = str(p["id"])
            cur = meta_by_id.get(nid)
            if cur is None:
                would_rerender = True
                would_resolve_count += 1
                continue
            if p.get("deleted") is not None and bool(p["deleted"]) != bool(cur.get("deleted", False)):
                would_rerender = True
                would_resolve_count += 1
            elif p.get("hand") in {"left", "right"} and p["hand"] != cur.get("hand"):
                would_rerender = True
                would_resolve_count += 1
            elif isinstance(p.get("midi_offset"), (int, float)) and int(p["midi_offset"]) != int(
                (prev_patches.get(nid) or {}).get("midi_offset", 0)
            ):
                would_rerender = True
                would_resolve_count += 1
            elif p.get("keep_grace") is True and (
                not bool(cur.get("is_grace", False)) or bool(cur.get("deleted", False))
            ):
                would_rerender = True
                would_resolve_count += 1
            elif (
                (p.get("accept_review") is True and nid in pending_ids)
                or (p.get("accept_review") is False and nid not in pending_ids)
            ):
                would_resolve_count += 1

            if p.get("accept_review") is True or p.get("deleted") is True:
                pending_ids.discard(nid)

        return {
            "valid": len(unknown_ids) == 0,
            "job_id": job_id,
            "current_revision": current_rev,
            "expected_revision_ok": True,
            "no_op": would_resolve_count == 0 and len(unknown_ids) == 0,
            "would_rerender": would_rerender,
            "would_resolve_count": would_resolve_count,
            "estimated_pending_count": len(pending_ids),
            "unknown_ids": unknown_ids,
            "warnings": warnings,
        }

    @app.post("/api/v1/jobs/{job_id}/reviews/resolve")
    def resolve_job_reviews(
        job_id: str,
        payload: AgentReviewResolvePayload,
        include_result: bool = Query(default=True),
        idempotency_key: Optional[str] = Header(default=None, alias="Idempotency-Key"),
    ):
        want_full = (
            payload.include_result if payload.include_result is not None else include_result
        )
        req_hash = hashlib.sha256(
            json.dumps(
                {"body": payload.model_dump(mode="json"), "want_full": want_full},
                sort_keys=True,
                ensure_ascii=False,
            ).encode("utf-8")
        ).hexdigest()

        if idempotency_key:
            cached = store.get_idempotent(job_id, idempotency_key)
            if cached is not None:
                prev_hash, prev_status, prev_body = cached
                if prev_hash != req_hash:
                    raise HTTPException(
                        status_code=422,
                        detail="Idempotency-Key reused with different request payload",
                    )
                return JSONResponse(
                    status_code=prev_status,
                    content={**prev_body, "idempotent_replay": True},
                )

        _, state = _load_job_state(job_id)

        current_rev = int(state.get("revision") or 1)
        if payload.expected_revision is not None and current_rev != payload.expected_revision:
            return _conflict_response(job_id, state, payload.expected_revision)

        prep = _prepare_decisions(state, payload.decisions)
        if prep["unknown_ids"]:
            raise HTTPException(
                status_code=422,
                detail=f"Unknown note ids: {', '.join(prep['unknown_ids'])}",
            )
        resolved_patches = prep["resolved_patches"]

        next_state, result, changed, rerendered = resolve_agent_review_patches(
            state=state,
            note_patches=resolved_patches,
            added_notes=[an.model_dump() for an in payload.added_notes],
        )
        if changed:
            if state.get("staged"):
                next_state["staged"] = True
                next_state["staged_at"] = time.time()
            store.save_state_to_disk(job_id, next_state)

        pending_count = sum(
            1
            for n in result.get("notes_metadata", [])
            if not n.get("deleted", False) and n.get("needs_review")
        )
        resolved_count = len(resolved_patches) if changed else 0

        if changed:
            event_payload = {
                "job_id": job_id,
                "revision": next_state.get("revision"),
                "updated_at": next_state.get("updated_at"),
                "pending_review_count": pending_count,
                "source": "agent_resolve",
                "resolved_count": resolved_count,
                "rerendered": rerendered,
            }
            store.publish_event(job_id, "review_resolved", event_payload)
            store.publish_global("job_updated", event_payload)

        if not want_full:
            touched_ids = {str(p["id"]) for p in resolved_patches}
            updated_notes = [
                n for n in result.get("notes_metadata", []) if str(n.get("id")) in touched_ids
            ]
            body = {
                "job_id": job_id,
                "revision": result.get("revision"),
                "updated_at": result.get("updated_at"),
                "resolved_count": resolved_count,
                "pending_review_count": pending_count,
                "no_op": not changed,
                "rerendered": rerendered,
                "warnings": prep["warnings"],
                "patches_by_id": next_state.get("patches_by_id", {}),
                "updated_notes": updated_notes,
            }
        else:
            body = {
                **result,
                "resolved_count": resolved_count,
                "pending_review_count": pending_count,
                "no_op": not changed,
                "rerendered": rerendered,
                "warnings": prep["warnings"],
            }

        if idempotency_key:
            store.save_idempotent(job_id, idempotency_key, req_hash, 200, body)
        return body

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
            override_bpm=payload.override_bpm,
            reset_bpm=payload.reset_bpm,
            downbeat_offset=payload.downbeat_offset,
            note_patches=[p.model_dump() for p in payload.note_patches],
            added_notes=[an.model_dump() for an in payload.added_notes],
        )
        if state.get("staged"):
            next_state["staged"] = True
            next_state["staged_at"] = time.time()
        store.save_state_to_disk(job_id, next_state)
        pending_count = sum(
            1
            for n in result.get("notes_metadata", [])
            if not n.get("deleted", False) and n.get("needs_review")
        )
        evt_data = {
            "job_id": job_id,
            "revision": next_state.get("revision"),
            "updated_at": next_state.get("updated_at"),
            "pending_review_count": pending_count,
            "source": "requantize",
        }
        store.publish_event(job_id, "requantized", evt_data)
        store.publish_global("job_updated", evt_data)
        return result

    @app.post("/api/v1/jobs/{job_id}/undo")
    def undo_job(job_id: str):
        _, state = _load_job_state(job_id)
        next_state, result, changed = undo_from_state(state)
        if changed:
            if state.get("staged"):
                next_state["staged"] = True
                next_state["staged_at"] = time.time()
            store.save_state_to_disk(job_id, next_state)
            pending_count = sum(
                1 for n in result.get("notes_metadata", []) if not n.get("deleted", False) and n.get("needs_review")
            )
            evt_data = {
                "job_id": job_id,
                "revision": next_state.get("revision"),
                "updated_at": next_state.get("updated_at"),
                "pending_review_count": pending_count,
                "source": "undo",
            }
            store.publish_event(job_id, "undo", evt_data)
            store.publish_global("job_updated", evt_data)
        return result

    @app.post("/api/v1/jobs/{job_id}/redo")
    def redo_job(job_id: str):
        _, state = _load_job_state(job_id)
        next_state, result, changed = redo_from_state(state)
        if changed:
            if state.get("staged"):
                next_state["staged"] = True
                next_state["staged_at"] = time.time()
            store.save_state_to_disk(job_id, next_state)
            pending_count = sum(
                1 for n in result.get("notes_metadata", []) if not n.get("deleted", False) and n.get("needs_review")
            )
            evt_data = {
                "job_id": job_id,
                "revision": next_state.get("revision"),
                "updated_at": next_state.get("updated_at"),
                "pending_review_count": pending_count,
                "source": "redo",
            }
            store.publish_event(job_id, "redo", evt_data)
            store.publish_global("job_updated", evt_data)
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

    @app.get("/api/v1/jobs/{job_id}/audio/slice")
    def get_audio_slice(
        job_id: str,
        start_sec: float = Query(default=0.0, ge=0.0),
        end_sec: float = Query(default=5.0, gt=0.0),
        analyze: bool = Query(default=False),
    ):
        import numpy as np
        import scipy.io.wavfile as wavfile

        rec = store.get_job(job_id)
        if rec is None:
            raise HTTPException(status_code=404, detail="Job not found")
        wav_path = Path(rec.wav_path) if rec.wav_path else store.job_dir(job_id) / "decoded.wav"
        if not wav_path.is_file():
            raise HTTPException(status_code=404, detail="Decoded WAV audio file not found")

        if analyze:
            state = rec.state if rec.state is not None else store.load_state_from_disk(job_id)
            notes_in_region: list[dict[str, Any]] = []
            if state:
                latest = state.get("latest_result") or {}
                raw_by_id = {str(n["id"]): n for n in state.get("raw_notes", [])}
                for n in latest.get("notes_metadata") or []:
                    if n.get("deleted", False):
                        continue
                    nid = str(n.get("id"))
                    raw = raw_by_id.get(nid, {})
                    t_on = float(raw.get("t_on", n.get("onset_sec", 0.0)))
                    if start_sec - 0.05 <= t_on <= end_sec + 0.05:
                        notes_in_region.append({**n, "t_on": t_on, "t_off": raw.get("t_off", t_on + 0.25)})
            try:
                analysis = analyze_slice_region(
                    wav_path=wav_path,
                    start_sec=start_sec,
                    end_sec=end_sec,
                    notes_in_region=notes_in_region,
                )
            except ValueError as exc:
                raise HTTPException(status_code=404, detail=str(exc)) from exc
            return {"job_id": job_id, **analysis}

        framerate, data = wavfile.read(str(wav_path), mmap=True)
        nframes = int(data.shape[0]) if hasattr(data, "shape") else len(data)
        if nframes <= 0 or framerate <= 0:
            raise HTTPException(status_code=404, detail="Audio file has zero frames")

        clamped_end = min(end_sec, start_sec + 20.0)
        if clamped_end <= start_sec:
            clamped_end = min(nframes / float(framerate), start_sec + 1.0)
        start_frame = min(nframes - 1, max(0, int(round(start_sec * framerate))))
        end_frame = min(nframes, max(start_frame + 1, int(round(clamped_end * framerate))))

        seg = np.asarray(data[start_frame:end_frame])
        if np.issubdtype(seg.dtype, np.floating):
            pcm16 = np.clip(seg * 32767.0, -32768.0, 32767.0).astype("<i2")
        elif seg.dtype == np.int16:
            pcm16 = seg.astype("<i2", copy=False)
        elif seg.dtype == np.int32:
            pcm16 = (seg >> 16).astype("<i2")
        elif seg.dtype == np.uint8:
            pcm16 = ((seg.astype(np.int16) - 128) << 8).astype("<i2")
        else:
            pcm16 = seg.astype("<i2")

        nchannels = 1 if pcm16.ndim == 1 else int(pcm16.shape[1])
        buf = io.BytesIO()
        with wave.open(buf, "wb") as out_wf:
            out_wf.setnchannels(nchannels)
            out_wf.setsampwidth(2)
            out_wf.setframerate(int(framerate))
            out_wf.writeframes(pcm16.tobytes())

        return Response(
            content=buf.getvalue(),
            media_type="audio/wav",
            headers={"Content-Disposition": f'inline; filename="{job_id}_slice.wav"'},
        )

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

    _start_parent_watchdog(args.parent_pid, args.data_dir)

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
