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


def _estimate_subdivision_ratio(
    beats: list[float],
    note_onsets: list[float],
    sigma: float = 0.035,
) -> float:
    """Compute R_{3/2}: interior triple-subdivision alignment energy ratio over duple."""
    if len(beats) < 2 or not note_onsets:
        return 1.0

    onsets = np.asarray(note_onsets, dtype=np.float64)
    duple_energy = 0.0
    triple_energy = 0.0
    duple_slots = 0
    triple_slots = 0

    for k in range(len(beats) - 1):
        b0 = beats[k]
        b1 = beats[k + 1]
        t_beat = b1 - b0
        if t_beat < 0.15 or t_beat > 2.5:
            continue

        # Exclude beat-boundary onsets (within 22% of the beat edge) so quarter notes
        # or grace notes on downbeats never bleed Gaussian tail into 1/3 vs 1/2.
        lo = int(np.searchsorted(onsets, b0 + 0.22 * t_beat, side="left"))
        hi = int(np.searchsorted(onsets, b1 - 0.22 * t_beat, side="right"))
        duple_slots += 1
        triple_slots += 2
        if hi <= lo:
            continue

        seg_onsets = onsets[lo:hi]
        sigma_k = min(sigma, 0.10 * t_beat)
        inv_2sig2 = 1.0 / (2.0 * max(1e-4, sigma_k) ** 2)

        mid_pt = b0 + 0.5 * t_beat
        duple_energy += float(np.exp(-((seg_onsets - mid_pt) ** 2) * inv_2sig2).sum())

        for frac in (1.0 / 3.0, 2.0 / 3.0):
            tri_pt = b0 + frac * t_beat
            triple_energy += float(np.exp(-((seg_onsets - tri_pt) ** 2) * inv_2sig2).sum())

    if duple_slots == 0 or triple_slots == 0:
        return 1.0

    mean_duple = duple_energy / duple_slots
    mean_triple = triple_energy / triple_slots
    # Without meaningful interior subdivisions (e.g. pure quarter-note texture), stay simple.
    if max(mean_duple, mean_triple) < 0.05:
        return 1.0
    return float((mean_triple + 1e-6) / (mean_duple + 1e-6))


def estimate_time_signature(
    beats: list[float],
    downbeats: list[float],
    note_onsets: list[float],
) -> tuple[str, bool]:
    """Heuristically estimate time signature from downbeat intervals and R_{3/2}."""
    if len(beats) < 4 or len(downbeats) < 2:
        return "4/4", True

    beats_arr = np.asarray(beats, dtype=np.float64)
    bar_counts: list[int] = []
    for i in range(len(downbeats) - 1):
        d0 = downbeats[i]
        d1 = downbeats[i + 1]
        # Count beats inside [d0 - tol, d1 - tol)
        cnt = int(np.sum((beats_arr >= d0 - 0.03) & (beats_arr < d1 - 0.03)))
        if 1 <= cnt <= 6:
            bar_counts.append(cnt)

    if not bar_counts:
        return "4/4", True

    mode_k, _ = Counter(bar_counts).most_common(1)[0]
    r_3_2 = _estimate_subdivision_ratio(beats, note_onsets)

    if mode_k == 3:
        return "3/4", True
    if mode_k == 2:
        return ("6/8" if r_3_2 > 1.35 else "2/4"), True
    if mode_k == 4:
        return ("12/8" if r_3_2 > 1.35 else "4/4"), True

    return "4/4", True


def build_time_map(
    beats: list[float],
    time_signature: str,
    downbeats: Optional[list[float]] = None,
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

    time_map: list[dict[str, Any]] = []
    for k, sec in enumerate(anchor_beats):
        q_k = round(k * dq, 6)
        m_num = 1 + (k // beats_per_bar)
        b_num = 1 + (k % beats_per_bar)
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
) -> dict[str, Any]:
    """Run Beat This! and build heuristic time signature + bidirectional time map."""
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

    beats_arr, downbeats_arr = tracker(audio, int(fs))
    beats = [float(b) for b in np.asarray(beats_arr, dtype=np.float64).tolist()]
    downbeats = [float(d) for d in np.asarray(downbeats_arr, dtype=np.float64).tolist()]

    if len(beats) < 2:
        step = 0.6
        total_beats = max(4, int(math.ceil(max(duration_sec, 2.4) / step)))
        beats = [round(i * step, 4) for i in range(total_beats)]
        downbeats = [beats[i] for i in range(0, len(beats), 4)]

    note_onsets = sorted(float(n["t_on"]) for n in raw_notes)
    if override_time_signature:
        ts = override_time_signature
        is_heuristic = False
    else:
        ts, is_heuristic = estimate_time_signature(beats, downbeats, note_onsets)

    time_map, average_bpm = build_time_map(beats, ts, downbeats)
    return {
        "beats": beats,
        "downbeats": downbeats,
        "detected_time_signature": ts,
        "time_signature_is_heuristic": is_heuristic,
        "time_map": time_map,
        "average_bpm": average_bpm,
    }
