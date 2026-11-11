"""Step 3: Relative grace-note detection and same-voice overlap trimming."""

from __future__ import annotations

from typing import Any, Callable

GRID_STEP_QL = {
    "1/8": 0.5,
    "1/16": 0.25,
    "1/32": 0.125,
}


def quantize_deviation_ql(ql: float, grid_ql: float) -> float:
    """Return distance |delta q| from ql to the nearest quantization grid point."""
    if grid_ql <= 0:
        return 0.0
    snapped = round(ql / grid_ql) * grid_ql
    return abs(ql - snapped)


def clean_and_detect_grace(
    raw_notes: list[dict[str, Any]],
    sec_to_ql_fn: Callable[[float], float],
    local_beat_period_fn: Callable[[float], float],
    quantize_grid: str = "1/16",
    enable_pedal_clean: bool = True,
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
