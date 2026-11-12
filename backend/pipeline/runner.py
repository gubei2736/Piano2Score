"""End-to-end topological pipeline orchestration and disk-backed requantization."""

from __future__ import annotations

import copy
from pathlib import Path
from typing import Any, Callable, Optional

from backend.pipeline.step0_audio_decode import decode_audio_to_wav
from backend.pipeline.step1_transcribe import transcribe_audio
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

    result = {
        "job_id": job_id,
        "title": title,
        "audio_filename": src_path.name,
        "detected_key": detected_key,
        "key_is_heuristic": True,
        "detected_time_signature": detected_ts,
        "time_signature_is_heuristic": ts_heuristic,
        "average_bpm": average_bpm,
        "acc_confidence_estimate": acc_conf,
        "musicxml_content": musicxml,
        "time_map": time_map,
        "pedal_intervals": enriched_pedals,
        "notes_metadata": notes_metadata,
        "audio_url": f"/api/v1/jobs/{job_id}/audio",
        "simplicity_mode": simplicity_mode,
        "duration_sec": round(duration_sec, 4),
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
        "active_key": detected_key,
        "active_time_signature": detected_ts,
        "patches_by_id": {},
        "latest_result": result,
    }
    return state


def requantize_from_state(
    state: dict[str, Any],
    override_key: Optional[str] = None,
    override_time_signature: Optional[str] = None,
    simplicity_mode: Optional[str] = None,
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

    time_map, average_bpm = build_time_map(
        beats=next_state["beats"],
        time_signature=active_ts,
        downbeats=next_state.get("downbeats"),
    )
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

    title = next_state.get("title", "Piano2Score")
    musicxml, resolved_key, notes_metadata, enriched_pedals = build_musicxml_and_metadata(
        notes=patched_notes,
        pedal_intervals=next_state["pedal_intervals"],
        sec_to_ql_fn=sec_to_ql,
        time_signature=active_ts,
        average_bpm=average_bpm,
        override_key=active_key,
        simplicity_mode=active_simplicity,
        quantize_grid=quantize_grid,
        title=title,
    )
    acc_conf = _compute_acc_confidence(patched_notes)

    result = {
        "job_id": job_id,
        "title": title,
        "audio_filename": next_state.get("audio_filename", f"{title}.wav"),
        "detected_key": resolved_key,
        "key_is_heuristic": key_is_heuristic,
        "detected_time_signature": active_ts,
        "time_signature_is_heuristic": ts_is_heuristic,
        "average_bpm": average_bpm,
        "acc_confidence_estimate": acc_conf,
        "musicxml_content": musicxml,
        "time_map": time_map,
        "pedal_intervals": enriched_pedals,
        "notes_metadata": notes_metadata,
        "audio_url": f"/api/v1/jobs/{job_id}/audio",
        "simplicity_mode": active_simplicity,
        "duration_sec": next_state.get("duration_sec"),
    }

    next_state["active_time_signature"] = active_ts
    next_state["time_signature_is_heuristic"] = ts_is_heuristic
    next_state["active_key"] = resolved_key
    next_state["key_is_heuristic"] = key_is_heuristic
    next_state["simplicity_mode"] = active_simplicity
    next_state["patches_by_id"] = patches_by_id
    next_state["latest_result"] = result

    return next_state, result


def export_job_midi_from_state(state: dict[str, Any]) -> bytes:
    """Build split-hand MIDI bytes reflecting latest user patches from persisted state."""
    latest = state.get("latest_result", {})
    notes_meta = latest.get("notes_metadata", [])
    raw_by_id = {str(n["id"]): n for n in state.get("raw_notes", [])}
    midi_notes: list[dict[str, Any]] = []
    for m in notes_meta:
        if m.get("deleted", False):
            continue
        raw = raw_by_id.get(str(m["id"]), {})
        t_on = float(m["onset_sec"])
        bpm = _coalesce_float(latest.get("average_bpm"), 100.0)
        sec_per_ql = 60.0 / max(20.0, bpm)
        duration_ql = _coalesce_float(m.get("duration_ql"), 0.5)
        raw_t_off = raw.get("t_off")
        t_off = _coalesce_float(raw_t_off, t_on + max(0.05, duration_ql * sec_per_ql))
        midi_notes.append(
            {
                "midi": int(m["midi"]),
                "t_on": t_on,
                "t_off": max(t_on + 0.04, t_off),
                "velocity": int(raw.get("velocity", 72)),
                "hand": m.get("hand", "right"),
            }
        )
    return export_split_midi_bytes(
        notes=midi_notes,
        pedal_intervals=state.get("pedal_intervals", []),
        average_bpm=float(latest.get("average_bpm", 100.0)),
    )
