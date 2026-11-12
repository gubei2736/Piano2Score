"""Fast cached acoustic spectral verification around transcribed note onsets."""

from __future__ import annotations

import math
from pathlib import Path
from typing import Any, Optional

import numpy as np
import scipy.io.wavfile as wavfile

_NOTE_NAMES = ("C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B")


def _midi_to_hz(midi: int) -> float:
    return 440.0 * (2.0 ** ((float(midi) - 69.0) / 12.0))


def _hz_to_pitch_name(freq_hz: float) -> str:
    if freq_hz <= 0.0:
        return "N/A"
    midi_est = int(round(69.0 + 12.0 * math.log2(freq_hz / 440.0)))
    midi_est = max(0, min(127, midi_est))
    octave = (midi_est // 12) - 1
    return f"{_NOTE_NAMES[midi_est % 12]}{octave}"


def _to_float32_mono(seg: np.ndarray) -> np.ndarray:
    arr = np.asarray(seg)
    if arr.size == 0:
        return np.zeros(0, dtype=np.float32)
    if np.issubdtype(arr.dtype, np.floating):
        f = arr.astype(np.float32, copy=False)
    elif arr.dtype == np.int16:
        f = arr.astype(np.float32) / 32768.0
    elif arr.dtype == np.int32:
        f = arr.astype(np.float32) / 2147483648.0
    elif arr.dtype == np.uint8:
        f = (arr.astype(np.float32) - 128.0) / 128.0
    else:
        f = arr.astype(np.float32) / 32768.0
    if f.ndim > 1:
        f = np.mean(f, axis=1)
    return f


def _rms_db(samples: np.ndarray) -> float:
    if samples.size == 0:
        return -90.0
    rms = float(np.sqrt(np.mean(np.square(samples, dtype=np.float64))))
    return round(20.0 * math.log10(max(rms, 1e-6)), 2)


def _band_snr_db(freqs: np.ndarray, mag: np.ndarray, target_hz: float) -> tuple[float, float]:
    """Return (peak_db_relative_to_floor, peak_mag_linear) around target_hz (+/- 45 cents)."""
    if target_hz < 20.0 or target_hz >= float(freqs[-1]):
        return 0.0, 1e-8
    lo_peak = target_hz * (2.0 ** (-45.0 / 1200.0))
    hi_peak = target_hz * (2.0 ** (45.0 / 1200.0))
    peak_mask = (freqs >= lo_peak) & (freqs <= hi_peak)
    if not np.any(peak_mask):
        idx = int(np.argmin(np.abs(freqs - target_hz)))
        peak_val = float(mag[idx])
    else:
        peak_val = float(np.max(mag[peak_mask]))

    bg_mask = (freqs >= target_hz * 0.65) & (freqs <= target_hz * 1.45) & (~peak_mask)
    bg_vals = mag[bg_mask]
    floor_val = float(np.median(bg_vals)) if bg_vals.size >= 4 else float(np.median(mag))
    snr_db = 20.0 * math.log10(max(peak_val, 1e-8) / max(floor_val, 1e-8))
    return round(snr_db, 2), peak_val


def _extract_top_peaks(freqs: np.ndarray, mag: np.ndarray, top_k: int = 5) -> list[dict[str, Any]]:
    valid = (freqs >= 27.5) & (freqs <= 4200.0)
    if not np.any(valid):
        return []
    v_freqs = freqs[valid]
    v_mag = mag[valid]
    if v_mag.size < 3:
        return []

    local_max = (v_mag[1:-1] >= v_mag[:-2]) & (v_mag[1:-1] >= v_mag[2:])
    cand_indices = np.where(local_max)[0] + 1
    if cand_indices.size == 0:
        return []
    ordered = cand_indices[np.argsort(v_mag[cand_indices])[::-1]]

    max_mag = float(np.max(v_mag))
    selected: list[dict[str, Any]] = []
    for idx in ordered:
        f_hz = float(v_freqs[idx])
        if any(abs(f_hz - prev["freq_hz"]) / max(prev["freq_hz"], 1.0) < 0.03 for prev in selected):
            continue
        rel_db = 20.0 * math.log10(max(float(v_mag[idx]), 1e-8) / max(max_mag, 1e-8))
        selected.append(
            {
                "freq_hz": round(f_hz, 2),
                "approx_pitch": _hz_to_pitch_name(f_hz),
                "relative_db": round(rel_db, 2),
            }
        )
        if len(selected) >= top_k:
            break
    return selected


def analyze_note_spectrum(
    data: np.ndarray,
    framerate: int,
    nframes: int,
    midi: int,
    t_on: float,
    t_off: float,
    pre_sec: float = 0.12,
    post_sec: float = 0.28,
    include_spectral_peaks: bool = True,
    is_grace: bool = False,
) -> dict[str, Any]:
    """Compute F0/harmonic SNR, onset attack contrast, and ghost verdict for one note."""
    dur_sec = nframes / float(framerate)
    t0 = max(0.0, float(t_on))
    t1 = max(t0 + 0.04, float(t_off))

    pre_start = max(0.0, t0 - max(0.05, pre_sec))
    pre_end = max(pre_start, t0 - 0.015)
    atk_start = max(0.0, t0 - 0.01)
    atk_end = min(dur_sec, t0 + 0.12)

    pre_samples = _to_float32_mono(
        data[int(round(pre_start * framerate)) : int(round(pre_end * framerate))]
    )
    atk_samples = _to_float32_mono(
        data[int(round(atk_start * framerate)) : max(int(round(atk_start * framerate)) + 1, int(round(atk_end * framerate)))]
    )

    pre_rms_db = _rms_db(pre_samples)
    atk_rms_db = _rms_db(atk_samples)
    onset_jump_db = round(atk_rms_db - pre_rms_db, 2) if pre_samples.size > 0 else 0.0

    spec_start = max(0.0, t0 - 0.015)
    spec_end = min(dur_sec, max(t0 + min(post_sec, 0.22), min(t1 + 0.04, t0 + post_sec)))
    s_idx = min(nframes - 1, max(0, int(round(spec_start * framerate))))
    e_idx = min(nframes, max(s_idx + 16, int(round(spec_end * framerate))))
    spec_samples = _to_float32_mono(data[s_idx:e_idx])

    if spec_samples.size < 16:
        return {
            "f0_hz": round(_midi_to_hz(midi), 2),
            "rms_db": atk_rms_db,
            "onset_jump_db": onset_jump_db,
            "f0_snr_db": 0.0,
            "harmonic_snr_db": 0.0,
            "suboctave_stronger": False,
            "verdict": "ambiguous",
            "recommended_action": "keep_grace" if is_grace else "accept",
            "reason": "窗口音频帧过短，无法提取有效频谱",
            "spectral_peaks": [],
        }

    windowed = spec_samples * np.hanning(spec_samples.size).astype(np.float32)
    nfft = 1 << max(12, int(math.ceil(math.log2(windowed.size))))
    spectrum = np.abs(np.fft.rfft(windowed, n=nfft))
    freqs = np.fft.rfftfreq(nfft, d=1.0 / float(framerate))

    f0_hz = _midi_to_hz(midi)
    f0_snr_db, f0_mag = _band_snr_db(freqs, spectrum, f0_hz)
    h2_snr_db, _ = _band_snr_db(freqs, spectrum, 2.0 * f0_hz)
    h3_snr_db, _ = _band_snr_db(freqs, spectrum, 3.0 * f0_hz)
    harmonic_snr_db = max(f0_snr_db, h2_snr_db, h3_snr_db)

    sub_ratio_db = -99.0
    if midi >= 33:
        _, sub2_mag = _band_snr_db(freqs, spectrum, f0_hz * 0.5)
        sub_ratio_db = max(
            sub_ratio_db,
            20.0 * math.log10(max(sub2_mag, 1e-8) / max(f0_mag, 1e-8)),
        )
    if midi >= 40:
        _, sub3_mag = _band_snr_db(freqs, spectrum, f0_hz / 3.0)
        sub_ratio_db = max(
            sub_ratio_db,
            20.0 * math.log10(max(sub3_mag, 1e-8) / max(f0_mag, 1e-8)),
        )
    suboctave_stronger = bool(sub_ratio_db >= 10.0)

    if atk_rms_db <= -52.0 or (f0_snr_db < 3.0 and harmonic_snr_db < 4.5):
        verdict = "likely_ghost"
        recommended_action = "delete"
        reason = f"基频信噪比弱 ({f0_snr_db:.1f} dB) 且能量低 ({atk_rms_db:.1f} dBFS)，疑似噪点或误检"
    elif suboctave_stronger and f0_snr_db < 8.5 and onset_jump_db < 1.5:
        verdict = "likely_ghost"
        recommended_action = "delete"
        reason = f"低八度/十二度基音强于当前音 {sub_ratio_db:.1f} dB 且无新起音突跃，疑似泛音重影"
    elif f0_snr_db >= 7.5 or (harmonic_snr_db >= 10.0 and onset_jump_db >= 1.0):
        verdict = "likely_real"
        recommended_action = "keep_grace" if is_grace else "accept"
        reason = f"基频/泛音峰清晰 (F0={f0_snr_db:.1f} dB, 起音跃迁={onset_jump_db:+.1f} dB)"
    else:
        verdict = "ambiguous"
        recommended_action = "keep_grace" if is_grace else "accept"
        reason = f"频谱处于边界区 (F0={f0_snr_db:.1f} dB, 起音跃迁={onset_jump_db:+.1f} dB)"

    return {
        "f0_hz": round(f0_hz, 2),
        "rms_db": atk_rms_db,
        "pre_rms_db": pre_rms_db,
        "onset_jump_db": onset_jump_db,
        "f0_snr_db": f0_snr_db,
        "h2_snr_db": h2_snr_db,
        "h3_snr_db": h3_snr_db,
        "harmonic_snr_db": harmonic_snr_db,
        "suboctave_stronger": suboctave_stronger,
        "suboctave_diff_db": round(sub_ratio_db, 2) if sub_ratio_db > -90.0 else None,
        "verdict": verdict,
        "recommended_action": recommended_action,
        "reason": reason,
        "spectral_peaks": _extract_top_peaks(freqs, spectrum) if include_spectral_peaks else [],
    }


def analyze_slice_region(
    wav_path: Path,
    start_sec: float,
    end_sec: float,
    notes_in_region: Optional[list[dict[str, Any]]] = None,
) -> dict[str, Any]:
    """Return spectral peaks and per-note checks for a time slice without returning raw WAV bytes."""
    framerate, data = wavfile.read(str(wav_path), mmap=True)
    nframes = int(data.shape[0]) if hasattr(data, "shape") else len(data)
    if nframes <= 0 or framerate <= 0:
        raise ValueError("Audio file has zero frames")

    clamped_end = min(end_sec, start_sec + 20.0)
    if clamped_end <= start_sec:
        clamped_end = min(nframes / float(framerate), start_sec + 1.0)
    s_idx = min(nframes - 1, max(0, int(round(start_sec * framerate))))
    e_idx = min(nframes, max(s_idx + 16, int(round(clamped_end * framerate))))
    seg = _to_float32_mono(data[s_idx:e_idx])

    peaks: list[dict[str, Any]] = []
    if seg.size >= 16:
        win = seg * np.hanning(seg.size).astype(np.float32)
        nfft = 1 << max(12, int(math.ceil(math.log2(win.size))))
        mag = np.abs(np.fft.rfft(win, n=nfft))
        freqs = np.fft.rfftfreq(nfft, d=1.0 / float(framerate))
        peaks = _extract_top_peaks(freqs, mag, top_k=8)

    note_checks: list[dict[str, Any]] = []
    for n in notes_in_region or []:
        t_on = float(n.get("t_on", n.get("onset_sec", start_sec)))
        t_off = float(n.get("t_off", t_on + 0.25))
        check = analyze_note_spectrum(
            data=data,
            framerate=int(framerate),
            nframes=nframes,
            midi=int(n.get("midi", 60)),
            t_on=t_on,
            t_off=t_off,
            is_grace=bool(n.get("is_grace", False)),
        )
        note_checks.append(
            {
                "id": str(n["id"]),
                "pitch": n.get("pitch"),
                "midi": int(n.get("midi", 60)),
                "onset_sec": round(t_on, 4),
                **check,
            }
        )

    return {
        "start_sec": round(start_sec, 3),
        "end_sec": round(clamped_end, 3),
        "sample_rate": int(framerate),
        "rms_db": _rms_db(seg),
        "peaks": peaks,
        "note_checks": note_checks,
    }
