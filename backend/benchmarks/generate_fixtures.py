"""Generate CC0 synthetic piano WAV + Ground Truth MIDI fixtures for Tier-1 CI regression."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pretty_midi
import scipy.io.wavfile as wavfile

FIXTURES_DIR = Path(__file__).resolve().parent / "synthetic_fixtures"
SR = 44100


def _render_piano_note(
    midi_pitch: int,
    duration_sec: float,
    velocity: int,
    sr: int = SR,
    seed_offset: int = 0,
) -> np.ndarray:
    """Synthesize a clean harmonic piano tone with hammer transient and natural decay."""
    freq = 440.0 * (2.0 ** ((midi_pitch - 69) / 12.0))
    release_sec = 0.08
    total_samples = max(int(0.06 * sr), int((duration_sec + release_sec) * sr))
    t = np.arange(total_samples, dtype=np.float64) / sr

    wave = np.zeros_like(t)
    nyquist = 0.45 * sr
    # Rich harmonic partials with mild piano string inharmonicity (coherent phase for crisp onset)
    for k in range(1, 9):
        fk = freq * k * np.sqrt(1.0 + 0.00012 * (k * k))
        if fk >= nyquist:
            break
        decay_rate = (0.65 + 0.35 * k) * (0.65 + min(1.0, freq / 700.0))
        amp = (1.0 / (k ** 1.25)) * np.exp(-t * decay_rate)
        wave += amp * np.sin(2.0 * np.pi * fk * t)

    # Soft hammer attack envelope (3 ms rise) + release envelope after duration_sec
    attack_len = max(1, int(0.003 * sr))
    env = np.ones_like(t)
    env[:attack_len] = np.linspace(0.0, 1.0, attack_len)

    note_end_idx = min(total_samples, int(duration_sec * sr))
    if note_end_idx < total_samples:
        rel_len = total_samples - note_end_idx
        env[note_end_idx:] = np.exp(-np.linspace(0.0, 5.5, rel_len))

    # Subtle percussive hammer click for crisp onset / beat detection
    click_len = min(total_samples, int(0.008 * sr))
    rng = np.random.default_rng(midi_pitch * 97 + int(duration_sec * 1000) + seed_offset)
    click = rng.normal(0.0, 0.05, size=click_len) * np.exp(-np.linspace(0.0, 6.0, click_len))
    wave[:click_len] += click

    treble_trim = 1.12 if midi_pitch >= 70 else 1.0
    gain = ((velocity / 127.0) ** 1.2) * treble_trim
    return (wave * env * gain * 0.28).astype(np.float32)


def _synthesize_song(
    events: list[tuple[float, float, int, int]],
    pedals: list[tuple[float, float]],
    beats: list[float],
    downbeats: list[float],
    wav_path: Path,
    mid_path: Path,
    initial_tempo: float,
) -> None:
    """Render audio + ground-truth MIDI + beat timestamps metadata."""
    max_t = max([e[1] for e in events] + [p[1] for p in pedals] + beats) + 0.8
    total_samples = int(max_t * SR)
    mix = np.zeros(total_samples, dtype=np.float32)

    pm = pretty_midi.PrettyMIDI(initial_tempo=initial_tempo)
    inst = pretty_midi.Instrument(program=0, name="Acoustic Grand Piano")

    # Pre-compute next onset per pitch so re-striking the same key damps the previous string
    by_pitch_sorted = sorted(enumerate(events), key=lambda kv: (kv[1][2], kv[1][0]))
    next_same_pitch: dict[int, float] = {}
    for pos in range(len(by_pitch_sorted) - 1):
        idx_cur, (on_c, _, p_c, _) = by_pitch_sorted[pos]
        _, (on_n, _, p_n, _) = by_pitch_sorted[pos + 1]
        if p_n == p_c and on_n > on_c:
            next_same_pitch[idx_cur] = on_n

    for idx_ev, (t_on, t_off, pitch, vel) in enumerate(events):
        # Extend acoustic sounding duration when sustain pedal is active at t_off
        sound_off = t_off
        for p_start, p_end in pedals:
            if p_start <= t_off <= p_end:
                sound_off = max(sound_off, p_end)
        if idx_ev in next_same_pitch:
            sound_off = min(sound_off, max(t_on + 0.04, next_same_pitch[idx_ev] - 0.015))

        tone = _render_piano_note(
            pitch,
            max(0.04, sound_off - t_on),
            vel,
            seed_offset=int(t_on * 1000) + idx_ev * 13,
        )
        start_idx = max(0, int(t_on * SR))
        end_idx = min(total_samples, start_idx + len(tone))
        if end_idx > start_idx:
            mix[start_idx:end_idx] += tone[: end_idx - start_idx]

        inst.notes.append(
            pretty_midi.Note(velocity=vel, pitch=pitch, start=t_on, end=t_off)
        )

    for p_start, p_end in pedals:
        inst.control_changes.append(pretty_midi.ControlChange(number=64, value=127, time=p_start))
        inst.control_changes.append(pretty_midi.ControlChange(number=64, value=0, time=p_end))

    pm.instruments.append(inst)
    peak = float(np.max(np.abs(mix))) if len(mix) else 1.0
    if peak > 0.9:
        mix = (mix / peak * 0.85).astype(np.float32)

    wav_path.parent.mkdir(parents=True, exist_ok=True)
    wavfile.write(str(wav_path), SR, mix)
    pm.write(str(mid_path))

    # Write ground truth beat/downbeat sidecar text file for mir_eval.beat
    beat_txt = wav_path.with_suffix(".beats.txt")
    lines = []
    db_set = {round(d, 4) for d in downbeats}
    for b in beats:
        tag = "1" if round(b, 4) in db_set else "2"
        lines.append(f"{b:.6f}\t{tag}")
    beat_txt.write_text("\n".join(lines) + "\n", encoding="utf-8")


def generate_all_fixtures(out_dir: Path = FIXTURES_DIR) -> list[dict[str, Any]]:
    """Generate the 3 deterministic CC0 synthetic piano fixtures."""
    out_dir.mkdir(parents=True, exist_ok=True)
    manifests: list[dict[str, Any]] = []

    # 1. Standard 4/4 Etude (120 BPM -> 0.5 s/beat, 8 measures = 16.0 s)
    events_1: list[tuple[float, float, int, int]] = []
    beats_1 = [round(i * 0.5, 4) for i in range(32)]
    downbeats_1 = [beats_1[i] for i in range(0, 32, 4)]
    lh_prog_1 = [48, 55, 52, 55, 45, 52, 48, 52]  # C3-G3-E3-G3 / A2-E3-C3-E3
    rh_prog_1 = [72, 74, 76, 79, 77, 76, 74, 72]
    for bar in range(8):
        b_start = bar * 2.0
        root = lh_prog_1[bar % len(lh_prog_1)]
        events_1.append((b_start + 0.0, b_start + 0.45, root, 86))
        events_1.append((b_start + 0.5, b_start + 0.95, root + 7, 74))
        events_1.append((b_start + 1.0, b_start + 1.45, root + 4, 76))
        events_1.append((b_start + 1.5, b_start + 1.95, root + 7, 74))
        mel = rh_prog_1[bar % len(rh_prog_1)]
        events_1.append((b_start + 0.0, b_start + 0.90, mel, 98))
        events_1.append((b_start + 1.0, b_start + 1.90, mel + 2, 92))

    _synthesize_song(
        events_1,
        pedals=[],
        beats=beats_1,
        downbeats=downbeats_1,
        wav_path=out_dir / "etude_4_4.wav",
        mid_path=out_dir / "etude_4_4.mid",
        initial_tempo=120.0,
    )
    manifests.append({"name": "etude_4_4", "time_signature": "4/4"})

    # 2. Compound 12/8 Rubato Nocturne with 10th-span LH accompaniment (Eb2-Bb2-G3 = 16 semitones)
    # 6 bars x 4 dotted-quarter beats = 24 beats, expressive rubato around 0.64 s/dotted-quarter (~94 BPM)
    beat_periods_2 = [
        0.62, 0.63, 0.65, 0.67,
        0.64, 0.61, 0.60, 0.62,
        0.63, 0.65, 0.66, 0.64,
        0.61, 0.60, 0.62, 0.64,
        0.65, 0.67, 0.65, 0.63,
        0.61, 0.62, 0.64, 0.66,
    ]
    beats_2 = [0.2]
    for p in beat_periods_2[:-1]:
        beats_2.append(round(beats_2[-1] + p, 4))
    downbeats_2 = [beats_2[i] for i in range(0, len(beats_2), 4)]
    events_2: list[tuple[float, float, int, int]] = []
    pedals_2: list[tuple[float, float]] = []
    rh_notes_2 = [70, 79, 77, 79, 77, 75, 72, 79, 75, 70, 79, 75, 74, 72, 70, 75, 74, 72, 70, 67, 68, 70, 72, 75]
    bar_harmonies = [
        [39, 46, 55],  # Eb2-Bb2-G3 (span 16)
        [44, 51, 60],  # Ab2-Eb3-C4 (span 16)
        [46, 53, 58],  # Bb2-F3-Bb3
        [39, 46, 55],  # Eb2-Bb2-G3 (span 16)
        [36, 43, 51],  # C2-G2-Eb3
        [39, 46, 55],  # Eb2-Bb2-G3 (span 16)
    ]
    for k, b_t in enumerate(beats_2):
        dt = beat_periods_2[k]
        sub = dt / 3.0
        bar_idx = k // 4
        lh_tri = bar_harmonies[bar_idx % len(bar_harmonies)]
        for s_idx, pitch in enumerate(lh_tri):
            t_on = b_t + s_idx * sub
            if k % 4 == 0 and s_idx == 0:
                vel = 84
            elif s_idx == 0:
                vel = 72
            else:
                # Pianissimo interior eighth accompaniment preserves beat-head tactus & R_{3/2}
                vel = 42
            events_2.append((t_on, t_on + sub * 0.85, pitch, vel))
        # Cantabile RH melody + subtle harmonic third/sixth support on every dotted-quarter beat
        mel_pitch = rh_notes_2[k % len(rh_notes_2)]
        inner_support = mel_pitch - (4 if k % 2 == 0 else 5)
        events_2.append((b_t, b_t + dt * 0.88, inner_support, 82 if k % 4 == 0 else 76))
        events_2.append((b_t, b_t + dt * 0.88, mel_pitch, 112 if k % 4 == 0 else 104))
        if k % 4 == 0:
            bar_span = sum(beat_periods_2[k : k + 4])
            pedals_2.append((b_t + 0.04, b_t + bar_span - 0.08))

    _synthesize_song(
        events_2,
        pedals=pedals_2,
        beats=beats_2,
        downbeats=downbeats_2,
        wav_path=out_dir / "nocturne_12_8_rubato.wav",
        mid_path=out_dir / "nocturne_12_8_rubato.mid",
        initial_tempo=94.0,
    )
    manifests.append({"name": "nocturne_12_8_rubato", "time_signature": "12/8"})

    # 3. Grace notes + Sustain pedal phrase (4/4 at 90 BPM -> 0.6667 s/beat, 6 bars)
    beat_dur_3 = 60.0 / 90.0
    beats_3 = [round(0.2 + i * beat_dur_3, 4) for i in range(24)]
    downbeats_3 = [beats_3[i] for i in range(0, 24, 4)]
    events_3: list[tuple[float, float, int, int]] = []
    pedals_3: list[tuple[float, float]] = []
    lh_pattern_3 = [48, 55, 60, 52]  # C3 - G3 - C4 - E3 broken chord under bar pedal
    rh_pattern_3 = [76, 74, 72, 79, 77, 76, 74, 72]
    for k, b_t in enumerate(beats_3):
        lh_pitch = lh_pattern_3[k % 4]
        events_3.append((b_t, b_t + beat_dur_3 * 0.82, lh_pitch, 82 if k % 4 == 0 else 72))
        if k % 4 == 2:
            # Rapid grace note (55 ms before beat, quiet vel=62) preceding principal note (vel=102)
            grace_on = b_t - 0.055
            events_3.append((grace_on, grace_on + 0.050, 77, 62))
            events_3.append((b_t, b_t + beat_dur_3 * 0.85, 76, 102))
        else:
            events_3.append((b_t, b_t + beat_dur_3 * 0.82, rh_pattern_3[k % len(rh_pattern_3)], 94))
        if k % 4 == 0:
            pedals_3.append((b_t + 0.04, b_t + beat_dur_3 * 3.7))

    _synthesize_song(
        events_3,
        pedals=pedals_3,
        beats=beats_3,
        downbeats=downbeats_3,
        wav_path=out_dir / "grace_pedal.wav",
        mid_path=out_dir / "grace_pedal.mid",
        initial_tempo=90.0,
    )
    manifests.append({"name": "grace_pedal", "time_signature": "4/4"})

    return manifests


if __name__ == "__main__":
    items = generate_all_fixtures()
    print(f"Generated {len(items)} CC0 synthetic fixtures in {FIXTURES_DIR}")
