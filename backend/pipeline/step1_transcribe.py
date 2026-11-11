"""Step 1: Acoustic piano transcription (notes + CC64 pedals) via Transkun V2."""

from __future__ import annotations

import importlib.resources
import os
from pathlib import Path
from typing import Any, Optional

import moduleconf
import numpy as np
import scipy.io.wavfile as wavfile
import soxr
import torch

_TRANSKUN_CACHE: dict[tuple[str, str], Any] = {}


def resolve_torch_device(prefer_device: Optional[str] = None) -> str:
    """Select CUDA (Windows Pro), MPS (macOS Apple Silicon), or multi-core CPU."""
    if prefer_device:
        return prefer_device
    if torch.cuda.is_available():
        return "cuda"
    if hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
        os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")
        return "mps"
    cpu_cnt = os.cpu_count() or 4
    torch.set_num_threads(cpu_cnt)
    return "cpu"


def resolve_transkun_paths(weight_path: Optional[str | Path] = None) -> tuple[Path, Path]:
    """Locate Transkun V2 weights (preferring bundled resources/models/transkun_v2.pt) and config."""
    pkg_dir = Path(str(importlib.resources.files("transkun")))
    conf_path = pkg_dir / "pretrained" / "2.0.conf"

    candidates: list[Path] = []
    if weight_path:
        candidates.append(Path(weight_path))

    models_env = os.environ.get("P2S_MODELS_DIR")
    if models_env:
        candidates.append(Path(models_env) / "transkun_v2.pt")

    repo_root = Path(__file__).resolve().parents[2]
    candidates.append(repo_root / "resources" / "models" / "transkun_v2.pt")
    candidates.append(repo_root.parent / "models" / "transkun_v2.pt")
    candidates.append(pkg_dir / "pretrained" / "2.0.pt")

    for cand in candidates:
        if cand.is_file():
            return cand, conf_path

    raise FileNotFoundError("Transkun V2 weight file not found. Run scripts/fetch_models.py.")


def _load_transkun_model(weight_path: Path, conf_path: Path, device: str) -> Any:
    cache_key = (str(weight_path.resolve()), device)
    if cache_key in _TRANSKUN_CACHE:
        return _TRANSKUN_CACHE[cache_key]

    conf_manager = moduleconf.parseFromFile(str(conf_path))
    TransKun = conf_manager["Model"].module.TransKun
    conf = conf_manager["Model"].config

    checkpoint = torch.load(str(weight_path), map_location=device, weights_only=False)
    model = TransKun(conf=conf).to(device)
    state_dict = checkpoint.get("best_state_dict") or checkpoint["state_dict"]
    model.load_state_dict(state_dict, strict=False)
    model.eval()

    _TRANSKUN_CACHE[cache_key] = model
    return model


def _load_mono_audio(wav_path: Path, target_fs: int) -> tuple[np.ndarray, float]:
    fs, data = wavfile.read(str(wav_path))
    if data.dtype == np.int16:
        audio = data.astype(np.float32) / 32768.0
    elif data.dtype == np.int32:
        audio = data.astype(np.float32) / 2147483648.0
    else:
        audio = data.astype(np.float32)

    if audio.ndim == 2:
        audio = audio.mean(axis=1)

    duration_sec = float(len(audio) / max(fs, 1))
    if fs != target_fs:
        audio = soxr.resample(audio, fs, target_fs).astype(np.float32)

    # Transkun expects [nSamples, nChannels]
    audio_2d = np.ascontiguousarray(audio[:, None], dtype=np.float32)
    return audio_2d, duration_sec


def _merge_pedal_intervals(intervals: list[dict[str, float]], merge_gap: float = 0.04) -> list[dict[str, float]]:
    if not intervals:
        return []
    ordered = sorted(intervals, key=lambda x: (x["start_sec"], x["end_sec"]))
    merged: list[dict[str, float]] = [dict(ordered[0])]
    for item in ordered[1:]:
        if item["start_sec"] <= merged[-1]["end_sec"] + merge_gap:
            merged[-1]["end_sec"] = max(merged[-1]["end_sec"], item["end_sec"])
        else:
            merged.append(dict(item))
    return merged


def transcribe_audio(
    wav_path: str | Path,
    device: Optional[str] = None,
    weight_path: Optional[str | Path] = None,
) -> dict[str, Any]:
    """Run Transkun V2 on decoded PCM WAV and return raw notes, sustain pedals, and duration."""
    resolved_device = resolve_torch_device(device)
    w_path, c_path = resolve_transkun_paths(weight_path)
    model = _load_transkun_model(w_path, c_path, resolved_device)

    audio_2d, duration_sec = _load_mono_audio(Path(wav_path), int(model.fs))
    if audio_2d.shape[0] < int(0.05 * model.fs):
        return {
            "notes": [],
            "pedal_intervals": [],
            "duration_sec": duration_sec,
            "device": resolved_device,
        }

    with torch.inference_mode():
        x = torch.from_numpy(audio_2d).to(resolved_device)
        events = model.transcribe(x, discardSecondHalf=False)

    raw_notes: list[dict[str, Any]] = []
    raw_pedals: list[dict[str, float]] = []

    note_seq = 0
    for ev in events:
        pitch = int(ev.pitch)
        t_on = max(0.0, float(ev.start))
        t_off = max(t_on + 0.02, float(ev.end))
        if pitch == -64:
            if t_off - t_on >= 0.05:
                raw_pedals.append({"start_sec": t_on, "end_sec": t_off})
        elif 21 <= pitch <= 108:
            note_seq += 1
            vel = max(1, min(127, int(round(float(ev.velocity)))))
            raw_notes.append(
                {
                    "id": f"note_{note_seq}",
                    "midi": pitch,
                    "t_on": t_on,
                    "t_off": t_off,
                    "velocity": vel,
                    # Transkun Semi-CRF does not expose per-note posteriors directly;
                    # step4 applies the plan §5.1 fallback confidence synthesis.
                    "p_conf": None,
                }
            )

    raw_notes.sort(key=lambda n: (n["t_on"], n["midi"]))
    pedal_intervals = _merge_pedal_intervals(raw_pedals)

    return {
        "notes": raw_notes,
        "pedal_intervals": pedal_intervals,
        "duration_sec": duration_sec,
        "device": resolved_device,
    }
