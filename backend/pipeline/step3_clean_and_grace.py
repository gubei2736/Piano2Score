"""Step 3: Relative grace-note detection and same-voice overlap trimming."""

from __future__ import annotations

from typing import Any, Callable, Optional

GRID_STEP_QL = {
    "1/8": 0.5,
    "1/16": 0.25,
    "1/32": 0.125,
}
_HARMONIC_INTERVALS = {12, 19, 24}


def quantize_deviation_ql(ql: float, grid_ql: float) -> float:
    """Return distance |delta q| from ql to the nearest quantization grid point."""
    if grid_ql <= 0:
        return 0.0
    snapped = round(ql / grid_ql) * grid_ql
    return abs(ql - snapped)


def _prune_spectral_ghosts(
    notes: list[dict[str, Any]],
    preserved_ids: Optional[set[str]] = None,
) -> list[dict[str, Any]]:
    """Remove acoustic AMT spectral bleed (semitone bleed, overtone ghosts, near-unison echoes).

    Inspired by peak-picking NMS and harmonic-overtone suppression in piano AMT post-processing.
    Keeps intentional minor-2nd dyads and octave doublings when velocities/durations match.
    """
    keep_ids = preserved_ids or set()
    n_count = len(notes)
    if n_count == 0:
        return notes

    dropped: set[int] = set()

    # Pass 1: ultra-weak transient debris (<55ms and velocity <34)
    for idx, n in enumerate(notes):
        if str(n["id"]) in keep_ids:
            continue
        dur = n["t_off"] - n["t_on"]
        if dur < 0.055 and int(n["velocity"]) < 34:
            dropped.add(idx)

    # Pass 2: simultaneous semitone bleed, near-unison retrigger, and harmonic overtones
    for i in range(n_count):
        if i in dropped:
            continue
        a = notes[i]
        a_dur = a["t_off"] - a["t_on"]
        a_vel = int(a["velocity"])
        for j in range(i + 1, n_count):
            b = notes[j]
            dt = b["t_on"] - a["t_on"]
            if dt > 0.055:
                break
            if j in dropped:
                continue

            b_dur = b["t_off"] - b["t_on"]
            b_vel = int(b["velocity"])
            d_midi = b["midi"] - a["midi"]
            abs_d = abs(d_midi)

            # Near-unison mechanical double trigger (<55ms apart on same MIDI key)
            if abs_d == 0:
                if (a_vel, a_dur) >= (b_vel, b_dur):
                    weaker_idx, weaker, stronger = j, b, a
                    w_dur, w_vel, s_vel = b_dur, b_vel, a_vel
                else:
                    weaker_idx, weaker, stronger = i, a, b
                    w_dur, w_vel, s_vel = a_dur, a_vel, b_vel
                if str(weaker["id"]) not in keep_ids and (w_vel <= s_vel * 0.85 or w_dur < 0.08):
                    dropped.add(weaker_idx)
                    if weaker_idx == i:
                        break
                continue

            # Harmonic overtone partials (+12, +19, +24 semitones) on strong fundamental
            if abs_d in _HARMONIC_INTERVALS and dt <= 0.035:
                if d_midi > 0:
                    upper_idx, upper, u_dur, u_vel, f_vel = j, b, b_dur, b_vel, a_vel
                else:
                    upper_idx, upper, u_dur, u_vel, f_vel = i, a, a_dur, a_vel, b_vel
                if (
                    str(upper["id"]) not in keep_ids
                    and u_dur <= 0.14
                    and u_vel <= f_vel * 0.50
                    and u_vel < 52
                ):
                    dropped.add(upper_idx)
                    if upper_idx == i:
                        break
                continue

            # Simultaneous semitone spectral bleed (|delta midi| == 1 within 45ms)
            if abs_d == 1 and dt <= 0.045:
                if (a_vel, a_dur) >= (b_vel, b_dur):
                    weaker_idx, weaker = j, b
                    w_vel, w_dur, s_vel, s_dur = b_vel, b_dur, a_vel, a_dur
                else:
                    weaker_idx, weaker = i, a
                    w_vel, w_dur, s_vel, s_dur = a_vel, a_dur, b_vel, b_dur

                if str(weaker["id"]) not in keep_ids and (
                    (w_vel <= s_vel * 0.72 and w_dur <= s_dur * 0.75)
                    or (w_vel <= s_vel - 18 and w_dur <= 0.22)
                    or (w_vel < 48 and w_dur < 0.14)
                ):
                    dropped.add(weaker_idx)
                    if weaker_idx == i:
                        break

    if not dropped:
        return notes
    return [n for idx, n in enumerate(notes) if idx not in dropped]


def clean_and_detect_grace(
    raw_notes: list[dict[str, Any]],
    sec_to_ql_fn: Callable[[float], float],
    local_beat_period_fn: Callable[[float], float],
    quantize_grid: str = "1/16",
    enable_pedal_clean: bool = True,
    preserved_ids: Optional[set[str]] = None,
) -> list[dict[str, Any]]:
    """Detect relative grace notes using local T_beat and trim residual overlaps.

    Must execute after step2 because it depends on local beat duration T_beat
    and grid deviation |delta q|.
    """
    if not raw_notes:
        return []

    grid_ql = GRID_STEP_QL.get(quantize_grid, 0.25)
    notes: list[dict[str, Any]] = []
    for idx, src in enumerate(raw_notes):
        item = dict(src)
        item.setdefault("id", f"note_{idx + 1}")
        t_on = float(item["t_on"])
        t_off = float(item["t_off"])
        if t_off <= t_on:
            t_off = t_on + 0.03
        item["t_on"] = t_on
        item["t_off"] = t_off
        item["t_sym_off"] = t_off
        item["midi"] = int(item["midi"])
        raw_vel = item.get("velocity")
        item["velocity"] = 64 if raw_vel is None else int(raw_vel)
        item["onset_ql"] = float(sec_to_ql_fn(t_on))
        item["quant_dev_ql"] = float(quantize_deviation_ql(item["onset_ql"], grid_ql))
        item["t_beat"] = max(0.15, float(local_beat_period_fn(t_on)))
        item["is_grace"] = False
        item["grace_main_id"] = None
        item.setdefault("needs_review", False)
        item.setdefault("review_reason", None)
        item.setdefault("review_detail", None)
        notes.append(item)

    notes.sort(key=lambda n: (n["t_on"], n["midi"]))

    if enable_pedal_clean:
        notes = _prune_spectral_ghosts(notes, preserved_ids=preserved_ids)

    # 1. Relative grace-note detection (pitch leap unrestricted)
    n_count = len(notes)
    for i in range(n_count):
        cand = notes[i]
        dur = cand["t_off"] - cand["t_on"]
        t_beat = cand["t_beat"]

        # Condition 1: ultra-short physical duration
        if dur > min(0.10, 0.18 * t_beat):
            continue

        max_gap = 0.20 * t_beat
        best_main = None
        best_gap = float("inf")

        for j in range(i + 1, n_count):
            succ = notes[j]
            dt = succ["t_on"] - cand["t_on"]
            if dt > max_gap:
                break
            # Condition 2: tightly precedes a louder principal note
            if dt < 0.015:
                continue
            if cand["velocity"] >= succ["velocity"]:
                continue
            # Condition 3: principal note aligns closer to the quantized grid
            if succ["quant_dev_ql"] < cand["quant_dev_ql"]:
                if dt < best_gap:
                    best_gap = dt
                    best_main = succ

        if best_main is not None:
            cand["is_grace"] = True
            cand["grace_main_id"] = best_main["id"]
            cand["needs_review"] = True
            cand["review_reason"] = "grace_candidate"
            cand["review_detail"] = (
                f"短时值倚音 ({dur * 1000:.0f}ms)，先于主音 {best_gap * 1000:.0f}ms"
            )
            cand["review_evidence"] = {
                "duration_ms": round(dur * 1000.0, 1),
                "gap_to_main_ms": round(best_gap * 1000.0, 1),
                "grace_velocity": int(cand["velocity"]),
                "main_velocity": int(best_main["velocity"]),
                "velocity_ratio": round(
                    float(cand["velocity"]) / max(1.0, float(best_main["velocity"])), 3
                ),
                "grace_quant_dev_ql": round(float(cand["quant_dev_ql"]), 4),
                "main_quant_dev_ql": round(float(best_main["quant_dev_ql"]), 4),
                "pitch_interval_semitones": int(best_main["midi"]) - int(cand["midi"]),
                "main_note_id": str(best_main["id"]),
                "audio_sufficient": True,
            }

    # 2. Same-voice residual overlap trimming for non-grace notes
    if enable_pedal_clean:
        non_grace_indices = [idx for idx, n in enumerate(notes) if not n["is_grace"]]
        for pos, i in enumerate(non_grace_indices):
            curr = notes[i]
            trimmed_off = curr["t_off"]
            for next_pos in range(pos + 1, len(non_grace_indices)):
                k = non_grace_indices[next_pos]
                nxt = notes[k]
                dt = nxt["t_on"] - curr["t_on"]
                if nxt["t_on"] >= trimmed_off:
                    break
                if dt < 0.05:
                    continue
                if abs(curr["midi"] - nxt["midi"]) <= 12 and nxt["t_on"] < trimmed_off:
                    trimmed_off = min(trimmed_off, nxt["t_on"])
                    break
            curr["t_sym_off"] = max(curr["t_on"] + 0.03, trimmed_off)

    return notes
