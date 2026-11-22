"""Step 4: Soft-span Viterbi dynamic programming for piano hand separation."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Optional


def span_cost(pitches: list[int]) -> float:
    """Soft hand-span penalty supporting 9th/10th accompaniments up to 16 semitones."""
    if len(pitches) <= 1:
        return 0.0
    s = max(pitches) - min(pitches)
    if s <= 12:
        return 0.0
    if s <= 16:
        return 1.5 * float(s - 12) ** 2
    if s <= 21:
        return 24.0 + 15.0 * float(s - 16) ** 2
    # Soft cap at 10^4 instead of +inf to avoid breaking the DP lattice.
    return 10000.0


def pitch_center_cost(left_pitches: list[int], right_pitches: list[int]) -> float:
    """Soft register preference around middle C (MIDI 60)."""
    cost = 0.0
    for p in left_pitches:
        if p > 60:
            cost += (p - 60) * 1.2 + max(0, p - 67) * 1.5
        elif p == 60:
            cost += 0.25
    for p in right_pitches:
        if p < 60:
            cost += (60 - p) * 1.2 + max(0, 53 - p) * 1.5
        elif p == 60:
            cost += 0.25
    return cost


def _mean_or_none(vals: list[int]) -> Optional[float]:
    if not vals:
        return None
    return sum(vals) / len(vals)


def voice_leading_cost(
    prev_left: list[int],
    curr_left: list[int],
    prev_right: list[int],
    curr_right: list[int],
    dt_sec: float,
) -> float:
    """Smooth voice-leading continuity penalty decayed across longer rests."""
    decay = math.exp(-max(0.0, dt_sec) / 0.8)
    cost = 0.0

    pl = _mean_or_none(prev_left)
    cl = _mean_or_none(curr_left)
    pr = _mean_or_none(prev_right)
    cr = _mean_or_none(curr_right)

    right_anchored_chord = len(prev_right) >= 2 and prev_right == curr_right
    left_anchored_chord = len(prev_left) >= 2 and prev_left == curr_left

    if pl is not None and cl is not None:
        jump = abs(cl - pl)
        if right_anchored_chord and len(curr_left) == 1:
            jump = min(jump, 14.0)
        if jump > 7.0:
            cost += (jump - 7.0) * 0.45 * decay

    if pr is not None and cr is not None:
        jump = abs(cr - pr)
        if left_anchored_chord and len(curr_right) == 1:
            jump = min(jump, 14.0)
        if jump > 7.0:
            cost += (jump - 7.0) * 0.45 * decay

    # Penalize swapping a continuing multi-note chord ostinato from one hand to the other
    if len(prev_right) >= 2 and prev_right == curr_left and prev_left != curr_right:
        cost += 14.0 * decay
    if len(prev_left) >= 2 and prev_left == curr_right and prev_right != curr_left:
        cost += 14.0 * decay

    return cost


@dataclass
class HandSplitConfig:
    cluster_gap_sec: float = 0.030
    w_vl: float = 1.0
    w_bias: float = 1.0
    crossing_penalty: float = 3.6
    enable_hand_crossing: bool = True
    margin_review_threshold: float = 0.15
    confidence_review_threshold: float = 0.75


def _cluster_notes(notes: list[dict[str, Any]], gap_sec: float) -> list[list[dict[str, Any]]]:
    """Group non-grace notes whose consecutive onsets are within gap_sec."""
    if not notes:
        return []
    ordered = sorted(notes, key=lambda n: (float(n["t_on"]), int(n["midi"])))
    clusters: list[list[dict[str, Any]]] = [[ordered[0]]]
    for note in ordered[1:]:
        if float(note["t_on"]) - float(clusters[-1][-1]["t_on"]) < gap_sec:
            clusters[-1].append(note)
        else:
            clusters.append([note])
    for cluster in clusters:
        cluster.sort(key=lambda n: (int(n["midi"]), float(n["t_on"])))
    return clusters


def split_hands(
    notes: list[dict[str, Any]],
    config: Optional[HandSplitConfig] = None,
) -> list[dict[str, Any]]:
    """Assign left/right hands via Viterbi DP and mark low-margin/low-confidence notes.

    Grace notes follow their target main note's hand assignment.
    """
    cfg = config or HandSplitConfig()
    if not notes:
        return []

    non_grace = [dict(n) for n in notes if not n.get("is_grace", False)]
    grace_notes = [dict(n) for n in notes if n.get("is_grace", False)]

    clusters = _cluster_notes(non_grace, cfg.cluster_gap_sec)
    if not clusters:
        for g in grace_notes:
            g["hand"] = "right" if int(g["midi"]) >= 60 else "left"
            if g.get("p_conf") is None:
                g["p_conf"] = 0.72
            g["needs_review"] = True
            g.setdefault("review_reason", "grace_candidate")
            if not g.get("review_detail"):
                g["review_detail"] = "短时值倚音候选，请试听确认保留或删除"
        return grace_notes

    num_clusters = len(clusters)
    # Candidate splits for each cluster:
    # - Standard uncrossed splits s in [0, len(cluster)]: notes[:s] -> left, notes[s:] -> right
    # - Crossed splits (when 2 <= len(cluster) <= 4): single-note hand crossing over accompaniment
    emit_costs: list[list[float]] = []
    splits_meta: list[list[tuple[list[int], list[int]]]] = []
    state_masks: list[list[tuple[str, ...]]] = []

    for cluster in clusters:
        pitches = [int(n["midi"]) for n in cluster]
        k_len = len(pitches)
        c_emits: list[float] = []
        c_parts: list[tuple[list[int], list[int]]] = []
        c_masks: list[tuple[str, ...]] = []
        for s in range(k_len + 1):
            left_p = pitches[:s]
            right_p = pitches[s:]
            e_cost = (
                span_cost(left_p)
                + span_cost(right_p)
                + cfg.w_bias * pitch_center_cost(left_p, right_p)
            )
            c_emits.append(e_cost)
            c_parts.append((left_p, right_p))
            c_masks.append(tuple("left" if i < s else "right" for i in range(k_len)))

        if cfg.enable_hand_crossing and 2 <= k_len <= 4:
            seen_masks = set(c_masks)
            candidate_masks: list[tuple[str, ...]] = []
            for solo_idx in range(k_len):
                # Left hand crosses above to play solo_idx while right hand plays the rest
                m_lh_solo = tuple("left" if i == solo_idx else "right" for i in range(k_len))
                # Right hand crosses below to play solo_idx while left hand plays the rest
                m_rh_solo = tuple("right" if i == solo_idx else "left" for i in range(k_len))
                for m_cand in (m_lh_solo, m_rh_solo):
                    if m_cand not in seen_masks:
                        seen_masks.add(m_cand)
                        candidate_masks.append(m_cand)

            for m_cand in candidate_masks:
                left_p = [pitches[i] for i in range(k_len) if m_cand[i] == "left"]
                right_p = [pitches[i] for i in range(k_len) if m_cand[i] == "right"]
                overlap_semi = max(0, max(left_p) - min(right_p)) if (left_p and right_p) else 0
                e_cost = (
                    span_cost(left_p)
                    + span_cost(right_p)
                    + cfg.crossing_penalty
                    + 0.15 * float(overlap_semi)
                )
                c_emits.append(e_cost)
                c_parts.append((left_p, right_p))
                c_masks.append(m_cand)

        emit_costs.append(c_emits)
        splits_meta.append(c_parts)
        state_masks.append(c_masks)

    # Forward Viterbi
    dp: list[list[float]] = [list(emit_costs[0])]
    backptr: list[list[int]] = [[0] * len(emit_costs[0])]

    for t in range(1, num_clusters):
        dt = float(clusters[t][0]["t_on"]) - float(clusters[t - 1][0]["t_on"])
        curr_len = len(emit_costs[t])
        prev_len = len(emit_costs[t - 1])
        curr_dp = [0.0] * curr_len
        curr_bp = [0] * curr_len

        for s in range(curr_len):
            l_curr, r_curr = splits_meta[t][s]
            best_cost = float("inf")
            best_prev = 0
            for ps in range(prev_len):
                l_prev, r_prev = splits_meta[t - 1][ps]
                trans = cfg.w_vl * voice_leading_cost(l_prev, l_curr, r_prev, r_curr, dt)
                cand = dp[t - 1][ps] + trans + emit_costs[t][s]
                if cand < best_cost:
                    best_cost = cand
                    best_prev = ps
            curr_dp[s] = best_cost
            curr_bp[s] = best_prev

        dp.append(curr_dp)
        backptr.append(curr_bp)

    # Backtrack global optimal path
    best_states = [0] * num_clusters
    last_dp = dp[-1]
    best_states[-1] = min(range(len(last_dp)), key=lambda idx: last_dp[idx])
    for t in range(num_clusters - 1, 0, -1):
        best_states[t - 1] = backptr[t][best_states[t]]

    # Assign hands and evaluate local path margin for each note
    assigned_by_id: dict[str, dict[str, Any]] = {}
    for t, cluster in enumerate(clusters):
        opt_s = best_states[t]
        num_states = len(emit_costs[t])

        def _local_state_cost(state_idx: int) -> float:
            l_curr, r_curr = splits_meta[t][state_idx]
            c = emit_costs[t][state_idx]
            if t > 0:
                ps = best_states[t - 1]
                l_prev, r_prev = splits_meta[t - 1][ps]
                dt_prev = float(clusters[t][0]["t_on"]) - float(clusters[t - 1][0]["t_on"])
                c += cfg.w_vl * voice_leading_cost(l_prev, l_curr, r_prev, r_curr, dt_prev)
            if t + 1 < num_clusters:
                ns = best_states[t + 1]
                l_next, r_next = splits_meta[t + 1][ns]
                dt_next = float(clusters[t + 1][0]["t_on"]) - float(clusters[t][0]["t_on"])
                c += cfg.w_vl * voice_leading_cost(l_curr, l_next, r_curr, r_next, dt_next)
            return c

        local_costs = [_local_state_cost(s) for s in range(num_states)]

        prev_l_mean: Optional[float] = None
        prev_r_mean: Optional[float] = None
        next_l_mean: Optional[float] = None
        next_r_mean: Optional[float] = None
        if t > 0:
            pl, pr = splits_meta[t - 1][best_states[t - 1]]
            prev_l_mean = _mean_or_none(pl)
            prev_r_mean = _mean_or_none(pr)
        if t + 1 < num_clusters:
            nl, nr = splits_meta[t + 1][best_states[t + 1]]
            next_l_mean = _mean_or_none(nl)
            next_r_mean = _mean_or_none(nr)

        for idx, note in enumerate(cluster):
            hand = state_masks[t][opt_s][idx]
            is_crossed = opt_s > len(cluster)
            note["hand"] = hand
            if is_crossed:
                note["hand_crossed"] = True

            # Local best cost when forced into left vs right across all candidate states
            best_left = min(
                local_costs[s] for s in range(num_states) if state_masks[t][s][idx] == "left"
            )
            best_right = min(
                local_costs[s] for s in range(num_states) if state_masks[t][s][idx] == "right"
            )

            denom = max(best_left, best_right, 1.0)
            rel_margin = abs(best_left - best_right) / denom
            hand_margin_prob = min(1.0, max(0.05, 0.5 + 0.5 * rel_margin))

            # Fallback confidence synthesis if step1 did not provide direct posterior
            if note.get("p_conf") is None:
                delta_q = abs(float(note.get("quant_dev_ql", 0.0)))
                p_conf = math.exp(-2.0 * delta_q) * hand_margin_prob
                note["p_conf"] = round(float(p_conf), 4)
            else:
                p_conf = float(note["p_conf"])

            is_hand_ambiguous = rel_margin < cfg.margin_review_threshold
            is_low_conf = p_conf < cfg.confidence_review_threshold

            existing_reason = note.get("review_reason")
            if existing_reason == "grace_candidate":
                note["needs_review"] = True
            elif is_hand_ambiguous:
                alt_hand = "right" if hand == "left" else "left"
                note["needs_review"] = True
                note["review_reason"] = "hand_ambiguous"
                note["review_detail"] = (
                    f"左右手路径代价差 {rel_margin * 100:.1f}% (< 15%)，建议确认归属"
                )
                note["review_evidence"] = {
                    "assigned_hand": hand,
                    "alternative_hand": alt_hand,
                    "best_left_cost": round(float(best_left), 3),
                    "best_right_cost": round(float(best_right), 3),
                    "relative_cost_margin": round(float(rel_margin), 4),
                    "margin_threshold": float(cfg.margin_review_threshold),
                    "left_context_mean_midi": round(prev_l_mean, 2) if prev_l_mean is not None else (round(next_l_mean, 2) if next_l_mean is not None else None),
                    "right_context_mean_midi": round(prev_r_mean, 2) if prev_r_mean is not None else (round(next_r_mean, 2) if next_r_mean is not None else None),
                    "distance_to_middle_c": int(note["midi"]) - 60,
                    "audio_sufficient": False,
                }
            elif is_low_conf:
                note["needs_review"] = True
                note["review_reason"] = "low_confidence"
                note["review_detail"] = f"模型置信度 {p_conf:.2f} 偏低，建议听音核对"
                note["review_evidence"] = {
                    "p_conf": round(float(p_conf), 4),
                    "confidence_threshold": float(cfg.confidence_review_threshold),
                    "quant_dev_ql": round(float(note.get("quant_dev_ql", 0.0)), 4),
                    "velocity": int(note.get("velocity", 72) or 72),
                    "duration_ms": round(max(0.0, float(note["t_off"]) - float(note["t_on"])) * 1000.0, 1),
                    "audio_sufficient": True,
                }
            else:
                note["needs_review"] = bool(note.get("needs_review", False))

            assigned_by_id[str(note["id"])] = note

    # Propagate main-note hands and confidence to attached grace notes
    for g in grace_notes:
        main_id = g.get("grace_main_id")
        if main_id and str(main_id) in assigned_by_id:
            parent_note = assigned_by_id[str(main_id)]
            g["hand"] = parent_note["hand"]
            if g.get("p_conf") is None:
                parent_conf = parent_note.get("p_conf")
                g["p_conf"] = round(
                    max(0.55, (float(parent_conf) if parent_conf is not None else 0.85) - 0.12),
                    4,
                )
        else:
            g["hand"] = "right" if int(g["midi"]) >= 60 else "left"
            if g.get("p_conf") is None:
                g["p_conf"] = 0.72
        g["needs_review"] = True
        g.setdefault("review_reason", "grace_candidate")
        if not g.get("review_detail"):
            g["review_detail"] = "短时值倚音候选，请试听确认保留或删除"

    merged = list(assigned_by_id.values()) + grace_notes
    merged.sort(key=lambda n: (float(n["t_on"]), int(n["midi"])))
    return merged
