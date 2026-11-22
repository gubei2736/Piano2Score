"""Step 2: Dynamic beat/downbeat tracking, heuristic meter detection, and piecewise time map."""

from __future__ import annotations

import math
import os
from collections import Counter
from pathlib import Path
from typing import Any, Callable, Optional

import numpy as np
import scipy.io.wavfile as wavfile
from beat_this.inference import Audio2Beats

from backend.pipeline.step1_transcribe import resolve_torch_device

COMPOUND_METERS = {"6/8", "9/8", "12/8"}
BEATS_PER_BAR_MAP = {
    "2/4": 2,
    "3/4": 3,
    "4/4": 4,
    "6/8": 2,
    "9/8": 3,
    "12/8": 4,
}

_BEAT_TRACKER_CACHE: dict[tuple[str, str], Audio2Beats] = {}


def resolve_beat_this_checkpoint(checkpoint_path: Optional[str | Path] = None) -> Path:
    """Locate bundled Beat This! final0.ckpt."""
    candidates: list[Path] = []
    if checkpoint_path:
        candidates.append(Path(checkpoint_path))

    models_env = os.environ.get("P2S_MODELS_DIR")
    if models_env:
        candidates.append(Path(models_env) / "beat_this_final0.ckpt")

    repo_root = Path(__file__).resolve().parents[2]
    candidates.append(repo_root / "resources" / "models" / "beat_this_final0.ckpt")
    candidates.append(repo_root.parent / "models" / "beat_this_final0.ckpt")

    for cand in candidates:
        if cand.is_file():
            return cand

    raise FileNotFoundError(
        "Beat This checkpoint beat_this_final0.ckpt not found. Run scripts/fetch_models.py."
    )


def _load_beat_tracker(ckpt_path: Path, device: str) -> Audio2Beats:
    cache_key = (str(ckpt_path.resolve()), device)
    if cache_key in _BEAT_TRACKER_CACHE:
        return _BEAT_TRACKER_CACHE[cache_key]
    tracker = Audio2Beats(
        checkpoint_path=str(ckpt_path),
        device=device,
        float16=False,
        dbn=False,
    )
    _BEAT_TRACKER_CACHE[cache_key] = tracker
    return tracker


def delta_q_for_meter(time_signature: str) -> float:
    """Return notation tactus quarterLength step per beat (1.5 for compound, 1.0 for simple)."""
    return 1.5 if time_signature.strip() in COMPOUND_METERS else 1.0


def _dedup_timestamps(sorted_vals: list[float], min_gap: float = 0.025) -> list[float]:
    """Merge nearly simultaneous chord onsets so rhythmic subdivision counts chords once."""
    if not sorted_vals:
        return []
    out = [sorted_vals[0]]
    for v in sorted_vals[1:]:
        if v - out[-1] >= min_gap:
            out.append(v)
    return out


def _estimate_subdivision_ratio(
    beats: list[float],
    note_onsets: list[float],
    sigma: float = 0.024,
) -> float:
    """Compute R_{3/2}: interior triple-subdivision alignment energy ratio vs simple (duple/quadruple)."""
    if len(beats) < 2 or not note_onsets:
        return 1.0

    onsets = np.asarray(_dedup_timestamps(sorted(float(x) for x in note_onsets)), dtype=np.float64)
    if onsets.size == 0:
        return 1.0

    simple_score = 0.0
    triple_score = 0.0
    populated_beats = 0

    for k in range(len(beats) - 1):
        b0 = beats[k]
        b1 = beats[k + 1]
        t_beat = b1 - b0
        if t_beat < 0.22 or t_beat > 2.4:
            continue

        # Exclude beat-boundary onsets (within 16% of beat edges) to suppress downbeat/grace bleed.
        lo = int(np.searchsorted(onsets, b0 + 0.16 * t_beat, side="left"))
        hi = int(np.searchsorted(onsets, b1 - 0.16 * t_beat, side="right"))
        if hi <= lo:
            continue

        populated_beats += 1
        seg = onsets[lo:hi]
        sigma_k = min(sigma, 0.072 * t_beat)
        inv_2sig2 = 1.0 / (2.0 * max(1e-4, sigma_k) ** 2)

        simple_pts = np.asarray([b0 + 0.25 * t_beat, b0 + 0.50 * t_beat, b0 + 0.75 * t_beat])
        triple_pts = np.asarray([b0 + (1.0 / 3.0) * t_beat, b0 + (2.0 / 3.0) * t_beat])

        # For each interior onset, measure best match to simple {1/4, 1/2, 3/4} vs triple {1/3, 2/3}.
        s_dists2 = (seg[:, None] - simple_pts[None, :]) ** 2
        t_dists2 = (seg[:, None] - triple_pts[None, :]) ** 2
        simple_score += float(np.max(np.exp(-s_dists2 * inv_2sig2), axis=1).sum())
        triple_score += float(np.max(np.exp(-t_dists2 * inv_2sig2), axis=1).sum())

    if populated_beats == 0 or max(simple_score, triple_score) < max(1.0, 0.15 * populated_beats):
        return 1.0

    return float((triple_score + 1e-6) / (simple_score + 1e-6))


def _sample_frame_peaks_at_times(
    probs: Optional[np.ndarray],
    times: list[float],
    fps: float,
    tol_sec: float = 0.05,
) -> Optional[np.ndarray]:
    if probs is None or probs.size == 0 or not times:
        return None
    half_w = max(1, int(round(tol_sec * fps)))
    n_frames = len(probs)
    vals = np.zeros(len(times), dtype=np.float64)
    for i, t in enumerate(times):
        idx = int(round(float(t) * fps))
        lo = max(0, idx - half_w)
        hi = min(n_frames, idx + half_w + 1)
        if hi > lo:
            vals[i] = float(np.max(probs[lo:hi]))
    return vals


def _regularize_half_tempo_beats(
    beats: list[float],
    note_onsets: list[float],
    beat_probs: Optional[np.ndarray],
    fps: float = 50.0,
) -> tuple[list[float], bool]:
    """Recover missed mid-beats when Beat This! locks onto half-tempo on fast meters (e.g. fast 3/4)."""
    if len(beats) < 4 or beat_probs is None or beat_probs.size == 0 or not note_onsets:
        return beats, False

    onsets = np.asarray(sorted(float(x) for x in note_onsets), dtype=np.float64)
    dts = np.diff(np.asarray(beats, dtype=np.float64))
    median_dt = float(np.median(dts))

    # Case A: Uniform half-tempo lock (slow interval >= 0.76 s with real midpoint peaks & onsets)
    wide_indices: list[int] = []
    if median_dt >= 0.76:
        eligible = [i for i, dt in enumerate(dts) if 0.72 <= dt <= 1.50]
        if len(eligible) >= 3:
            confirmed = 0
            mid_bps: list[float] = []
            for i in eligible:
                b0, b1 = beats[i], beats[i + 1]
                dt = b1 - b0
                mid = 0.5 * (b0 + b1)
                c_idx = int(round(mid * fps))
                hw = max(2, int(round(0.12 * dt * fps)))
                lo_f, hi_f = max(0, c_idx - hw), min(len(beat_probs), c_idx + hw + 1)
                mbp = float(np.max(beat_probs[lo_f:hi_f])) if hi_f > lo_f else 0.0
                mid_bps.append(mbp)
                onset_win = max(0.055, 0.095 * dt)
                pos = int(np.searchsorted(onsets, mid))
                has_on = (pos < len(onsets) and abs(onsets[pos] - mid) <= onset_win) or (
                    pos > 0 and abs(onsets[pos - 1] - mid) <= onset_win
                )
                if mbp >= 0.10 and has_on:
                    confirmed += 1
            if confirmed / len(eligible) >= 0.55 and float(np.median(mid_bps)) >= 0.10:
                wide_indices = eligible

    # Case B: Partial half-tempo skips (short beat T mixed with ~2T gaps)
    if not wide_indices and len(dts) >= 6:
        t_short = float(np.percentile(dts, 20))
        if 0.25 <= t_short <= 0.62 * float(np.max(dts)):
            for i, dt in enumerate(dts):
                if 1.70 * t_short <= dt <= 2.35 * t_short:
                    mid = 0.5 * (beats[i] + beats[i + 1])
                    c_idx = int(round(mid * fps))
                    hw = max(2, int(round(0.12 * dt * fps)))
                    lo_f, hi_f = max(0, c_idx - hw), min(len(beat_probs), c_idx + hw + 1)
                    mbp = float(np.max(beat_probs[lo_f:hi_f])) if hi_f > lo_f else 0.0
                    pos = int(np.searchsorted(onsets, mid))
                    has_on = (pos < len(onsets) and abs(onsets[pos] - mid) <= 0.065) or (
                        pos > 0 and abs(onsets[pos - 1] - mid) <= 0.065
                    )
                    if mbp >= 0.35 or (mbp >= 0.10 and has_on):
                        wide_indices.append(i)

    if not wide_indices:
        return beats, False

    inserted: list[float] = list(beats)
    for i in wide_indices:
        b0, b1 = beats[i], beats[i + 1]
        dt = b1 - b0
        mid = 0.5 * (b0 + b1)
        snap_win = 0.07 * dt
        pos = int(np.searchsorted(onsets, mid))
        best_mid = mid
        best_dist = snap_win
        for cand_pos in (pos - 1, pos):
            if 0 <= cand_pos < len(onsets):
                d = abs(float(onsets[cand_pos]) - mid)
                if d < best_dist:
                    best_dist = d
                    best_mid = float(onsets[cand_pos])
        inserted.append(best_mid)

    inserted.sort()
    clean: list[float] = []
    for t in inserted:
        if not clean or t - clean[-1] >= 0.12:
            clean.append(round(float(t), 4))
    return clean, True


def _unit_scale(vec: np.ndarray) -> tuple[np.ndarray, bool]:
    if vec.size == 0:
        return vec, False
    lo = float(np.min(vec))
    hi = float(np.max(vec))
    span = hi - lo
    if span < 0.06:
        return np.zeros_like(vec), False
    return np.clip((vec - lo) / span, 0.0, 1.0), True


def _extract_symbolic_beat_cues(
    beats: list[float],
    raw_notes: Optional[list[dict[str, Any]]],
    pedal_intervals: Optional[list[dict[str, float]]],
) -> tuple[np.ndarray, np.ndarray, bool]:
    """Return (sym_salience [N], feature_matrix [N, D], has_symbolic_cues)."""
    n_b = len(beats)
    if n_b < 4 or not raw_notes:
        return np.zeros(n_b, dtype=np.float64), np.zeros((n_b, 1), dtype=np.float64), False

    t_ons = np.asarray([float(n["t_on"]) for n in raw_notes], dtype=np.float64)
    midis = np.asarray([float(n["midi"]) for n in raw_notes], dtype=np.float64)
    vels = np.asarray([float(n.get("velocity", 80.0)) for n in raw_notes], dtype=np.float64)
    order = np.argsort(t_ons)
    t_ons, midis, vels = t_ons[order], midis[order], vels[order]

    ped_starts = sorted(float(p["start_sec"]) for p in (pedal_intervals or []) if "start_sec" in p)
    dts = np.diff(np.asarray(beats, dtype=np.float64))
    med_dt = float(np.median(dts)) if dts.size > 0 else 0.6

    min_midi = np.full(n_b, np.nan, dtype=np.float64)
    vel_sum = np.zeros(n_b, dtype=np.float64)
    note_cnt = np.zeros(n_b, dtype=np.float64)
    ped_reset = np.zeros(n_b, dtype=np.float64)

    for k, bk in enumerate(beats):
        local_dt = (
            min(beats[k + 1] - bk, bk - beats[k - 1])
            if 0 < k < n_b - 1
            else med_dt
        )
        win = min(0.095, 0.28 * max(0.20, local_dt))
        lo = int(np.searchsorted(t_ons, bk - win, side="left"))
        hi = int(np.searchsorted(t_ons, bk + win, side="right"))
        if hi > lo:
            min_midi[k] = float(np.min(midis[lo:hi]))
            vel_sum[k] = float(np.sum(vels[lo:hi]))
            note_cnt[k] = float(hi - lo)
        for ps in ped_starts:
            if bk - 0.12 <= ps <= bk + 0.14:
                ped_reset[k] = 1.0
                break

    valid_m = min_midi[~np.isnan(min_midi)]
    if valid_m.size < 4:
        return np.zeros(n_b, dtype=np.float64), np.zeros((n_b, 1), dtype=np.float64), False

    # Measure bass prominence relative to upper/chord baseline (70th percentile of beat min-midi)
    ref_midi = float(np.percentile(valid_m, 70))
    fill_midi = np.where(np.isnan(min_midi), ref_midi, min_midi)
    bass_drop = np.clip((ref_midi - fill_midi) / 10.0, 0.0, 1.0)
    low_register = np.clip((60.0 - fill_midi) / 14.0, 0.0, 1.0) * (bass_drop > 0.15)
    bass_cue = 0.65 * bass_drop + 0.35 * low_register

    vel_cue, has_vel = _unit_scale(vel_sum)
    cnt_cue, _ = _unit_scale(note_cnt)

    if np.ptp(ped_reset) > 0.5:
        sym_sal = 0.55 * bass_cue + 0.30 * vel_cue + 0.15 * ped_reset
    elif np.ptp(bass_cue) > 0.12:
        sym_sal = 0.68 * bass_cue + 0.32 * vel_cue
    elif has_vel:
        sym_sal = vel_cue
    else:
        return np.zeros(n_b, dtype=np.float64), np.zeros((n_b, 1), dtype=np.float64), False

    sym_sal, active = _unit_scale(sym_sal)
    feat = np.column_stack([bass_cue, low_register, vel_cue, cnt_cue, ped_reset])
    return sym_sal, feat, active


def _feature_lag_acf(feat: np.ndarray, lag: int) -> float:
    """Normalized multivariate autocorrelation across beat vectors at beat lag P."""
    n = feat.shape[0]
    if n <= lag + 2:
        return 0.0
    fz = feat - np.mean(feat, axis=0, keepdims=True)
    denom = float(np.sum(fz[:-lag] * fz[:-lag]) * np.sum(fz[lag:] * fz[lag:]))
    if denom <= 1e-9:
        return 0.0
    num = float(np.sum(fz[:-lag] * fz[lag:]))
    return float(max(-1.0, min(1.0, num / math.sqrt(denom))))


def _purity_phase_contrast(seq: np.ndarray, period: int) -> tuple[float, int]:
    """Return (purity_contrast, best_phase) balancing bar downbeat elevation vs rival beat peaks."""
    n = len(seq)
    if n < period + 2:
        return 0.0, 0

    means = np.array(
        [float(np.mean(seq[j::period])) if len(seq[j::period]) > 0 else 0.0 for j in range(period)],
        dtype=np.float64,
    )
    best_r = int(np.argmax(means))
    others = [means[j] for j in range(period) if j != best_r]
    mean_other = float(np.mean(others))
    max_other = float(np.max(others))
    global_contrast = 0.60 * (means[best_r] - mean_other) + 0.40 * (means[best_r] - max_other)

    # Windowed contrast handles single missed/added beats without phase drift penalty
    win = min(n, max(2 * period, 6))
    if n > win:
        win_scores: list[float] = []
        for start in range(0, n - win + 1):
            sub = seq[start : start + win]
            w_means = [float(np.mean(sub[j::period])) for j in range(period)]
            wr = int(np.argmax(w_means))
            w_others = [w_means[j] for j in range(period) if j != wr]
            wc = 0.60 * (w_means[wr] - float(np.mean(w_others))) + 0.40 * (w_means[wr] - float(np.max(w_others)))
            win_scores.append(wc)
        combined = 0.55 * global_contrast + 0.45 * float(np.mean(win_scores))
    else:
        combined = global_contrast

    return float(combined), best_r


def _build_phase_realigned_downbeats(
    beats: list[float],
    salience: np.ndarray,
    period: int,
    initial_phase: int,
    note_onsets: list[float],
) -> list[float]:
    """Track downbeats with phase reset after long rubato rests / fermatas."""
    n_b = len(beats)
    if n_b == 0:
        return []
    dts = np.diff(np.asarray(beats, dtype=np.float64))
    med_dt = float(np.median(dts)) if dts.size > 0 else 0.6

    # Identify beat indices immediately following a long silence (>= 2.1 beats)
    reset_beats: set[int] = set()
    if len(note_onsets) >= 4:
        sorted_on = sorted(float(x) for x in note_onsets)
        for i in range(len(sorted_on) - 1):
            gap = sorted_on[i + 1] - sorted_on[i]
            if gap >= max(1.1, 2.1 * med_dt):
                resume_t = sorted_on[i + 1]
                k_near = min(range(n_b), key=lambda k: abs(beats[k] - resume_t))
                if abs(beats[k_near] - resume_t) <= 0.35 * med_dt:
                    reset_beats.add(k_near)

    curr_phase = initial_phase % period
    aligned: list[float] = []
    for k in range(n_b):
        if k in reset_beats and k >= period and salience.size == n_b:
            left_sal = float(salience[k - 1]) if k > 0 else 0.0
            right_sal = float(salience[k + 1]) if k + 1 < n_b else 0.0
            if float(salience[k]) >= 0.55 and float(salience[k]) >= max(left_sal, right_sal) + 0.16:
                curr_phase = k % period
        if (k % period) == curr_phase:
            aligned.append(beats[k])
    return aligned or [beats[i] for i in range(initial_phase, n_b, period)]


def _infer_meter_and_downbeats(
    beats: list[float],
    downbeats: list[float],
    note_onsets: list[float],
    downbeat_probs_at_beats: Optional[np.ndarray] = None,
    raw_notes: Optional[list[dict[str, Any]]] = None,
    pedal_intervals: Optional[list[dict[str, float]]] = None,
    halved_beats: bool = False,
) -> tuple[str, bool, list[float]]:
    """Estimate (time_signature, is_heuristic, aligned_downbeats) using neural + symbolic cues."""
    if len(beats) < 4:
        return "4/4", True, downbeats

    n_b = len(beats)
    if downbeat_probs_at_beats is not None and len(downbeat_probs_at_beats) == n_b:
        nn_raw = np.asarray(downbeat_probs_at_beats, dtype=np.float64)
    else:
        nn_raw = np.zeros(n_b, dtype=np.float64)
        if downbeats:
            db_arr = np.asarray(downbeats, dtype=np.float64)
            for k, b in enumerate(beats):
                if np.min(np.abs(db_arr - b)) <= 0.06:
                    nn_raw[k] = 1.0

    nn_u, has_nn = _unit_scale(nn_raw)
    sym_u, sym_feat, has_sym = _extract_symbolic_beat_cues(beats, raw_notes, pedal_intervals)

    if has_nn and has_sym:
        w_nn = 0.22 if halved_beats else 0.54
        w_sym = 1.0 - w_nn
        salience = w_nn * nn_u + w_sym * sym_u
        acf_w = 0.48 if halved_beats else 0.30
    elif has_sym:
        salience = sym_u
        acf_w = 0.35
    elif has_nn:
        salience = nn_u
        acf_w = 0.0
    else:
        return "4/4", True, downbeats

    period_scores: dict[int, float] = {}
    period_phases: dict[int, int] = {}
    for p in (2, 3, 4):
        contrast, best_r = _purity_phase_contrast(salience, p)
        acf = max(0.0, _feature_lag_acf(sym_feat, p)) if has_sym else 0.0
        period_scores[p] = contrast + acf_w * acf
        period_phases[p] = best_r

    best_p = max((2, 3, 4), key=lambda p: period_scores[p])

    # Safety tie-breaker using raw bar_counts ONLY when continuous cues have no clear winner
    if period_scores[best_p] < 0.06 and len(downbeats) >= 2:
        beats_arr = np.asarray(beats, dtype=np.float64)
        bar_counts = [
            int(np.sum((beats_arr >= d0 - 0.03) & (beats_arr < d1 - 0.03)))
            for d0, d1 in zip(downbeats[:-1], downbeats[1:])
        ]
        valid_counts = [c for c in bar_counts if 2 <= c <= 4]
        if valid_counts:
            best_p = Counter(valid_counts).most_common(1)[0][0]

    r_3_2 = _estimate_subdivision_ratio(beats, note_onsets)
    is_compound = r_3_2 > 1.35

    if best_p == 2:
        ts = "6/8" if is_compound else "2/4"
    elif best_p == 3:
        ts = "9/8" if is_compound else "3/4"
    else:
        ts = "12/8" if is_compound else "4/4"

    phase = period_phases.get(best_p, 0)
    # Respect earliest Beat This downbeat ONLY when close to predicted phase-0 to keep pickup accuracy
    aligned_dbs = _build_phase_realigned_downbeats(
        beats=beats,
        salience=salience,
        period=best_p,
        initial_phase=phase,
        note_onsets=note_onsets,
    )
    return ts, True, aligned_dbs


def estimate_time_signature(
    beats: list[float],
    downbeats: list[float],
    note_onsets: list[float],
    downbeat_probs_at_beats: Optional[np.ndarray] = None,
    raw_notes: Optional[list[dict[str, Any]]] = None,
    pedal_intervals: Optional[list[dict[str, float]]] = None,
    halved_beats: bool = False,
) -> tuple[str, bool]:
    """Heuristically estimate time signature from multimodal beat salience and R_{3/2}."""
    ts, is_heuristic, _ = _infer_meter_and_downbeats(
        beats=beats,
        downbeats=downbeats,
        note_onsets=note_onsets,
        downbeat_probs_at_beats=downbeat_probs_at_beats,
        raw_notes=raw_notes,
        pedal_intervals=pedal_intervals,
        halved_beats=halved_beats,
    )
    return ts, is_heuristic


def build_time_map(
    beats: list[float],
    time_signature: str,
    downbeats: Optional[list[float]] = None,
    downbeat_offset: int = 0,
) -> tuple[list[dict[str, Any]], float]:
    """Construct monotonic time_map anchor points and compute tactus average_bpm."""
    clean_beats: list[float] = []
    for b in sorted(float(x) for x in beats):
        if not clean_beats or b - clean_beats[-1] >= 0.08:
            clean_beats.append(b)

    if len(clean_beats) < 2:
        start = clean_beats[0] if clean_beats else 0.0
        clean_beats = [start, start + 0.6, start + 1.2, start + 1.8]

    dq = delta_q_for_meter(time_signature)
    beats_per_bar = BEATS_PER_BAR_MAP.get(time_signature, 4)

    # Align beat 1 of measure 1 to the earliest downbeat if available
    first_db_idx = 0
    if downbeats:
        d0 = float(downbeats[0])
        nearest = min(range(len(clean_beats)), key=lambda i: abs(clean_beats[i] - d0))
        if abs(clean_beats[nearest] - d0) <= 0.08 and nearest < beats_per_bar:
            first_db_idx = nearest

    # Trim leading pickup beats only if we align measure 1 to first downbeat;
    # otherwise shift anchor index so k=0 starts cleanly at ql=0.0, measure=1, beat=1.
    if first_db_idx > 0 and len(clean_beats) - first_db_idx >= 2:
        anchor_beats = clean_beats[first_db_idx:]
    else:
        anchor_beats = clean_beats

    phase_shift = int(downbeat_offset) % max(1, beats_per_bar)
    time_map: list[dict[str, Any]] = []
    for k, sec in enumerate(anchor_beats):
        k_shifted = k + phase_shift
        q_k = round(k_shifted * dq, 6)
        m_num = 1 + (k_shifted // beats_per_bar)
        b_num = 1 + (k_shifted % beats_per_bar)
        time_map.append(
            {
                "sec": round(sec, 4),
                "ql": q_k,
                "measure": int(m_num),
                "beat": int(b_num),
            }
        )

    intervals = [
        anchor_beats[i + 1] - anchor_beats[i]
        for i in range(len(anchor_beats) - 1)
        if anchor_beats[i + 1] - anchor_beats[i] > 0.1
    ]
    if intervals:
        median_t_beat = float(np.median(intervals))
        average_bpm = round(60.0 / median_t_beat, 1)
    else:
        average_bpm = 100.0

    return time_map, average_bpm


def build_time_map_functions(
    time_map: list[dict[str, Any]],
) -> tuple[Callable[[float], float], Callable[[float], float], Callable[[float], float]]:
    """Build (sec_to_ql, ql_to_sec, local_beat_period) piecewise linear interpolators."""
    secs = [float(p["sec"]) for p in time_map]
    qls = [float(p["ql"]) for p in time_map]
    n = len(time_map)

    def _interp(x: float, xs: list[float], ys: list[float]) -> float:
        if n == 0:
            return 0.0
        if n == 1:
            return ys[0]
        if x < xs[0]:
            dx = xs[1] - xs[0]
            slope = (ys[1] - ys[0]) / dx if abs(dx) > 1e-9 else 0.0
            return ys[0] + slope * (x - xs[0])
        if x >= xs[-1]:
            dx = xs[-1] - xs[-2]
            slope = (ys[-1] - ys[-2]) / dx if abs(dx) > 1e-9 else 0.0
            return ys[-1] + slope * (x - xs[-1])

        lo, hi = 0, n - 2
        while lo <= hi:
            mid = (lo + hi) >> 1
            if x < xs[mid]:
                hi = mid - 1
            elif x >= xs[mid + 1]:
                lo = mid + 1
            else:
                dx = xs[mid + 1] - xs[mid]
                if abs(dx) <= 1e-9:
                    return ys[mid]
                return ys[mid] + ((x - xs[mid]) / dx) * (ys[mid + 1] - ys[mid])
        return ys[-1]

    def sec_to_ql(sec: float) -> float:
        return _interp(sec, secs, qls)

    def ql_to_sec(ql: float) -> float:
        return _interp(ql, qls, secs)

    def local_beat_period(sec: float) -> float:
        if n < 2:
            return 0.6
        if sec < secs[0]:
            return max(0.15, secs[1] - secs[0])
        if sec >= secs[-1]:
            return max(0.15, secs[-1] - secs[-2])
        lo, hi = 0, n - 2
        idx = 0
        while lo <= hi:
            mid = (lo + hi) >> 1
            if secs[mid] <= sec < secs[mid + 1]:
                idx = mid
                break
            elif sec < secs[mid]:
                hi = mid - 1
            else:
                lo = mid + 1
        return max(0.15, secs[idx + 1] - secs[idx])

    return sec_to_ql, ql_to_sec, local_beat_period


def track_beats_and_build_timemap(
    wav_path: str | Path,
    raw_notes: list[dict[str, Any]],
    duration_sec: float,
    device: Optional[str] = None,
    checkpoint_path: Optional[str | Path] = None,
    override_time_signature: Optional[str] = None,
    pedal_intervals: Optional[list[dict[str, float]]] = None,
) -> dict[str, Any]:
    """Run Beat This! and build heuristic time signature + bidirectional time map."""
    import torch

    resolved_device = resolve_torch_device(device)
    ckpt_path = resolve_beat_this_checkpoint(checkpoint_path)
    tracker = _load_beat_tracker(ckpt_path, resolved_device)

    fs, data = wavfile.read(str(wav_path))
    if data.dtype == np.int16:
        audio = data.astype(np.float32) / 32768.0
    elif data.dtype == np.int32:
        audio = data.astype(np.float32) / 2147483648.0
    else:
        audio = data.astype(np.float32)
    if audio.ndim == 2:
        audio = audio.mean(axis=1)

    beat_probs_frames: Optional[np.ndarray] = None
    downbeat_probs_frames: Optional[np.ndarray] = None
    fps = float(getattr(getattr(tracker, "spect2frames", None), "fps", 50.0) or 50.0)

    if hasattr(tracker, "frames2beats") and isinstance(tracker, Audio2Beats):
        b_logits, db_logits = super(Audio2Beats, tracker).__call__(audio, int(fs))
        beat_probs_frames = torch.sigmoid(b_logits).detach().cpu().numpy()
        downbeat_probs_frames = torch.sigmoid(db_logits).detach().cpu().numpy()
        beats_arr, downbeats_arr = tracker.frames2beats(b_logits, db_logits)
    else:
        beats_arr, downbeats_arr = tracker(audio, int(fs))

    beats = [float(b) for b in np.asarray(beats_arr, dtype=np.float64).tolist()]
    downbeats = [float(d) for d in np.asarray(downbeats_arr, dtype=np.float64).tolist()]

    if len(beats) < 2:
        step = 0.6
        total_beats = max(4, int(math.ceil(max(duration_sec, 2.4) / step)))
        beats = [round(i * step, 4) for i in range(total_beats)]
        downbeats = [beats[i] for i in range(0, len(beats), 4)]

    note_onsets = sorted(float(n["t_on"]) for n in raw_notes)
    beats, halved_beats = _regularize_half_tempo_beats(
        beats=beats,
        note_onsets=note_onsets,
        beat_probs=beat_probs_frames,
        fps=fps,
    )
    db_at_beats = _sample_frame_peaks_at_times(
        downbeat_probs_frames, beats, fps=fps, tol_sec=0.05
    )

    if override_time_signature:
        ts = override_time_signature
        is_heuristic = False
        aligned_downbeats = downbeats
    else:
        ts, is_heuristic, aligned_downbeats = _infer_meter_and_downbeats(
            beats=beats,
            downbeats=downbeats,
            note_onsets=note_onsets,
            downbeat_probs_at_beats=db_at_beats,
            raw_notes=raw_notes,
            pedal_intervals=pedal_intervals,
            halved_beats=halved_beats,
        )

    time_map, average_bpm = build_time_map(beats, ts, aligned_downbeats)
    return {
        "beats": beats,
        "downbeats": aligned_downbeats,
        "detected_time_signature": ts,
        "time_signature_is_heuristic": is_heuristic,
        "time_map": time_map,
        "average_bpm": average_bpm,
    }
