"""End-to-end topological pipeline orchestration and disk-backed requantization."""

from __future__ import annotations

import copy
import hashlib
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Optional

from backend.pipeline.audio_verify import analyze_note_spectrum, analyze_slice_region
from backend.pipeline.step0_audio_decode import decode_audio_to_wav
from backend.pipeline.step1_transcribe import refine_pedal_intervals, transcribe_audio
from backend.pipeline.step2_beat_track import (
    build_time_map,
    build_time_map_functions,
    track_beats_and_build_timemap,
)
from backend.pipeline.step3_clean_and_grace import clean_and_detect_grace
from backend.pipeline.step4_hand_split import split_hands
from backend.pipeline.step5_to_xml import build_musicxml_and_metadata, export_split_midi_bytes

ProgressCallback = Callable[[str, int, str], None]


def compute_file_sha256(path: str | Path) -> Optional[str]:
    """Compute SHA-256 hex digest of an audio file for source-lineage matching."""
    p = Path(path)
    if not p.is_file():
        return None
    h = hashlib.sha256()
    with open(p, "rb") as fh:
        while chunk := fh.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def _coalesce_float(val: Any, default: float) -> float:
    return default if val is None else float(val)


def _compute_acc_confidence(notes: list[dict[str, Any]]) -> float:
    active = [n for n in notes if not n.get("deleted", False)]
    if not active:
        return 1.0
    total = sum(_coalesce_float(n.get("p_conf"), 0.9) for n in active)
    return round(total / len(active), 4)


def _apply_patches_to_notes(
    notes: list[dict[str, Any]],
    patches_by_id: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    """Apply user overrides cleanly on top of pipeline step4 output."""
    patched: list[dict[str, Any]] = []
    for item in notes:
        n = dict(item)
        nid = str(n["id"])
        patch = patches_by_id.get(nid)
        if patch:
            if patch.get("hand") in {"left", "right"}:
                n["hand"] = patch["hand"]
                n["needs_review"] = False
                n["user_edited"] = True
            if isinstance(patch.get("midi_offset"), (int, float)):
                n["midi"] = max(21, min(108, int(n["midi"]) + int(patch["midi_offset"])))
                n["needs_review"] = False
                n["user_edited"] = True
            if patch.get("deleted") is True:
                n["deleted"] = True
                n["needs_review"] = False
                n["user_edited"] = True
            elif patch.get("deleted") is False:
                n["deleted"] = False
                n["user_edited"] = True
            if patch.get("keep_grace") is True:
                n["keep_grace"] = True
                n["needs_review"] = False
                n["user_edited"] = True
            if isinstance(patch.get("duration_ql"), (int, float)) and float(patch["duration_ql"]) > 0.0:
                n["override_duration_ql"] = round(float(patch["duration_ql"]), 4)
                n["needs_review"] = False
                n["user_edited"] = True
            if isinstance(patch.get("onset_offset_ql"), (int, float)):
                n["onset_offset_ql"] = round(float(patch["onset_offset_ql"]), 4)
                n["needs_review"] = False
                n["user_edited"] = True
            if patch.get("accept_review") is True:
                n["needs_review"] = False
                n["user_edited"] = True
        patched.append(n)
    return patched


def _capture_edit_snapshot(state: dict[str, Any]) -> dict[str, Any]:
    """Capture a lightweight snapshot of mutable score edits for Undo/Redo."""
    return {
        "patches_by_id": copy.deepcopy(state.get("patches_by_id") or {}),
        "user_added_notes": copy.deepcopy(state.get("user_added_notes") or []),
        "active_key": state.get("active_key"),
        "key_is_heuristic": bool(state.get("key_is_heuristic", True)),
        "active_time_signature": state.get("active_time_signature"),
        "time_signature_is_heuristic": bool(state.get("time_signature_is_heuristic", True)),
        "override_bpm": state.get("override_bpm"),
        "simplicity_mode": state.get("simplicity_mode", "standard"),
        "downbeat_offset": int(state.get("downbeat_offset") or 0),
    }


def run_full_pipeline(
    job_id: str,
    audio_path: str | Path,
    work_dir: str | Path,
    quantize_grid: str = "1/16",
    simplicity_mode: str = "standard",
    enable_pedal_clean: bool = True,
    device: Optional[str] = None,
    progress_cb: Optional[ProgressCallback] = None,
) -> dict[str, Any]:
    """Execute strict topological pipeline step0 -> step5 and return persistable job state."""
    wdir = Path(work_dir)
    wdir.mkdir(parents=True, exist_ok=True)
    src_path = Path(audio_path)

    def _emit(stage: str, percent: int, message: str) -> None:
        if progress_cb is not None:
            progress_cb(stage, percent, message)

    _emit("decode", 10, "正在使用内置 LGPL FFmpeg 解码音频...")
    wav_path = decode_audio_to_wav(src_path, wdir / "decoded.wav")

    _emit("transcribe", 50, "正在运行 Transkun V2 提取音符与延音踏板...")
    s1 = transcribe_audio(wav_path, device=device)
    raw_notes = s1["notes"]
    pedal_intervals = s1["pedal_intervals"]
    duration_sec = float(s1["duration_sec"])

    _emit("beat_track", 75, "正在运行 Beat This 分析自由速度与小节线...")
    s2 = track_beats_and_build_timemap(
        wav_path=wav_path,
        raw_notes=raw_notes,
        duration_sec=duration_sec,
        device=device,
        pedal_intervals=pedal_intervals,
    )
    beats = s2["beats"]
    downbeats = s2["downbeats"]
    detected_ts = s2["detected_time_signature"]
    ts_heuristic = bool(s2["time_signature_is_heuristic"])
    time_map = s2["time_map"]
    average_bpm = float(s2["average_bpm"])

    _emit("quantize", 90, "正在分离左右手声部并排版五线谱...")
    sec_to_ql, _, local_beat_period = build_time_map_functions(time_map)

    cleaned_notes = clean_and_detect_grace(
        raw_notes=raw_notes,
        sec_to_ql_fn=sec_to_ql,
        local_beat_period_fn=local_beat_period,
        quantize_grid=quantize_grid,
        enable_pedal_clean=enable_pedal_clean,
    )
    split_notes = split_hands(cleaned_notes)

    title = src_path.stem
    musicxml, detected_key, notes_metadata, enriched_pedals = build_musicxml_and_metadata(
        notes=split_notes,
        pedal_intervals=pedal_intervals,
        sec_to_ql_fn=sec_to_ql,
        time_signature=detected_ts,
        average_bpm=average_bpm,
        override_key=None,
        simplicity_mode=simplicity_mode,
        quantize_grid=quantize_grid,
        title=title,
    )
    acc_conf = _compute_acc_confidence(split_notes)
    source_audio_hash = compute_file_sha256(src_path) or compute_file_sha256(wav_path)

    now_ts = round(time.time(), 3)
    result = {
        "job_id": job_id,
        "title": title,
        "audio_filename": src_path.name,
        "source_audio_hash": source_audio_hash,
        "detected_key": detected_key,
        "key_is_heuristic": True,
        "detected_time_signature": detected_ts,
        "time_signature_is_heuristic": ts_heuristic,
        "average_bpm": average_bpm,
        "base_bpm": average_bpm,
        "acc_confidence_estimate": acc_conf,
        "musicxml_content": musicxml,
        "time_map": time_map,
        "pedal_intervals": enriched_pedals,
        "notes_metadata": notes_metadata,
        "audio_url": f"/api/v1/jobs/{job_id}/audio",
        "simplicity_mode": simplicity_mode,
        "duration_sec": round(duration_sec, 4),
        "patches_by_id": {},
        "revision": 1,
        "updated_at": now_ts,
    }

    state = {
        "job_id": job_id,
        "status": "completed",
        "title": title,
        "audio_filename": src_path.name,
        "audio_path": str(src_path),
        "wav_path": str(wav_path),
        "source_audio_hash": source_audio_hash,
        "duration_sec": round(duration_sec, 4),
        "quantize_grid": quantize_grid,
        "simplicity_mode": simplicity_mode,
        "enable_pedal_clean": enable_pedal_clean,
        "raw_notes": raw_notes,
        "pedal_intervals": pedal_intervals,
        "beats": beats,
        "downbeats": downbeats,
        "detected_key": detected_key,
        "key_is_heuristic": True,
        "detected_time_signature": detected_ts,
        "time_signature_is_heuristic": ts_heuristic,
        "base_bpm": average_bpm,
        "override_bpm": None,
        "active_key": detected_key,
        "active_time_signature": detected_ts,
        "patches_by_id": {},
        "revision": 1,
        "updated_at": now_ts,
        "latest_result": result,
    }
    return state


def requantize_from_state(
    state: dict[str, Any],
    override_key: Optional[str] = None,
    override_time_signature: Optional[str] = None,
    simplicity_mode: Optional[str] = None,
    override_bpm: Optional[float] = None,
    reset_bpm: bool = False,
    note_patches: Optional[list[dict[str, Any]]] = None,
    added_notes: Optional[list[dict[str, Any]]] = None,
    downbeat_offset: Optional[int] = None,
    push_history: bool = True,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Fast disk-backed requantization without re-running acoustic neural networks."""
    prev_snapshot = _capture_edit_snapshot(state)
    next_state = copy.deepcopy(state)
    job_id = str(next_state["job_id"])

    active_ts = override_time_signature or next_state.get("active_time_signature") or next_state["detected_time_signature"]
    ts_is_heuristic = (
        False if override_time_signature else bool(next_state.get("time_signature_is_heuristic", True))
    )

    active_key = override_key if override_key is not None else next_state.get("active_key")
    key_is_heuristic = False if override_key is not None else bool(next_state.get("key_is_heuristic", True))

    active_simplicity = simplicity_mode or next_state.get("simplicity_mode", "standard")
    active_downbeat_offset = (
        int(downbeat_offset)
        if downbeat_offset is not None
        else int(next_state.get("downbeat_offset") or 0)
    )
    quantize_grid = next_state.get("quantize_grid", "1/16")
    enable_pedal_clean = bool(next_state.get("enable_pedal_clean", True))

    patches_by_id: dict[str, dict[str, Any]] = dict(next_state.get("patches_by_id", {}))
    for p in note_patches or []:
        nid = str(p["id"])
        existing = dict(patches_by_id.get(nid, {"id": nid}))
        for k, v in p.items():
            if v is not None:
                existing[k] = v
        patches_by_id[nid] = existing

    # Merge user added notes
    user_added_notes: list[dict[str, Any]] = list(next_state.get("user_added_notes") or [])
    if added_notes:
        existing_added_ids = {str(n.get("id")) for n in user_added_notes if n.get("id")}
        for an in added_notes:
            an_id = str(an.get("id") or f"user_note_{uuid.uuid4().hex[:8]}")
            an_entry = dict(an)
            an_entry["id"] = an_id
            if an_id in existing_added_ids:
                for idx, item in enumerate(user_added_notes):
                    if str(item.get("id")) == an_id:
                        user_added_notes[idx] = an_entry
                        break
            else:
                user_added_notes.append(an_entry)
                existing_added_ids.add(an_id)
    next_state["user_added_notes"] = user_added_notes

    time_map, detected_bpm = build_time_map(
        beats=next_state["beats"],
        time_signature=active_ts,
        downbeats=next_state.get("downbeats"),
        downbeat_offset=active_downbeat_offset,
    )
    detected_bpm = round(float(detected_bpm), 1)
    # When time signature changes without manual BPM lock, track the new meter's tactus BPM cleanly
    prev_ts = next_state.get("active_time_signature") or next_state.get("detected_time_signature")
    if override_time_signature and prev_ts and override_time_signature != prev_ts:
        base_bpm = detected_bpm
    else:
        base_bpm = round(_coalesce_float(next_state.get("base_bpm"), detected_bpm), 1)

    if reset_bpm:
        stored_override_bpm: Optional[float] = None
        average_bpm = base_bpm
    elif override_bpm is not None:
        clamped_bpm = round(max(24.0, min(300.0, float(override_bpm))), 1)
        if abs(clamped_bpm - base_bpm) < 0.05:
            stored_override_bpm = None
            average_bpm = base_bpm
        else:
            stored_override_bpm = clamped_bpm
            average_bpm = clamped_bpm
    else:
        prev_override = next_state.get("override_bpm")
        stored_override_bpm = round(float(prev_override), 1) if prev_override is not None else None
        average_bpm = stored_override_bpm if stored_override_bpm is not None else base_bpm

    sec_to_ql, _, local_beat_period = build_time_map_functions(time_map)

    # Combine raw notes from acoustic model with user manually added notes
    combined_raw_notes = list(next_state["raw_notes"])
    for un in user_added_notes:
        onset_sec = float(un["onset_sec"])
        dur_sec = un.get("duration_sec")
        if dur_sec is None and un.get("duration_ql"):
            dur_sec = float(un["duration_ql"]) * (60.0 / max(20.0, average_bpm))
        if dur_sec is None or dur_sec <= 0:
            dur_sec = 0.3
        dur_sec = max(0.04, float(dur_sec))
        t_off = float(un.get("t_off") or (onset_sec + dur_sec))
        un_id = str(un["id"])

        combined_raw_notes.append({
            "id": un_id,
            "t_on": onset_sec,
            "t_off": t_off,
            "pitch": un.get("pitch") or f"M{un['midi']}",
            "midi": int(un["midi"]),
            "velocity": int(un.get("velocity", 80)),
            "p_conf": 1.0,
            "needs_review": False,
            "is_user_added": True,
            "user_edited": True,
            "hand": un.get("hand") or "right",
            **(
                {"override_duration_ql": float(un["duration_ql"])}
                if isinstance(un.get("duration_ql"), (int, float)) and float(un["duration_ql"]) > 0
                else {}
            ),
        })
        if un.get("hand"):
            if un_id not in patches_by_id:
                patches_by_id[un_id] = {"id": un_id, "hand": un["hand"]}
            else:
                patches_by_id[un_id].setdefault("hand", un["hand"])

    preserved_keys = set(patches_by_id.keys()).union({str(un["id"]) for un in user_added_notes})
    cleaned_notes = clean_and_detect_grace(
        raw_notes=combined_raw_notes,
        sec_to_ql_fn=sec_to_ql,
        local_beat_period_fn=local_beat_period,
        quantize_grid=quantize_grid,
        enable_pedal_clean=enable_pedal_clean,
        preserved_ids=preserved_keys,
    )
    split_notes = split_hands(cleaned_notes)
    patched_notes = _apply_patches_to_notes(split_notes, patches_by_id)
    refined_pedals = refine_pedal_intervals(
        next_state.get("pedal_intervals") or [],
        notes=patched_notes,
        duration_sec=next_state.get("duration_sec"),
    )

    title = next_state.get("title", "Piano2Score")
    musicxml, resolved_key, notes_metadata, enriched_pedals = build_musicxml_and_metadata(
        notes=patched_notes,
        pedal_intervals=refined_pedals,
        sec_to_ql_fn=sec_to_ql,
        time_signature=active_ts,
        average_bpm=average_bpm,
        override_key=active_key,
        simplicity_mode=active_simplicity,
        quantize_grid=quantize_grid,
        title=title,
    )
    acc_conf = _compute_acc_confidence(patched_notes)
    next_revision = int(next_state.get("revision") or 1) + 1
    now_ts = round(time.time(), 3)

    next_state["active_time_signature"] = active_ts
    next_state["time_signature_is_heuristic"] = ts_is_heuristic
    next_state["active_key"] = resolved_key
    next_state["key_is_heuristic"] = key_is_heuristic
    next_state["base_bpm"] = base_bpm
    next_state["override_bpm"] = stored_override_bpm
    next_state["simplicity_mode"] = active_simplicity
    next_state["downbeat_offset"] = active_downbeat_offset
    next_state["patches_by_id"] = patches_by_id

    if push_history and _capture_edit_snapshot(next_state) != prev_snapshot:
        undo_stack = list(next_state.get("undo_stack") or [])
        undo_stack.append(prev_snapshot)
        if len(undo_stack) > 30:
            undo_stack = undo_stack[-30:]
        next_state["undo_stack"] = undo_stack
        next_state["redo_stack"] = []

    result = {
        "job_id": job_id,
        "title": title,
        "audio_filename": next_state.get("audio_filename", f"{title}.wav"),
        "detected_key": resolved_key,
        "key_is_heuristic": key_is_heuristic,
        "detected_time_signature": active_ts,
        "time_signature_is_heuristic": ts_is_heuristic,
        "average_bpm": average_bpm,
        "base_bpm": base_bpm,
        "downbeat_offset": active_downbeat_offset,
        "acc_confidence_estimate": acc_conf,
        "musicxml_content": musicxml,
        "time_map": time_map,
        "pedal_intervals": enriched_pedals,
        "notes_metadata": notes_metadata,
        "audio_url": f"/api/v1/jobs/{job_id}/audio",
        "simplicity_mode": active_simplicity,
        "duration_sec": next_state.get("duration_sec"),
        "patches_by_id": patches_by_id,
        "can_undo": len(next_state.get("undo_stack") or []) > 0,
        "can_redo": len(next_state.get("redo_stack") or []) > 0,
        "revision": next_revision,
        "updated_at": now_ts,
    }

    next_state["revision"] = next_revision
    next_state["updated_at"] = now_ts
    next_state["latest_result"] = result

    return next_state, result


def undo_from_state(state: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], bool]:
    """Pop the latest snapshot from undo_stack and requantize without losing redo history."""
    undo_stack = list(state.get("undo_stack") or [])
    if not undo_stack:
        latest = state.get("latest_result") or {}
        return state, latest, False

    curr_snap = _capture_edit_snapshot(state)
    target_snap = undo_stack.pop()
    redo_stack = list(state.get("redo_stack") or [])
    redo_stack.append(curr_snap)

    restored = copy.deepcopy(state)
    restored.update(target_snap)
    restored["undo_stack"] = undo_stack
    restored["redo_stack"] = redo_stack[-30:]
    next_state, result = requantize_from_state(restored, push_history=False)
    return next_state, result, True


def redo_from_state(state: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any], bool]:
    """Pop the latest snapshot from redo_stack and requantize."""
    redo_stack = list(state.get("redo_stack") or [])
    if not redo_stack:
        latest = state.get("latest_result") or {}
        return state, latest, False

    curr_snap = _capture_edit_snapshot(state)
    target_snap = redo_stack.pop()
    undo_stack = list(state.get("undo_stack") or [])
    undo_stack.append(curr_snap)

    restored = copy.deepcopy(state)
    restored.update(target_snap)
    restored["undo_stack"] = undo_stack[-30:]
    restored["redo_stack"] = redo_stack
    next_state, result = requantize_from_state(restored, push_history=False)
    return next_state, result, True


def resolve_agent_review_patches(
    state: dict[str, Any],
    note_patches: Optional[list[dict[str, Any]]] = None,
    added_notes: Optional[list[dict[str, Any]]] = None,
) -> tuple[dict[str, Any], dict[str, Any], bool, bool]:
    """Apply agent review decisions efficiently.

    Returns ``(next_state, result, changed, rerendered)``:
    - No-op requests skip both music21 rendering and revision increments.
    - Metadata-only accept/review-flag updates mutate cached metadata in O(1) without music21.
    - Structural changes (delete, hand reassignment, transpose, keep_grace, duration/onset, added_notes) invoke full requantize.
    """
    incoming = [dict(p) for p in (note_patches or []) if p.get("id")]
    incoming_added = [dict(a) for a in (added_notes or []) if isinstance(a.get("midi"), (int, float))]
    latest = state.get("latest_result")
    prev_patches: dict[str, dict[str, Any]] = dict(state.get("patches_by_id") or {})

    if not incoming and not incoming_added:
        if isinstance(latest, dict):
            return state, latest, False, False
        next_state, result = requantize_from_state(state=state, note_patches=[])
        return next_state, result, True, True

    if incoming_added:
        next_state, result = requantize_from_state(
            state=state,
            note_patches=incoming,
            added_notes=incoming_added,
        )
        return next_state, result, True, True

    merged_patches: dict[str, dict[str, Any]] = {
        str(k): dict(v) for k, v in prev_patches.items()
    }
    for p in incoming:
        nid = str(p["id"])
        existing = dict(merged_patches.get(nid, {"id": nid}))
        for k, v in p.items():
            if v is not None:
                existing[k] = v
        merged_patches[nid] = existing

    patches_changed = merged_patches != prev_patches

    if isinstance(latest, dict) and isinstance(latest.get("notes_metadata"), list):
        meta_by_id = {
            str(item.get("id")): item
            for item in latest["notes_metadata"]
            if item.get("id") is not None
        }
        needs_rerender = False
        review_state_changed = False

        for p in incoming:
            nid = str(p["id"])
            cur_meta = meta_by_id.get(nid)
            if cur_meta is None:
                # Restoring a previously deleted/pruned note requires full requantize
                needs_rerender = True
                break

            if p.get("deleted") is not None and bool(p["deleted"]) != bool(cur_meta.get("deleted", False)):
                needs_rerender = True
                break
            if p.get("hand") in {"left", "right"} and p["hand"] != cur_meta.get("hand"):
                needs_rerender = True
                break
            if isinstance(p.get("midi_offset"), (int, float)):
                prev_offset = int((prev_patches.get(nid) or {}).get("midi_offset", 0))
                if int(p["midi_offset"]) != prev_offset:
                    needs_rerender = True
                    break
            if p.get("keep_grace") is True and (
                not bool(cur_meta.get("is_grace", False))
                or bool(cur_meta.get("deleted", False))
            ):
                needs_rerender = True
                break
            if isinstance(p.get("duration_ql"), (int, float)) or isinstance(p.get("onset_offset_ql"), (int, float)):
                needs_rerender = True
                break

            if p.get("accept_review") is True and bool(cur_meta.get("needs_review", False)):
                review_state_changed = True
            elif p.get("accept_review") is False and not bool(cur_meta.get("needs_review", False)):
                review_state_changed = True

        if not needs_rerender:
            if not patches_changed and not review_state_changed:
                return state, latest, False, False

            prev_snapshot = _capture_edit_snapshot(state)
            next_state = copy.deepcopy(state)
            next_result = copy.deepcopy(latest)
            next_rev = int(next_state.get("revision") or 1) + 1
            now_ts = round(time.time(), 3)

            next_meta_by_id = {
                str(item.get("id")): item
                for item in next_result.get("notes_metadata", [])
                if item.get("id") is not None
            }
            for p in incoming:
                nid = str(p["id"])
                target = next_meta_by_id.get(nid)
                if target is None:
                    continue
                if p.get("accept_review") is True:
                    target["needs_review"] = False
                elif p.get("accept_review") is False:
                    target["needs_review"] = True

            undo_stack = list(next_state.get("undo_stack") or [])
            undo_stack.append(prev_snapshot)
            next_state["undo_stack"] = undo_stack[-30:]
            next_state["redo_stack"] = []

            next_result["patches_by_id"] = merged_patches
            next_result["can_undo"] = True
            next_result["can_redo"] = False
            next_result["revision"] = next_rev
            next_result["updated_at"] = now_ts

            next_state["patches_by_id"] = merged_patches
            next_state["revision"] = next_rev
            next_state["updated_at"] = now_ts
            next_state["latest_result"] = next_result
            return next_state, next_result, True, False

    next_state, result = requantize_from_state(state=state, note_patches=incoming)
    return next_state, result, True, True


def export_job_midi_from_state(state: dict[str, Any]) -> bytes:
    """Build split-hand MIDI bytes reflecting latest user patches and tempo from persisted state."""
    latest = state.get("latest_result", {})
    notes_meta = latest.get("notes_metadata", [])
    raw_by_id = {str(n["id"]): n for n in state.get("raw_notes", [])}
    target_bpm = max(24.0, _coalesce_float(latest.get("average_bpm"), 100.0))
    base_bpm = max(24.0, _coalesce_float(latest.get("base_bpm") or state.get("base_bpm"), target_bpm))
    tempo_scale = base_bpm / target_bpm
    sec_per_ql = 60.0 / target_bpm

    midi_notes: list[dict[str, Any]] = []
    for m in notes_meta:
        if m.get("deleted", False):
            continue
        raw = raw_by_id.get(str(m["id"]), {})
        t_on = float(m["onset_sec"]) * tempo_scale
        duration_ql = _coalesce_float(m.get("duration_ql"), 0.5)
        raw_t_off = raw.get("t_off")
        t_off = (
            float(raw_t_off) * tempo_scale
            if raw_t_off is not None
            else (t_on + max(0.05, duration_ql * sec_per_ql))
        )
        midi_notes.append(
            {
                "midi": int(m["midi"]),
                "t_on": t_on,
                "t_off": max(t_on + 0.04, t_off),
                "velocity": int(raw.get("velocity", 72)),
                "hand": m.get("hand", "right"),
            }
        )
    scaled_pedals = [
        {
            "start_sec": float(p["start_sec"]) * tempo_scale,
            "end_sec": float(p["end_sec"]) * tempo_scale,
        }
        for p in state.get("pedal_intervals", [])
    ]
    return export_split_midi_bytes(
        notes=midi_notes,
        pedal_intervals=scaled_pedals,
        average_bpm=target_bpm,
    )


def _detect_simultaneous_overtone_parent(
    note: dict[str, Any],
    vel: int,
    active_notes: list[dict[str, Any]],
    raw_by_id: dict[str, dict[str, Any]],
) -> Optional[dict[str, Any]]:
    """Find a louder contemporaneous note an octave/twelfth below (harmonic ghost clue)."""
    nid = str(note.get("id"))
    midi = int(note.get("midi", 60))
    t_on = float(note.get("onset_sec", 0.0))
    for other in active_notes:
        oid = str(other.get("id"))
        if oid == nid:
            continue
        dt = abs(float(other.get("onset_sec", 0.0)) - t_on)
        if dt > 0.055:
            continue
        interval = midi - int(other.get("midi", 60))
        if interval not in {12, 19, 24}:
            continue
        o_raw = raw_by_id.get(oid, {})
        o_vel = int(o_raw.get("velocity", other.get("velocity", 72)) or 72)
        if o_vel >= max(vel + 18, int(round(vel * 1.35))):
            return {
                "parent_id": oid,
                "parent_pitch": other.get("pitch"),
                "parent_midi": int(other.get("midi", 60)),
                "parent_velocity": o_vel,
                "interval_semitones": interval,
            }
    return None


def _build_review_suggestion(
    m: dict[str, Any],
    raw: dict[str, Any],
    active_notes: list[dict[str, Any]],
    raw_by_id: dict[str, dict[str, Any]],
    cached_spectral: Optional[dict[str, Any]] = None,
) -> dict[str, Any]:
    """Synthesize structured suggestion {action, ..., confidence, evidence, alternative}."""
    reason = str(m.get("review_reason") or "")
    hand = str(m.get("hand") or "right")
    alt_hand = "right" if hand == "left" else "left"
    midi = int(m.get("midi", 60))
    t_on = float(raw.get("t_on", m.get("onset_sec", 0.0)))
    t_off = float(raw.get("t_off", t_on + 0.25))
    vel = int(raw.get("velocity", 72) or 72)
    p_conf = _coalesce_float(m.get("confidence", raw.get("p_conf")), 0.8)
    base_ev = dict(m.get("review_evidence") or {})
    if cached_spectral:
        base_ev["spectral_verification"] = {
            "verdict": cached_spectral.get("verdict"),
            "f0_snr_db": cached_spectral.get("f0_snr_db"),
            "harmonic_snr_db": cached_spectral.get("harmonic_snr_db"),
            "onset_jump_db": cached_spectral.get("onset_jump_db"),
            "rms_db": cached_spectral.get("rms_db"),
            "suboctave_stronger": cached_spectral.get("suboctave_stronger"),
            "reason": cached_spectral.get("reason"),
        }

    if reason == "hand_ambiguous":
        margin = _coalesce_float(base_ev.get("relative_cost_margin"), 0.08)
        base_ev.setdefault("assigned_hand", hand)
        base_ev.setdefault("alternative_hand", alt_hand)
        base_ev.setdefault("distance_to_middle_c", midi - 60)
        base_ev["audio_sufficient"] = False
        conf = round(min(0.88, max(0.51, 0.52 + 0.8 * margin)), 3)
        alt_label = "左手" if alt_hand == "left" else "右手"
        return {
            "action": "accept",
            "hand": hand,
            "confidence": conf,
            "audio_check_recommended": False,
            "evidence": base_ev,
            "alternative": {
                "action": "set_hand",
                "hand": alt_hand,
                "reason": f"若结合上下文声部旋律线更连续则改分至{alt_label}（单声道音频无法区分左右手）",
            },
        }

    if reason == "grace_candidate" or bool(m.get("is_grace", False)):
        dur_ms = _coalesce_float(base_ev.get("duration_ms"), max(0.0, t_off - t_on) * 1000.0)
        vel_ratio = _coalesce_float(base_ev.get("velocity_ratio"), 0.65)
        base_ev.setdefault("duration_ms", round(dur_ms, 1))
        base_ev.setdefault("grace_velocity", vel)
        base_ev.setdefault("velocity_ratio", round(vel_ratio, 3))
        base_ev.setdefault("audio_sufficient", True)

        spec_verdict = (cached_spectral or {}).get("verdict")
        likely_ghost = (
            spec_verdict == "likely_ghost"
            or (spec_verdict != "likely_real" and (vel < 20 or vel_ratio < 0.32 or dur_ms < 22.0))
        )
        if likely_ghost:
            conf = 0.78 if spec_verdict == "likely_ghost" else 0.66
            return {
                "action": "delete",
                "confidence": conf,
                "audio_check_recommended": cached_spectral is None,
                "evidence": base_ev,
                "alternative": {
                    "action": "keep_grace",
                    "reason": "若频谱中可确认独立前倚音起音峰则保留为装饰音",
                },
            }

        conf = 0.84 if spec_verdict == "likely_real" else round(min(0.85, max(0.58, 0.55 + 0.25 * vel_ratio)), 3)
        return {
            "action": "keep_grace",
            "confidence": conf,
            "audio_check_recommended": cached_spectral is None,
            "evidence": base_ev,
            "alternative": {
                "action": "delete",
                "reason": "若仅为主音共振或机械触键杂音则删除",
            },
        }

    overtone = _detect_simultaneous_overtone_parent(m, vel, active_notes, raw_by_id)
    base_ev.setdefault("p_conf", round(p_conf, 4))
    base_ev.setdefault("velocity", vel)
    base_ev.setdefault("duration_ms", round(max(0.0, t_off - t_on) * 1000.0, 1))
    base_ev.setdefault("audio_sufficient", True)
    if overtone:
        base_ev["overtone_candidate"] = overtone

    spec_verdict = (cached_spectral or {}).get("verdict")
    if spec_verdict == "likely_ghost" or (
        spec_verdict != "likely_real"
        and ((overtone is not None and (p_conf < 0.68 or vel < 36)) or (p_conf < 0.52 and vel < 28))
    ):
        conf = 0.82 if spec_verdict == "likely_ghost" else 0.68
        alt_obj: dict[str, Any] = {
            "action": "accept",
            "reason": "若确有独立琴弦起音与基频峰则予以保留",
        }
        if overtone and overtone.get("interval_semitones") in {12, 24}:
            alt_obj["transpose_hint_midi_offset"] = -int(overtone["interval_semitones"])
        return {
            "action": "delete",
            "confidence": conf,
            "audio_check_recommended": cached_spectral is None,
            "evidence": base_ev,
            "alternative": alt_obj,
        }

    conf = 0.85 if spec_verdict == "likely_real" else round(min(0.84, max(0.52, p_conf)), 3)
    return {
        "action": "accept",
        "confidence": conf,
        "audio_check_recommended": cached_spectral is None,
        "evidence": base_ev,
        "alternative": {
            "action": "delete",
            "reason": "若经 /notes/verify 或窄窗频谱核验基频明显缺失则删除",
        },
    }


def verify_job_notes_audio(
    state: dict[str, Any],
    wav_path: Path,
    note_ids: Optional[list[str]] = None,
    pre_sec: float = 0.12,
    post_sec: float = 0.28,
    include_spectral_peaks: bool = True,
    force_recompute: bool = False,
) -> tuple[dict[str, Any], list[dict[str, Any]], bool]:
    """Compute and cache spectral verification evidence for pending/requested notes."""
    import scipy.io.wavfile as wavfile

    latest = state.get("latest_result") or {}
    notes_meta = latest.get("notes_metadata") or []
    raw_by_id = {str(n["id"]): n for n in state.get("raw_notes", [])}
    cache: dict[str, dict[str, Any]] = dict(state.get("audio_verification_cache") or {})

    wanted = {str(i).strip() for i in note_ids if str(i).strip()} if note_ids else None
    targets: list[dict[str, Any]] = []
    for n in notes_meta:
        if n.get("deleted", False):
            continue
        nid = str(n.get("id"))
        if wanted is not None:
            if nid in wanted:
                targets.append(n)
        elif n.get("needs_review"):
            targets.append(n)

    if not targets:
        return state, [], False

    framerate: Optional[int] = None
    data: Any = None
    nframes = 0
    cache_mutated = False
    verified: list[dict[str, Any]] = []

    for n in targets:
        nid = str(n["id"])
        raw = raw_by_id.get(nid, {})
        t_on = float(raw.get("t_on", n.get("onset_sec", 0.0)))
        t_off = float(raw.get("t_off", t_on + 0.25))
        midi = int(n.get("midi", 60))
        sig_key = f"{round(t_on, 4)}:{midi}"

        cached_entry = None if force_recompute else cache.get(nid)
        if cached_entry and cached_entry.get("_sig") == sig_key:
            spec = {k: v for k, v in cached_entry.items() if k != "_sig"}
            is_cached = True
        else:
            if data is None:
                framerate, data = wavfile.read(str(wav_path), mmap=True)
                nframes = int(data.shape[0]) if hasattr(data, "shape") else len(data)
                if nframes <= 0 or framerate <= 0:
                    raise ValueError("Decoded WAV file has zero frames")
            spec = analyze_note_spectrum(
                data=data,
                framerate=int(framerate),
                nframes=nframes,
                midi=midi,
                t_on=t_on,
                t_off=t_off,
                pre_sec=pre_sec,
                post_sec=post_sec,
                include_spectral_peaks=include_spectral_peaks,
                is_grace=bool(n.get("is_grace", False)),
            )
            cache[nid] = {**spec, "_sig": sig_key}
            cache_mutated = True
            is_cached = False

        verified.append(
            {
                "id": nid,
                "pitch": n.get("pitch"),
                "midi": midi,
                "onset_sec": round(t_on, 4),
                "review_reason": n.get("review_reason"),
                "cached": is_cached,
                "spectral": spec,
            }
        )

    if cache_mutated:
        next_state = copy.deepcopy(state)
        next_state["audio_verification_cache"] = cache
        return next_state, verified, True
    return state, verified, False


def extract_reference_suggestions(
    target_state: dict[str, Any],
    candidate_states: list[dict[str, Any]],
    only_finalized: bool = False,
) -> dict[str, Any]:
    """Match notes against same-source-audio historical jobs for explicit lineage reference."""
    target_job_id = str(target_state.get("job_id") or "")
    target_hash = target_state.get("source_audio_hash")
    target_latest = target_state.get("latest_result") or {}
    target_notes = [n for n in (target_latest.get("notes_metadata") or []) if not n.get("deleted", False)]

    references: list[dict[str, Any]] = []
    if not target_hash:
        return {
            "job_id": target_job_id,
            "source_audio_hash": None,
            "references": [],
        }

    for ref_state in candidate_states:
        ref_id = str(ref_state.get("job_id") or "")
        if not ref_id or ref_id == target_job_id:
            continue
        if ref_state.get("source_audio_hash") != target_hash:
            continue

        ref_latest = ref_state.get("latest_result") or {}
        ref_notes = ref_latest.get("notes_metadata") or []
        ref_patches = ref_state.get("patches_by_id") or {}
        ref_pending = sum(
            1 for n in ref_notes if not n.get("deleted", False) and n.get("needs_review")
        )
        if only_finalized and ref_pending > 0:
            continue
        if ref_pending > 0 and not ref_patches:
            continue

        ref_by_id = {str(n.get("id")): n for n in ref_notes if n.get("id") is not None}
        ref_by_coord: dict[tuple[int, int], dict[str, Any]] = {}
        for n in ref_notes:
            key = (int(round(float(n.get("onset_sec", 0.0)) * 50.0)), int(n.get("midi", 60)))
            ref_by_coord.setdefault(key, n)

        matched_decisions: list[dict[str, Any]] = []
        for tn in target_notes:
            if not tn.get("needs_review"):
                continue
            tn_id = str(tn.get("id"))
            rn = ref_by_id.get(tn_id)
            if rn is None:
                t_key = (int(round(float(tn.get("onset_sec", 0.0)) * 50.0)), int(tn.get("midi", 60)))
                rn = ref_by_coord.get(t_key)
            if rn is None:
                continue

            rn_id = str(rn.get("id"))
            r_patch = ref_patches.get(rn_id) or {}
            if rn.get("deleted", False):
                suggested = {"action": "delete"}
            elif r_patch.get("midi_offset"):
                suggested = {"action": "transpose", "midi_offset": int(r_patch["midi_offset"])}
            elif rn.get("hand") != tn.get("hand") and rn.get("hand") in {"left", "right"}:
                suggested = {"action": "set_hand", "hand": rn.get("hand")}
            elif tn.get("is_grace") and not rn.get("needs_review"):
                suggested = {"action": "keep_grace"}
            elif not rn.get("needs_review"):
                suggested = {"action": "accept"}
            else:
                continue

            matched_decisions.append(
                {
                    "id": tn_id,
                    "ref_note_id": rn_id,
                    "suggested_decision": {"id": tn_id, **suggested},
                    "ref_user_edited": bool(r_patch),
                }
            )

        trust_level = "finalized" if ref_pending == 0 else "in_progress"
        references.append(
            {
                "source_job_id": ref_id,
                "source_revision": int(ref_state.get("revision") or ref_latest.get("revision") or 1),
                "source_staged": bool(ref_state.get("staged", False)),
                "source_pending_review_count": ref_pending,
                "trust_level": trust_level,
                "updated_at": ref_state.get("updated_at") or ref_latest.get("updated_at"),
                "warning": "同源定稿仅供参考，历史人工修改质量可能参差，请结合证据与替代方案确认。",
                "matched_count": len(matched_decisions),
                "matched_decisions": matched_decisions,
            }
        )

    references.sort(
        key=lambda r: (
            1 if r["trust_level"] == "finalized" else 0,
            1 if r["source_staged"] else 0,
            r["matched_count"],
            float(r.get("updated_at") or 0.0),
        ),
        reverse=True,
    )
    return {
        "job_id": target_job_id,
        "source_audio_hash": target_hash,
        "references": references,
    }


def extract_agent_reviews_context(
    state: dict[str, Any],
    context_measures: int = 1,
    include_resolved: bool = False,
) -> dict[str, Any]:
    """Build compact structured review context around ambiguous notes for Agent decision-making."""
    latest = state.get("latest_result", {})
    job_id = str(state.get("job_id") or latest.get("job_id") or "")
    notes_meta = latest.get("notes_metadata", [])
    raw_by_id = {str(n["id"]): n for n in state.get("raw_notes", [])}
    patches_by_id = state.get("patches_by_id", {}) or {}
    verify_cache = state.get("audio_verification_cache") or {}
    duration_sec = float(state.get("duration_sec") or latest.get("duration_sec") or 0.0)

    active_notes = [m for m in notes_meta if not m.get("deleted", False)]
    pending_notes = [m for m in active_notes if m.get("needs_review")]
    total_measures = max((int(pt.get("measure", 1)) for pt in latest.get("time_map", [])), default=1)
    if active_notes:
        total_measures = max(total_measures, max(int(m.get("measure", 1)) for m in active_notes))

    ctx_span = max(0, min(4, int(context_measures)))

    def _serialize_compact(m: dict[str, Any]) -> dict[str, Any]:
        nid = str(m["id"])
        raw = raw_by_id.get(nid, {})
        t_on = float(raw.get("t_on", m.get("onset_sec", 0.0)))
        t_off = float(raw.get("t_off", t_on + 0.25))
        return {
            "id": nid,
            "pitch": m.get("pitch"),
            "midi": int(m.get("midi", 60)),
            "hand": m.get("hand"),
            "measure": int(m.get("measure", 1)),
            "beat": float(m.get("beat", 1.0)),
            "onset_sec": round(float(m.get("onset_sec", t_on)), 4),
            "t_on": round(t_on, 4),
            "t_off": round(t_off, 4),
            "duration_sec": round(max(0.0, t_off - t_on), 4),
            "duration_ql": float(m.get("duration_ql", 0.5)),
            "velocity": int(raw.get("velocity", 72) or 72),
            "is_grace": bool(m.get("is_grace", False)),
            "confidence": round(_coalesce_float(m.get("confidence", raw.get("p_conf")), 0.85), 4),
            "needs_review": bool(m.get("needs_review", False)),
        }

    review_items: list[dict[str, Any]] = []
    target_pool = (
        sorted(pending_notes, key=lambda x: (int(x.get("measure", 1)), float(x.get("onset_sec", 0.0)), int(x.get("midi", 60))))
    )
    for m in target_pool:
        nid = str(m["id"])
        raw = raw_by_id.get(nid, {})
        m_num = int(m.get("measure", 1))
        entry = _serialize_compact(m)
        t_on = float(entry["t_on"])
        t_off = float(entry["t_off"])
        slice_start = round(max(0.0, t_on - 0.15), 3)
        max_end = duration_sec if duration_sec > 0.1 else (t_off + 0.5)
        slice_end = round(min(max_end, max(t_off + 0.1, t_on + 0.25)), 3)
        entry["review_reason"] = m.get("review_reason")
        entry["review_detail"] = m.get("review_detail")
        entry["audio_slice_url"] = (
            f"/api/v1/jobs/{job_id}/audio/slice?start_sec={slice_start}&end_sec={slice_end}"
        )
        cached_spec = verify_cache.get(nid)
        if cached_spec:
            expected_sig = f"{round(t_on, 4)}:{int(entry['midi'])}"
            if cached_spec.get("_sig") != expected_sig:
                cached_spec = None
        entry["suggestion"] = _build_review_suggestion(
            m=m,
            raw=raw,
            active_notes=active_notes,
            raw_by_id=raw_by_id,
            cached_spectral=cached_spec,
        )

        neighbors = [
            c
            for c in active_notes
            if str(c["id"]) != nid and abs(int(c.get("measure", 1)) - m_num) <= ctx_span
        ]
        neighbors.sort(key=lambda c: (abs(float(c.get("onset_sec", 0.0)) - t_on), float(c.get("onset_sec", 0.0)), int(c.get("midi", 60))))
        top_neighbors = sorted(
            neighbors[:64],
            key=lambda c: (float(c.get("onset_sec", 0.0)), int(c.get("midi", 60))),
        )
        entry["context_notes"] = [_serialize_compact(c) for c in top_neighbors]
        review_items.append(entry)

    resolved_items: list[dict[str, Any]] = []
    if include_resolved:
        for m in active_notes:
            nid = str(m["id"])
            if not m.get("needs_review") and nid in patches_by_id:
                item = _serialize_compact(m)
                item["patch"] = patches_by_id[nid]
                resolved_items.append(item)

    payload: dict[str, Any] = {
        "job_id": job_id,
        "revision": int(state.get("revision") or latest.get("revision") or 1),
        "updated_at": state.get("updated_at") or latest.get("updated_at"),
        "source_audio_hash": state.get("source_audio_hash") or latest.get("source_audio_hash"),
        "title": latest.get("title") or state.get("title"),
        "audio_filename": latest.get("audio_filename") or state.get("audio_filename"),
        "detected_key": latest.get("detected_key"),
        "detected_time_signature": latest.get("detected_time_signature"),
        "average_bpm": latest.get("average_bpm"),
        "base_bpm": latest.get("base_bpm") or state.get("base_bpm") or latest.get("average_bpm"),
        "total_measures": total_measures,
        "total_notes": len(active_notes),
        "pending_count": len(review_items),
        "pending_notes": review_items,
    }
    if include_resolved:
        payload["resolved_notes"] = resolved_items
    return payload
