"""Accuracy & Symbolic Sanity Gate regression suite (Tier-1 CC0 + optional Tier-2 MAESTRO)."""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path
from typing import Any

import mir_eval
import music21
import numpy as np
import pretty_midi

from backend.benchmarks.generate_fixtures import FIXTURES_DIR, generate_all_fixtures
from backend.pipeline.runner import run_full_pipeline


def _extract_symbolic_sanity_metrics(musicxml_content: str) -> dict[str, float]:
    """Compute crushed rest ratio (<= 1/32) and excessive hand-span measure ratio (> 16 semitones)."""
    score = music21.converter.parseData(musicxml_content, format="musicxml")
    total_elements = 0
    crushed_rests = 0

    for el in score.recurse().notesAndRests:
        # Grace notes have duration 0; exclude them from rhythmic rest ratio
        if el.duration.isGrace:
            continue
        total_elements += 1
        if el.isRest and float(el.duration.quarterLength) <= 0.125 + 1e-6:
            crushed_rests += 1

    rest_density = (crushed_rests / total_elements) if total_elements > 0 else 0.0

    # Check simultaneous span per part per measure
    total_measures = 0
    excessive_span_measures = 0
    for part in score.parts:
        measures = list(part.getElementsByClass(music21.stream.Measure))
        for m in measures:
            total_measures += 1
            by_offset: dict[float, list[int]] = {}
            for item in m.notes:
                if item.duration.isGrace:
                    continue
                off = round(float(item.offset), 4)
                pitches = [p.midi for p in item.pitches]
                by_offset.setdefault(off, []).extend(pitches)
            has_excess = any(
                (max(ps) - min(ps)) > 16 for ps in by_offset.values() if len(ps) > 1
            )
            if has_excess:
                excessive_span_measures += 1

    span_ratio = (excessive_span_measures / total_measures) if total_measures > 0 else 0.0
    return {
        "crushed_rest_ratio": rest_density,
        "excessive_span_ratio": span_ratio,
        "total_elements": float(total_elements),
        "total_measures": float(total_measures),
    }


def _evaluate_pair(
    audio_path: Path,
    ref_midi_path: Path,
    ref_beats_path: Path | None,
    onset_threshold: float,
    beat_threshold: float = 0.88,
) -> tuple[bool, dict[str, Any]]:
    pm_ref = pretty_midi.PrettyMIDI(str(ref_midi_path))
    ref_notes = [n for inst in pm_ref.instruments if not inst.is_drum for n in inst.notes]
    ref_intervals = np.array([[n.start, n.end] for n in ref_notes], dtype=np.float64)
    ref_pitches = np.array([pretty_midi.note_number_to_hz(n.pitch) for n in ref_notes], dtype=np.float64)

    with tempfile.TemporaryDirectory(prefix="p2s_eval_") as tmp_dir:
        state = run_full_pipeline(
            job_id=f"eval_{audio_path.stem}",
            audio_path=audio_path,
            work_dir=tmp_dir,
            quantize_grid="1/16",
            simplicity_mode="standard",
            enable_pedal_clean=True,
        )

    raw_notes = state["raw_notes"]
    est_intervals = np.array(
        [[float(n["t_on"]), max(float(n["t_on"]) + 0.02, float(n["t_off"]))] for n in raw_notes],
        dtype=np.float64,
    )
    est_pitches = np.array(
        [pretty_midi.note_number_to_hz(int(n["midi"])) for n in raw_notes],
        dtype=np.float64,
    )

    if len(est_intervals) == 0 or len(ref_intervals) == 0:
        onset_f1 = 0.0
    else:
        _, _, onset_f1, _ = mir_eval.transcription.precision_recall_f1_overlap(
            ref_intervals,
            ref_pitches,
            est_intervals,
            est_pitches,
            onset_tolerance=0.05,
            offset_ratio=None,
        )

    # Beat tracking evaluation
    beat_f1 = 1.0
    if ref_beats_path and ref_beats_path.is_file():
        ref_beats_list = []
        for line in ref_beats_path.read_text(encoding="utf-8").splitlines():
            if line.strip():
                ref_beats_list.append(float(line.split()[0]))
        ref_beats = np.asarray(ref_beats_list, dtype=np.float64)
        est_beats = np.asarray(state["beats"], dtype=np.float64)
        if len(ref_beats) > 0 and len(est_beats) > 0:
            beat_f1 = float(mir_eval.beat.f_measure(ref_beats, est_beats, f_measure_threshold=0.07))
        else:
            beat_f1 = 0.0

    xml_str = state["latest_result"]["musicxml_content"]
    sanity = _extract_symbolic_sanity_metrics(xml_str)

    passed = (
        onset_f1 >= onset_threshold
        and beat_f1 >= beat_threshold
        and sanity["crushed_rest_ratio"] <= 0.035
        and sanity["excessive_span_ratio"] <= 0.020
    )

    metrics = {
        "name": audio_path.stem,
        "onset_f1": round(float(onset_f1), 4),
        "beat_f1": round(float(beat_f1), 4),
        "crushed_rest_ratio": round(sanity["crushed_rest_ratio"], 4),
        "excessive_span_ratio": round(sanity["excessive_span_ratio"], 4),
        "detected_ts": state["detected_time_signature"],
        "detected_key": state["detected_key"],
        "passed": passed,
    }
    return passed, metrics


def run_benchmarks() -> int:
    # Ensure CC0 synthetic fixtures exist
    required = ["etude_4_4.wav", "nocturne_12_8_rubato.wav", "grace_pedal.wav"]
    if not all((FIXTURES_DIR / name).is_file() for name in required):
        generate_all_fixtures(FIXTURES_DIR)

    all_passed = True
    print("=== Tier-1 CC0 Synthetic Benchmarks ===")
    for name in required:
        wav_p = FIXTURES_DIR / name
        mid_p = wav_p.with_suffix(".mid")
        beat_p = wav_p.with_suffix(".beats.txt")
        ok, m = _evaluate_pair(wav_p, mid_p, beat_p, onset_threshold=0.95, beat_threshold=0.88)
        status = "PASS" if ok else "FAIL"
        print(
            f"[{status}] {m['name']}: OnsetF1={m['onset_f1']*100:.2f}% | "
            f"BeatF1={m['beat_f1']*100:.2f}% | CrushedRest={m['crushed_rest_ratio']*100:.2f}% | "
            f"OverSpan={m['excessive_span_ratio']*100:.2f}% | TS={m['detected_ts']} | Key={m['detected_key']}"
        )
        all_passed = all_passed and ok

    # Optional Tier-2 MAESTRO local dataset (never bundled in repo or installer)
    maestro_dir = os.environ.get("MAESTRO_LOCAL_DIR")
    if maestro_dir and Path(maestro_dir).is_dir():
        print("\n=== Tier-2 Local MAESTRO Subset Benchmarks ===")
        wavs = sorted(Path(maestro_dir).rglob("*.wav"))[:3]
        for wav_p in wavs:
            mid_p = wav_p.with_suffix(".midi")
            if not mid_p.is_file():
                mid_p = wav_p.with_suffix(".mid")
            if not mid_p.is_file():
                continue
            ok, m = _evaluate_pair(wav_p, mid_p, None, onset_threshold=0.935, beat_threshold=0.88)
            status = "PASS" if ok else "FAIL"
            print(
                f"[{status}] {m['name']}: OnsetF1={m['onset_f1']*100:.2f}% | "
                f"CrushedRest={m['crushed_rest_ratio']*100:.2f}% | OverSpan={m['excessive_span_ratio']*100:.2f}%"
            )
            all_passed = all_passed and ok

    return 0 if all_passed else 1


if __name__ == "__main__":
    sys.exit(run_benchmarks())
