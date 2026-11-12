"""End-to-end topological pipeline orchestration and disk-backed requantization."""

from __future__ import annotations

import copy
import time
from pathlib import Path
from typing import Any, Callable, Optional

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
            if patch.get("accept_review") is True:
                n["needs_review"] = False
                n["user_edited"] = True
        patched.append(n)
    return patched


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

    now_ts = round(time.time(), 3)
    result = {
        "job_id": job_id,
        "title": title,
        "audio_filename": src_path.name,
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
) -> tuple[dict[str, Any], dict[str, Any]]:
    """Fast disk-backed requantization without re-running acoustic neural networks."""
    next_state = copy.deepcopy(state)
    job_id = str(next_state["job_id"])

    active_ts = override_time_signature or next_state.get("active_time_signature") or next_state["detected_time_signature"]
    ts_is_heuristic = (
        False if override_time_signature else bool(next_state.get("time_signature_is_heuristic", True))
    )

    active_key = override_key if override_key is not None else next_state.get("active_key")
    key_is_heuristic = False if override_key is not None else bool(next_state.get("key_is_heuristic", True))

    active_simplicity = simplicity_mode or next_state.get("simplicity_mode", "standard")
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

    time_map, detected_bpm = build_time_map(
        beats=next_state["beats"],
        time_signature=active_ts,
        downbeats=next_state.get("downbeats"),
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

    cleaned_notes = clean_and_detect_grace(
        raw_notes=next_state["raw_notes"],
        sec_to_ql_fn=sec_to_ql,
        local_beat_period_fn=local_beat_period,
        quantize_grid=quantize_grid,
        enable_pedal_clean=enable_pedal_clean,
        preserved_ids=set(patches_by_id.keys()),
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
        "acc_confidence_estimate": acc_conf,
        "musicxml_content": musicxml,
        "time_map": time_map,
        "pedal_intervals": enriched_pedals,
        "notes_metadata": notes_metadata,
        "audio_url": f"/api/v1/jobs/{job_id}/audio",
        "simplicity_mode": active_simplicity,
        "duration_sec": next_state.get("duration_sec"),
        "patches_by_id": patches_by_id,
        "revision": next_revision,
        "updated_at": now_ts,
    }

    next_state["active_time_signature"] = active_ts
    next_state["time_signature_is_heuristic"] = ts_is_heuristic
    next_state["active_key"] = resolved_key
    next_state["key_is_heuristic"] = key_is_heuristic
    next_state["base_bpm"] = base_bpm
    next_state["override_bpm"] = stored_override_bpm
    next_state["simplicity_mode"] = active_simplicity
    next_state["patches_by_id"] = patches_by_id
    next_state["revision"] = next_revision
    next_state["updated_at"] = now_ts
    next_state["latest_result"] = result

    return next_state, result


def resolve_agent_review_patches(
    state: dict[str, Any],
    note_patches: Optional[list[dict[str, Any]]] = None,
) -> tuple[dict[str, Any], dict[str, Any], bool, bool]:
    """Apply agent review decisions efficiently.

    Returns ``(next_state, result, changed, rerendered)``:
    - No-op requests skip both music21 rendering and revision increments.
    - Metadata-only accept/review-flag updates mutate cached metadata in O(1) without music21.
    - Structural changes (delete, hand reassignment, transpose, keep_grace) invoke full requantize.
    """
    incoming = [dict(p) for p in (note_patches or []) if p.get("id")]
    latest = state.get("latest_result")
    prev_patches: dict[str, dict[str, Any]] = dict(state.get("patches_by_id") or {})

    if not incoming:
        if isinstance(latest, dict):
            return state, latest, False, False
        next_state, result = requantize_from_state(state=state, note_patches=[])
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

            if p.get("accept_review") is True and bool(cur_meta.get("needs_review", False)):
                review_state_changed = True
            elif p.get("accept_review") is False and not bool(cur_meta.get("needs_review", False)):
                review_state_changed = True

        if not needs_rerender:
            if not patches_changed and not review_state_changed:
                return state, latest, False, False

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

            next_result["patches_by_id"] = merged_patches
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
        m_num = int(m.get("measure", 1))
        entry = _serialize_compact(m)
        t_on = float(entry["t_on"])
        t_off = float(entry["t_off"])
        slice_start = round(max(0.0, t_on - 0.35), 3)
        max_end = duration_sec if duration_sec > 0.1 else (t_off + 1.0)
        slice_end = round(min(max_end, max(t_off + 0.35, t_on + 0.65)), 3)
        entry["review_reason"] = m.get("review_reason")
        entry["review_detail"] = m.get("review_detail")
        entry["audio_slice_url"] = (
            f"/api/v1/jobs/{job_id}/audio/slice?start_sec={slice_start}&end_sec={slice_end}"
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
