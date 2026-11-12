"""Job state management and atomic disk persistence (events_state.json)."""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import threading
import time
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
    created_at: float = field(default_factory=time.time)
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
        self._global_subscribers: list[asyncio.Queue] = []
        self._global_history: list[dict[str, Any]] = []
        self._global_seq: int = 0
        self._idempotency_cache: dict[tuple[str, str], tuple[str, int, dict[str, Any]]] = {}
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
        with self._lock:
            rec = self.get_job(job_id)
            if rec is None:
                return
            next_seq = len(rec.progress_history) + 1
            payload = {
                "seq": next_seq,
                "ts": round(time.time(), 3),
                "event": event_name,
                "data": data,
            }
            rec.progress_history.append(payload)
            subs = list(rec.subscribers)

        if self._loop is not None and not self._loop.is_closed():
            for q in subs:
                self._loop.call_soon_threadsafe(q.put_nowait, payload)

    def get_job_events(
        self, job_id: str, since: int = 0, limit: int = 100
    ) -> dict[str, Any]:
        with self._lock:
            rec = self.get_job(job_id)
            if rec is None:
                return {"job_id": job_id, "events": [], "next_since": 0, "latest_seq": 0}
            history = list(rec.progress_history)
        filtered = [item for item in history if int(item.get("seq", 0)) > since][:limit]
        latest_seq = int(history[-1]["seq"]) if history else 0
        next_since = int(filtered[-1]["seq"]) if filtered else latest_seq
        return {
            "job_id": job_id,
            "events": filtered,
            "next_since": max(since, next_since),
            "latest_seq": latest_seq,
        }

    def subscribe(self, job_id: str) -> tuple[asyncio.Queue, list[dict[str, Any]]]:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            rec = self.get_job(job_id)
            history = list(rec.progress_history) if rec else []
            if rec is not None:
                rec.subscribers.append(q)
        return q, history

    def unsubscribe(self, job_id: str, q: asyncio.Queue) -> None:
        with self._lock:
            rec = self._jobs.get(job_id)
            if rec is not None and q in rec.subscribers:
                rec.subscribers.remove(q)

    def publish_global(self, event_name: str, data: dict[str, Any]) -> None:
        with self._lock:
            self._global_seq += 1
            payload = {
                "seq": self._global_seq,
                "ts": round(time.time(), 3),
                "event": event_name,
                "data": data,
            }
            self._global_history.append(payload)
            if len(self._global_history) > 1000:
                self._global_history = self._global_history[-1000:]
            subs = list(self._global_subscribers)
        if self._loop is not None and not self._loop.is_closed():
            for q in subs:
                self._loop.call_soon_threadsafe(q.put_nowait, payload)

    def get_global_events(self, since: int = 0, limit: int = 100) -> dict[str, Any]:
        with self._lock:
            history = list(self._global_history)
            latest_seq = self._global_seq
        filtered = [item for item in history if int(item.get("seq", 0)) > since][:limit]
        next_since = int(filtered[-1]["seq"]) if filtered else latest_seq
        return {
            "events": filtered,
            "next_since": max(since, next_since),
            "latest_seq": latest_seq,
        }

    def get_idempotent(
        self, job_id: str, key: str
    ) -> Optional[tuple[str, int, dict[str, Any]]]:
        with self._lock:
            return self._idempotency_cache.get((job_id, key))

    def save_idempotent(
        self, job_id: str, key: str, req_hash: str, status_code: int, body: dict[str, Any]
    ) -> None:
        with self._lock:
            self._idempotency_cache[(job_id, key)] = (req_hash, status_code, body)
            if len(self._idempotency_cache) > 256:
                oldest = next(iter(self._idempotency_cache))
                del self._idempotency_cache[oldest]

    def subscribe_global(self) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            self._global_subscribers.append(q)
        return q

    def unsubscribe_global(self, q: asyncio.Queue) -> None:
        with self._lock:
            if q in self._global_subscribers:
                self._global_subscribers.remove(q)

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

    def stage_job(self, job_id: str) -> bool:
        rec = self.get_job(job_id)
        state = rec.state if (rec is not None and rec.state is not None) else self.load_state_from_disk(job_id)
        if state is None:
            return False
        state["staged"] = True
        state["staged_at"] = time.time()
        self.save_state_to_disk(job_id, state)
        return True

    def delete_job(self, job_id: str) -> bool:
        safe_id = os.path.basename(job_id)
        existed = False
        with self._lock:
            if safe_id in self._jobs:
                del self._jobs[safe_id]
                existed = True
        job_path = self.jobs_root / safe_id
        if job_path.exists():
            shutil.rmtree(job_path, ignore_errors=True)
            existed = True
        return existed

    def list_staged_jobs(self) -> list[dict[str, Any]]:
        items: list[dict[str, Any]] = []
        if not self.jobs_root.is_dir():
            return items
        for state_path in self.jobs_root.glob("*/events_state.json"):
            try:
                data = json.loads(state_path.read_text(encoding="utf-8"))
                if data.get("staged") and data.get("latest_result"):
                    items.append(
                        {
                            "job_id": data.get("job_id", state_path.parent.name),
                            "title": data.get("audio_filename") or data.get("title") or state_path.parent.name,
                            "staged_at": float(data.get("staged_at") or state_path.stat().st_mtime),
                            "result": data["latest_result"],
                            "patches_by_id": data.get("patches_by_id") or {},
                        }
                    )
            except Exception:
                continue
        items.sort(key=lambda x: x["staged_at"], reverse=True)
        return items

    @staticmethod
    def _summarize_state(
        job_id: str,
        status: str,
        state: Optional[dict[str, Any]],
        result: Optional[dict[str, Any]],
        fallback_ts: float,
    ) -> dict[str, Any]:
        latest = result or (state.get("latest_result") if state else None) or {}
        notes_meta = latest.get("notes_metadata") or []
        active_notes = [n for n in notes_meta if not n.get("deleted", False)]
        pending_count = sum(1 for n in active_notes if n.get("needs_review"))
        updated_at = float(
            (state or {}).get("updated_at")
            or latest.get("updated_at")
            or (state or {}).get("staged_at")
            or fallback_ts
        )
        return {
            "job_id": job_id,
            "status": status,
            "title": latest.get("title") or (state or {}).get("title") or job_id,
            "audio_filename": latest.get("audio_filename") or (state or {}).get("audio_filename") or "",
            "source_audio_hash": (state or {}).get("source_audio_hash") or latest.get("source_audio_hash"),
            "staged": bool((state or {}).get("staged", False)),
            "detected_key": latest.get("detected_key"),
            "detected_time_signature": latest.get("detected_time_signature"),
            "average_bpm": latest.get("average_bpm"),
            "base_bpm": latest.get("base_bpm") or (state or {}).get("base_bpm") or latest.get("average_bpm"),
            "total_notes": len(active_notes),
            "pending_review_count": pending_count,
            "revision": int((state or {}).get("revision") or latest.get("revision") or 1),
            "updated_at": round(updated_at, 3),
        }

    def list_all_states(self) -> list[dict[str, Any]]:
        """Load persisted/in-memory state dictionaries for all known jobs."""
        states_by_id: dict[str, dict[str, Any]] = {}
        with self._lock:
            for jid, rec in self._jobs.items():
                if rec.state is not None:
                    states_by_id[jid] = rec.state
        if self.jobs_root.is_dir():
            for state_path in self.jobs_root.glob("*/events_state.json"):
                try:
                    jid = state_path.parent.name
                    if jid in states_by_id:
                        continue
                    data = json.loads(state_path.read_text(encoding="utf-8"))
                    key = str(data.get("job_id") or jid)
                    states_by_id[key] = data
                except Exception:
                    continue
        return list(states_by_id.values())

    def list_jobs(self) -> list[dict[str, Any]]:
        summaries: dict[str, dict[str, Any]] = {}
        with self._lock:
            records = list(self._jobs.items())
        for job_id, rec in records:
            summaries[job_id] = self._summarize_state(
                job_id=job_id,
                status=rec.status,
                state=rec.state,
                result=rec.result,
                fallback_ts=rec.created_at,
            )

        if self.jobs_root.is_dir():
            for state_path in self.jobs_root.glob("*/events_state.json"):
                try:
                    jid = state_path.parent.name
                    if jid in summaries:
                        continue
                    data = json.loads(state_path.read_text(encoding="utf-8"))
                    job_id = str(data.get("job_id") or jid)
                    summaries[job_id] = self._summarize_state(
                        job_id=job_id,
                        status=str(data.get("status") or "completed"),
                        state=data,
                        result=data.get("latest_result"),
                        fallback_ts=state_path.stat().st_mtime,
                    )
                except Exception:
                    continue

        out = list(summaries.values())
        out.sort(key=lambda x: x["updated_at"], reverse=True)
        return out
