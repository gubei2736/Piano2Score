"""Job state management and atomic disk persistence (events_state.json)."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Optional


@dataclass
class JobRecord:
    job_id: str
    status: str = "queued"  # queued | running | completed | failed
    audio_path: str = ""
    wav_path: str = ""
    quantize_grid: str = "1/16"
    simplicity_mode: str = "standard"
    enable_pedal_clean: bool = True
    error: Optional[str] = None
    progress_history: list[dict[str, Any]] = field(default_factory=list)
    subscribers: list[asyncio.Queue] = field(default_factory=list)
    state: Optional[dict[str, Any]] = None
    result: Optional[dict[str, Any]] = None


class JobStore:
    """Thread-safe job store with disk persistence for crash-free /requantize recovery."""

    def __init__(self, data_dir: str | Path):
        self.data_dir = Path(data_dir)
        self.jobs_root = self.data_dir / "jobs"
        self.jobs_root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._jobs: dict[str, JobRecord] = {}
        self._loop: Optional[asyncio.AbstractEventLoop] = None

    def bind_event_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def job_dir(self, job_id: str) -> Path:
        safe_id = os.path.basename(job_id)
        d = self.jobs_root / safe_id
        d.mkdir(parents=True, exist_ok=True)
        return d

    def state_file(self, job_id: str) -> Path:
        return self.job_dir(job_id) / "events_state.json"

    def create_job(
        self,
        audio_path: str,
        quantize_grid: str = "1/16",
        simplicity_mode: str = "standard",
        enable_pedal_clean: bool = True,
    ) -> JobRecord:
        job_id = f"job_{uuid.uuid4().hex[:8]}"
        record = JobRecord(
            job_id=job_id,
            status="queued",
            audio_path=audio_path,
            quantize_grid=quantize_grid,
            simplicity_mode=simplicity_mode,
            enable_pedal_clean=enable_pedal_clean,
        )
        with self._lock:
            self._jobs[job_id] = record
        return record

    def get_job(self, job_id: str) -> Optional[JobRecord]:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is not None:
                return rec
        # Attempt lazy reload from disk after sidecar restart
        state = self.load_state_from_disk(job_id)
        if state is None:
            return None
        rec = JobRecord(
            job_id=job_id,
            status=state.get("status", "completed"),
            audio_path=state.get("audio_path", ""),
            wav_path=state.get("wav_path", ""),
            quantize_grid=state.get("quantize_grid", "1/16"),
            simplicity_mode=state.get("simplicity_mode", "standard"),
            enable_pedal_clean=bool(state.get("enable_pedal_clean", True)),
            state=state,
            result=state.get("latest_result"),
        )
        with self._lock:
            self._jobs[job_id] = rec
        return rec

    def publish_event(self, job_id: str, event_name: str, data: dict[str, Any]) -> None:
        payload = {"event": event_name, "data": data}
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is None:
                return
            rec.progress_history.append(payload)
            subs = list(rec.subscribers)

        if self._loop is not None and not self._loop.is_closed():
            for q in subs:
                self._loop.call_soon_threadsafe(q.put_nowait, payload)

    def subscribe(self, job_id: str) -> tuple[asyncio.Queue, list[dict[str, Any]]]:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            rec = self._jobs.get(job_id)
            history = list(rec.progress_history) if rec else []
            if rec is not None:
                rec.subscribers.append(q)
        return q, history

    def unsubscribe(self, job_id: str, q: asyncio.Queue) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is not None and q in rec.subscribers:
                rec.subscribers.remove(q)

    def save_state_to_disk(self, job_id: str, state: dict[str, Any]) -> Path:
        path = self.state_file(job_id)
        tmp_path = path.with_suffix(".json.tmp")
        serialized = json.dumps(state, ensure_ascii=False, indent=2)
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(serialized)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp_path, path)
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is not None:
                rec.state = state
                rec.result = state.get("latest_result")
                rec.status = state.get("status", rec.status)
        return path

    def load_state_from_disk(self, job_id: str) -> Optional[dict[str, Any]]:
        path = self.state_file(job_id)
        if not path.is_file():
            return None
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
