"""Step 5: Build dual-staff MusicXML (and split-hand MIDI) via music21 / pretty_midi."""

from __future__ import annotations

import io
import math
from collections import defaultdict
from fractions import Fraction
from typing import Any, Callable, Optional

import music21
from music21 import articulations, chord, clef, dynamics, expressions, key, meter, note, pitch, stream, tempo, tie
from music21.musicxml import m21ToXml
import pretty_midi


COMPOUND_METERS = {"6/8", "9/8", "12/8"}
_SPELLING_CACHE: dict[tuple[Any, ...], dict[str, tuple[str, int]]] = {}


def parse_time_signature(ts_str: str) -> tuple[int, int, float]:
    """Return (numerator, denominator, measure_quarter_length) from a time signature string."""
    try:
        num_s, den_s = ts_str.strip().split("/")
        num = int(num_s)
        den = int(den_s)
        bar_ql = num * (4.0 / den)
        if bar_ql <= 0:
            raise ValueError
        return num, den, bar_ql
    except Exception:
        return 4, 4, 4.0


def format_key_name(k_obj: key.Key) -> str:
    """Format a music21 Key object into UI-friendly string such as 'Eb Major' or 'C Minor'."""
    tonic_name = k_obj.tonic.name.replace("-", "b")
    mode_name = k_obj.mode.capitalize() if k_obj.mode else "Major"
    return f"{tonic_name} {mode_name}"


def parse_key_string(key_str: str) -> key.Key:
    """Parse strings like 'Eb Major', 'C# Minor', 'F# major' into music21.key.Key."""
    cleaned = key_str.strip()
    parts = cleaned.split()
    tonic_part = parts[0] if parts else "C"
    mode_part = parts[1].lower() if len(parts) > 1 else "major"
    # Convert ASCII flat 'b' to music21 '-' (e.g., Eb -> E-, Bb -> B-, while leaving B alone)
    if len(tonic_part) >= 2 and tonic_part[1] == "b":
        tonic_part = tonic_part[0] + "-" + tonic_part[2:]
    return key.Key(tonic_part, mode_part)


_ENHARMONIC_KEY_SIMPLIFY: dict[tuple[str, str], tuple[str, str]] = {
    ("C#", "major"): ("D-", "major"),
    ("A#", "minor"): ("B-", "minor"),
    ("C-", "major"): ("B", "major"),
    ("A-", "minor"): ("G#", "minor"),
    ("D#", "minor"): ("E-", "minor"),
}


def _normalize_enharmonic_key(k_obj: key.Key) -> key.Key:
    """Replace 7-sharp / 7-flat / awkward enharmonic keys with standard piano equivalents."""
    tonic_name = str(k_obj.tonic.name)
    mode_name = str(k_obj.mode or "major").lower()
    mapped = _ENHARMONIC_KEY_SIMPLIFY.get((tonic_name, mode_name))
    if mapped is not None:
        return key.Key(mapped[0], mapped[1])
    return k_obj


def estimate_key_signature(notes: list[dict[str, Any]]) -> str:
    """Estimate global key signature via weighted Krumhansl-Schmuckler with diatonic fit tie-break."""
    active = [n for n in notes if not n.get("deleted", False)]
    if not active:
        return "C Major"
    s = stream.Stream()
    pc_weights: dict[int, float] = defaultdict(float)
    for item in active:
        midi_val = int(item["midi"])
        raw_dur = item.get("duration_ql")
        dur = max(0.25, 0.5 if raw_dur is None else float(raw_dur))
        raw_vel = item.get("velocity")
        vel = 64 if raw_vel is None else int(raw_vel)
        vel_weight = max(0.4, min(1.4, 0.6 + 0.8 * (vel / 100.0)))
        bass_weight = 1.25 if midi_val < 55 else 1.0
        weighted_dur = round(max(0.25, dur * vel_weight * bass_weight), 3)
        pc_weights[midi_val % 12] += weighted_dur
        n_obj = note.Note(midi_val)
        n_obj.duration = music21.duration.Duration(weighted_dur)
        s.append(n_obj)
    total_w = max(1e-6, sum(pc_weights.values()))
    try:
        estimated = s.analyze("key")
        if isinstance(estimated, key.Key):
            top_corr = float(getattr(estimated, "correlationCoefficient", 0.0) or 0.0)
            candidates: list[tuple[key.Key, float]] = [(_normalize_enharmonic_key(estimated), top_corr)]
            for alt in getattr(estimated, "alternateInterpretations", [])[:6]:
                if isinstance(alt, key.Key):
                    alt_corr = float(getattr(alt, "correlationCoefficient", 0.0) or 0.0)
                    if top_corr - alt_corr <= 0.035:
                        candidates.append((_normalize_enharmonic_key(alt), alt_corr))

            def _cand_score(pair: tuple[key.Key, float]) -> tuple[float, float]:
                cand, corr = pair
                d_pcs = set(_build_key_diatonic_map(cand).keys())
                fit_ratio = sum(w for pc, w in pc_weights.items() if pc in d_pcs) / total_w
                return (round(fit_ratio, 3), corr - 0.004 * abs(int(cand.sharps)))

            best, _ = max(candidates, key=_cand_score)
            return format_key_name(best)
    except Exception:
        pass
    return "C Major"


def _snap_to_grid(val: float, grid_ql: float) -> float:
    return round(val / grid_ql) * grid_ql


_NATURAL_PC_BY_STEP: dict[str, int] = {"C": 0, "D": 2, "E": 4, "F": 5, "G": 7, "A": 9, "B": 11}
_WHITE_STEP_BY_PC: dict[int, str] = {v: k for k, v in _NATURAL_PC_BY_STEP.items()}
_OCT4_MIDI_BY_STEP: dict[str, int] = {"C": 60, "D": 62, "E": 64, "F": 65, "G": 67, "A": 69, "B": 71}
_FLAT_CHROMATIC_BY_PC: dict[int, tuple[str, int]] = {
    1: ("D", -1),
    3: ("E", -1),
    6: ("G", -1),
    8: ("A", -1),
    10: ("B", -1),
}
_SHARP_CHROMATIC_BY_PC: dict[int, tuple[str, int]] = {
    1: ("C", 1),
    3: ("D", 1),
    6: ("F", 1),
    8: ("G", 1),
    10: ("A", 1),
}


def _build_key_diatonic_map(key_obj: key.Key) -> dict[int, tuple[str, int]]:
    """Map pitch-class 0..11 of key_obj's key signature to (step, alter)."""
    step_alters: dict[str, int] = {s: 0 for s in _NATURAL_PC_BY_STEP}
    for alt_pitch in key_obj.alteredPitches:
        if alt_pitch.step in step_alters and alt_pitch.alter is not None:
            step_alters[alt_pitch.step] = int(round(float(alt_pitch.alter)))
    pc_map: dict[int, tuple[str, int]] = {}
    for step, alter in step_alters.items():
        pc = (_NATURAL_PC_BY_STEP[step] + alter) % 12
        pc_map.setdefault(pc, (step, alter))
    return pc_map


def _pitch_from_step_alter(midi_val: int, step: str, alter: int) -> pitch.Pitch:
    m_int = max(21, min(108, int(midi_val)))
    base_oct4 = _OCT4_MIDI_BY_STEP[step]
    octave = int(round((m_int - alter - base_oct4) / 12.0)) + 4
    p = pitch.Pitch()
    p.step = step
    p.octave = octave
    p.accidental = pitch.Accidental(alter) if alter != 0 else None
    return p


def _spell_pitch_for_key(
    midi_val: int,
    key_obj: Optional[key.Key],
    diatonic_map: Optional[dict[int, tuple[str, int]]] = None,
    spell_override: Optional[tuple[str, int]] = None,
) -> pitch.Pitch:
    """Spell a MIDI note to match key_obj without attaching redundant Acc('natural') on white keys.

    Note: music21.note.Note(int_midi) attaches an explicit Accidental('natural') to white keys
    and defaults black keys to sharps regardless of key signature, causing spurious naturals from
    measure 2 onward and sharp-vs-natural clashes in flat keys. Constructing explicit step/octave
    pitches with accidental=None for natural notes keeps MusicXML engraving clean.
    """
    m_int = max(21, min(108, int(midi_val)))
    if spell_override is not None:
        return _pitch_from_step_alter(m_int, spell_override[0], spell_override[1])

    pc = m_int % 12
    if key_obj is not None:
        dmap = diatonic_map if diatonic_map is not None else _build_key_diatonic_map(key_obj)
        if pc in dmap:
            step, alter = dmap[pc]
        elif pc in _WHITE_STEP_BY_PC:
            step, alter = _WHITE_STEP_BY_PC[pc], 0
        else:
            cmap = _FLAT_CHROMATIC_BY_PC if key_obj.sharps < 0 else _SHARP_CHROMATIC_BY_PC
            step, alter = cmap[pc]
    else:
        if pc in _WHITE_STEP_BY_PC:
            step, alter = _WHITE_STEP_BY_PC[pc], 0
        else:
            step, alter = _SHARP_CHROMATIC_BY_PC[pc]

    return _pitch_from_step_alter(m_int, step, alter)


def _prune_key_aware_chromatic_bleed(
    active_notes: list[dict[str, Any]],
    notes_metadata: list[dict[str, Any]],
    diatonic_map: dict[int, tuple[str, int]],
    grid_ql: float,
    simplicity_mode: str = "standard",
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Suppress residual chromatic semitone bleed and ultra-weak phantom non-diatonic noise."""
    if not active_notes:
        return active_notes, notes_metadata

    dropped: set[int] = set()
    n_count = len(active_notes)
    sim_ql_tol = max(0.25, grid_ql * 1.05)

    # Measure global pitch-class frequency to distinguish genuine modulations from rare ghost noise
    pc_counts: dict[int, int] = defaultdict(int)
    for n in active_notes:
        pc_counts[int(n["midi"]) % 12] += 1

    for i in range(n_count):
        c = active_notes[i]
        if c.get("user_edited") or c.get("keep_grace") or c.get("is_user_added") or c.get("velocity") is None:
            continue
        c_midi = int(c["midi"])
        c_pc = c_midi % 12
        if c_pc in diatonic_map:
            continue

        c_vel = int(c["velocity"])
        c_on = float(c["t_on"])
        c_dur_sec = max(0.0, float(c["t_off"]) - c_on)
        c_qon = max(0.0, _snap_to_grid(float(c["onset_ql"]), grid_ql))
        pc_share = pc_counts[c_pc] / max(1, n_count)

        # Case C: ultra-rare soft non-diatonic noise (e.g., bass sustain resonance / pedal ghost)
        if n_count >= 24 and pc_share < 0.015:
            weak_vel_cap = 48 if simplicity_mode == "simplified" else 39
            if c_vel <= weak_vel_cap:
                dropped.add(i)
                continue

        is_bleed = False
        for j in range(n_count):
            if i == j or j in dropped:
                continue
            d = active_notes[j]
            d_midi = int(d["midi"])
            if abs(d_midi - c_midi) != 1 or (d_midi % 12) not in diatonic_map:
                continue

            d_vel = 64 if d.get("velocity") is None else int(d["velocity"])
            d_on = float(d["t_on"])
            d_dur_sec = max(0.0, float(d["t_off"]) - d_on)
            d_qon = max(0.0, _snap_to_grid(float(d["onset_ql"]), grid_ql))

            # Case A: simultaneous semitone bleed quantized onto same chord/onset
            if abs(c_qon - d_qon) <= sim_ql_tol and abs(c_on - d_on) <= 0.065:
                if c_vel <= d_vel * 0.88 or (
                    c_vel <= d_vel and c_vel < 72 and c_dur_sec < d_dur_sec * 0.72
                ):
                    is_bleed = True
                    break

            # Case B: ultra-short chromatic glitch immediately adjacent to a louder diatonic note
            if c_dur_sec <= 0.085 and abs(c_on - d_on) <= 0.085 and c_vel <= d_vel * 0.72:
                is_bleed = True
                break

            # Case D: soft semitone resonance overlapping a louder diatonic neighbor
            if abs(c_on - d_on) <= 0.14 and c_vel <= min(52, int(d_vel * 0.65)):
                is_bleed = True
                break

        if is_bleed:
            dropped.add(i)

    if not dropped:
        return active_notes, notes_metadata
    kept_notes = [n for idx, n in enumerate(active_notes) if idx not in dropped]
    kept_meta = [m for idx, m in enumerate(notes_metadata) if idx not in dropped]
    return kept_notes, kept_meta


def _compute_contextual_spellings(
    active_notes: list[dict[str, Any]],
    key_obj: key.Key,
    diatonic_map: dict[int, tuple[str, int]],
    bar_ql: float,
    grid_ql: float,
) -> dict[str, tuple[str, int]]:
    """Choose enharmonic spellings (PS13-inspired) minimizing barwise step collisions and naturals."""
    spellings: dict[str, tuple[str, int]] = {}
    bar_groups: dict[tuple[str, int], list[dict[str, Any]]] = defaultdict(list)

    for n in active_notes:
        nid = str(n["id"])
        hand = str(n.get("hand", "right"))
        q_on = max(0.0, _snap_to_grid(float(n["onset_ql"]), grid_ql))
        m_num = int(q_on // bar_ql) + 1
        bar_groups[(hand, m_num)].append(
            {
                "id": nid,
                "midi": int(n["midi"]),
                "q_on": round(q_on, 6),
            }
        )

    sharps_count = int(key_obj.sharps)

    for group_notes in bar_groups.values():
        # First lock all diatonic and natural white-key notes inside the measure
        fixed_entries: list[tuple[int, float, str, int]] = []
        chrom_by_pc: dict[int, list[dict[str, Any]]] = defaultdict(list)
        for entry in group_notes:
            m_val = max(21, min(108, entry["midi"]))
            pc = m_val % 12
            if pc in diatonic_map:
                step, alter = diatonic_map[pc]
                spellings[entry["id"]] = (step, alter)
                oct_val = _pitch_from_step_alter(m_val, step, alter).octave
                fixed_entries.append((m_val, entry["q_on"], step, oct_val))
            elif pc in _WHITE_STEP_BY_PC:
                step, alter = _WHITE_STEP_BY_PC[pc], 0
                spellings[entry["id"]] = (step, alter)
                oct_val = _pitch_from_step_alter(m_val, step, alter).octave
                fixed_entries.append((m_val, entry["q_on"], step, oct_val))
            else:
                chrom_by_pc[pc].append(entry)

        # Score sharp vs flat once per pitch class in the bar so octaves stay consistent (never A#2 + Bb3)
        for pc, pc_entries in chrom_by_pc.items():
            s_cand = _SHARP_CHROMATIC_BY_PC[pc]
            f_cand = _FLAT_CHROMATIC_BY_PC[pc]

            def _score_candidate(cand: tuple[str, int], is_flat: bool) -> float:
                c_step, c_alter = cand
                sc = 0.0
                for entry in pc_entries:
                    m_val = max(21, min(108, entry["midi"]))
                    c_oct = _pitch_from_step_alter(m_val, c_step, c_alter).octave
                    seen_bar_oct: set[int] = set()
                    seen_other_oct: set[int] = set()
                    for o_midi, o_qon, o_step, o_oct in fixed_entries:
                        if o_step != c_step or (o_midi % 12) == pc:
                            continue
                        if abs(o_qon - entry["q_on"]) <= 0.05:
                            sc -= 7.0
                        elif o_oct == c_oct:
                            if o_midi not in seen_bar_oct:
                                seen_bar_oct.add(o_midi)
                                sc -= 3.5
                        elif o_midi not in seen_other_oct:
                            seen_other_oct.add(o_midi)
                            sc -= 1.2

                # Key-signature & classical tonal bias (e.g., C Major prefers Bb, Eb, F#, C#, G#)
                if sharps_count <= -2:
                    sc += 5.0 if is_flat else 0.0
                elif sharps_count == -1:
                    if pc == 6:
                        sc += 1.0 if not is_flat else 0.0
                    else:
                        sc += 3.5 if is_flat else 0.0
                elif sharps_count == 0:
                    if pc == 6:
                        sc += 4.0 if not is_flat else 0.0
                    elif pc == 10:
                        sc += 3.5 if is_flat else 0.0
                    elif pc == 3:
                        sc += 1.5 if is_flat else 0.0
                    elif pc in (1, 8):
                        sc += 1.5 if not is_flat else 0.0
                elif sharps_count == 1:
                    if pc == 10:
                        sc += 1.5 if is_flat else 0.0
                    else:
                        sc += 2.5 if not is_flat else 0.0
                else:
                    sc += 4.5 if not is_flat else 0.0

                return sc

            best = f_cand if _score_candidate(f_cand, True) > _score_candidate(s_cand, False) else s_cand
            for entry in pc_entries:
                m_val = max(21, min(108, entry["midi"]))
                spellings[entry["id"]] = best
                b_oct = _pitch_from_step_alter(m_val, best[0], best[1]).octave
                fixed_entries.append((m_val, entry["q_on"], best[0], b_oct))

    return spellings


def _to_exact_ql(val: float) -> float | Fraction:
    """Convert quarterLength float to exact Fraction when on triplet (1/3, 1/6) grid, else clean float."""
    n24 = round(float(val) * 24.0)
    if abs(float(val) * 24.0 - n24) <= 1e-3 and (n24 % 3 != 0):
        return Fraction(max(1, n24), 24)
    return round(float(val), 6)


def _make_note_or_chord(
    pitches: list[int],
    dur_ql: float,
    tie_type: Optional[str] = None,
    key_obj: Optional[key.Key] = None,
    diatonic_map: Optional[dict[int, tuple[str, int]]] = None,
    spell_overrides: Optional[dict[int, tuple[str, int]]] = None,
    stem_direction: Optional[str] = None,
    is_staccato: bool = False,
) -> note.NotRest:
    unique_pitches = sorted(set(pitches))
    spelled = [
        _spell_pitch_for_key(
            p,
            key_obj,
            diatonic_map,
            spell_override=spell_overrides.get(p) if spell_overrides else None,
        )
        for p in unique_pitches
    ]
    if len(spelled) == 1:
        el: note.NotRest = note.Note(spelled[0])
    else:
        el = chord.Chord(spelled)
    el.duration = music21.duration.Duration(_to_exact_ql(dur_ql))
    if tie_type is not None:
        el.tie = tie.Tie(tie_type)
    if stem_direction in {"up", "down"}:
        el.stemDirection = stem_direction
    if is_staccato and tie_type is None:
        el.articulations.append(articulations.Staccato())
    return el


def _decompose_clean_duration(dur_ql: float, grid_ql: float) -> float:
    """Snap duration to a clean multiple of grid_ql >= grid_ql."""
    snapped = max(grid_ql, _snap_to_grid(dur_ql, grid_ql))
    return round(snapped, 6)


def _fill_measure_rests(
    m: stream.Stream,
    bar_ql: float,
    occupied_spans: list[tuple[float, float]],
) -> None:
    """Insert exact rests into uncovered gaps inside a single measure or voice."""
    if not occupied_spans:
        r = note.Rest()
        r.duration = music21.duration.Duration(_to_exact_ql(bar_ql))
        m.insert(0.0, r)
        return

    # Merge overlapping spans within the measure
    sorted_spans = sorted(occupied_spans, key=lambda x: (x[0], x[1]))
    merged: list[list[float]] = []
    for s, e in sorted_spans:
        s = max(0.0, min(bar_ql, s))
        e = max(s, min(bar_ql, e))
        if e - s <= 1e-5:
            continue
        if not merged or s > merged[-1][1] + 1e-5:
            merged.append([s, e])
        else:
            merged[-1][1] = max(merged[-1][1], e)

    cursor = 0.0
    for s, e in merged:
        if s - cursor > 1e-3:
            gap = s - cursor
            r = note.Rest()
            r.duration = music21.duration.Duration(_to_exact_ql(gap))
            m.insert(_to_exact_ql(cursor), r)
        cursor = max(cursor, e)

    if bar_ql - cursor > 1e-3:
        gap = bar_ql - cursor
        r = note.Rest()
        r.duration = music21.duration.Duration(_to_exact_ql(gap))
        m.insert(_to_exact_ql(cursor), r)


def _velocity_to_dynamic_mark(vel: float) -> str:
    if vel < 34:
        return "pp"
    if vel < 50:
        return "p"
    if vel < 66:
        return "mp"
    if vel < 84:
        return "mf"
    if vel < 102:
        return "f"
    return "ff"


def _detect_triplet_beats(
    raw_items: list[tuple[str, float]],
    time_signature: str,
    simplicity_mode: str,
) -> set[tuple[str, int]]:
    """Identify (hand, beat_index) beats whose interior onsets clearly align to 1/3 triplet subdivisions."""
    if simplicity_mode == "simplified" or time_signature in COMPOUND_METERS:
        return set()
    fracs_by_beat: dict[tuple[str, int], list[float]] = defaultdict(list)
    for hand, q_raw in raw_items:
        b_idx = int(math.floor(max(0.0, q_raw) + 1e-6))
        frac = max(0.0, q_raw) - b_idx
        if 0.14 <= frac <= 0.86:
            fracs_by_beat[(hand, b_idx)].append(frac)

    triplet_beats: set[tuple[str, int]] = set()
    for key_hb, fracs in fracs_by_beat.items():
        has_first_third = any(abs(f - (1.0 / 3.0)) <= 0.068 for f in fracs)
        has_second_third = any(abs(f - (2.0 / 3.0)) <= 0.068 for f in fracs)
        if not (has_first_third and has_second_third):
            continue
        t_err = sum(min(abs(f - 1.0 / 3.0), abs(f - 2.0 / 3.0)) for f in fracs) / len(fracs)
        s_err = sum(min(abs(f - 0.25), abs(f - 0.50), abs(f - 0.75)) for f in fracs) / len(fracs)
        if t_err <= 0.052 and t_err < 0.58 * max(s_err, 1e-4):
            triplet_beats.add(key_hb)
    return triplet_beats


def _populate_hand_part(
    part: stream.Part,
    hand_notes: list[dict[str, Any]],
    total_measures: int,
    bar_ql: float,
    grid_ql: float,
    ts_str: str,
    key_obj: key.Key,
    clef_obj: clef.Clef,
    average_bpm: float,
    is_treble: bool,
    simplicity_mode: str,
    pedal_intervals_ql: list[tuple[float, float]],
    section_keys_by_measure: Optional[dict[int, key.Key]] = None,
) -> None:
    """Populate a treble or bass Part by measure, supporting 2-voice polyphony, dynamics, and articulations."""
    measures: dict[int, stream.Measure] = {}
    diatonic_map = _build_key_diatonic_map(key_obj)

    for m_idx in range(1, total_measures + 1):
        m = stream.Measure(number=m_idx)
        if m_idx == 1:
            m.insert(0.0, clef_obj)
            m.insert(0.0, key.Key(key_obj.tonic, key_obj.mode))
            m.insert(0.0, meter.TimeSignature(ts_str))
            if is_treble:
                referent = 1.5 if ts_str in COMPOUND_METERS else 1.0
                mm = tempo.MetronomeMark(number=round(average_bpm, 1), referent=referent)
                m.insert(0.0, mm)
        elif section_keys_by_measure and m_idx in section_keys_by_measure:
            mod_k = section_keys_by_measure[m_idx]
            m.insert(0.0, key.Key(mod_k.tonic, mod_k.mode))
        measures[m_idx] = m

    regular = [n for n in hand_notes if not n.get("is_grace", False)]
    graces = [n for n in hand_notes if n.get("is_grace", False)]

    # Group notes by (snapped_onset, snapped_duration) so simultaneous notes with
    # disparate durations (e.g. held melody + short accompaniment) can split into Voice 1 / Voice 2.
    by_onset_all: dict[float, list[dict[str, Any]]] = defaultdict(list)
    for item in regular:
        q_on = max(0.0, float(item["onset_ql"]))
        q_dur = max(0.125, float(item["duration_ql"]))
        if simplicity_mode == "simplified":
            q_on = max(0.0, _snap_to_grid(q_on, grid_ql))
            q_dur = max(0.5, _snap_to_grid(q_dur, 0.5))
        entry = dict(item)
        entry["_q_on"] = round(q_on, 6)
        entry["_q_dur"] = round(q_dur, 6)
        by_onset_all[entry["_q_on"]].append(entry)

    chord_events: list[dict[str, Any]] = []
    sorted_onsets = sorted(by_onset_all.keys())
    for idx, q_on in enumerate(sorted_onsets):
        group = sorted(by_onset_all[q_on], key=lambda g: int(g["midi"]))
        next_on = sorted_onsets[idx + 1] if idx + 1 < len(sorted_onsets) else float("inf")
        min_d = min(g["_q_dur"] for g in group)
        max_d = max(g["_q_dur"] for g in group)

        # Split simultaneous chord into 2 sub-groups ONLY when duration disparity crosses the next onset
        if (
            simplicity_mode != "simplified"
            and len(group) >= 2
            and max_d - min_d >= max(0.5, 2.0 * grid_ql) - 1e-4
            and q_on + min_d - 1e-4 <= next_on < q_on + max_d - 1e-4
        ):
            mid_thresh = 0.5 * (min_d + max_d)
            short_g = [g for g in group if g["_q_dur"] <= mid_thresh]
            long_g = [g for g in group if g["_q_dur"] > mid_thresh]
            subgroups = [sg for sg in (long_g, short_g) if sg]
        else:
            subgroups = [group]

        for sg in subgroups:
            pitches = [int(g["midi"]) for g in sg]
            spell_overrides = {
                int(g["midi"]): g["_spell_override"]
                for g in sg
                if g.get("_spell_override") is not None
            }
            raw_dur = max(g["_q_dur"] for g in sg)
            mean_vel = sum(float(g.get("velocity", 72) or 72) for g in sg) / len(sg)
            is_staccato = all(bool(g.get("_is_staccato", False)) for g in sg)
            chord_events.append(
                {
                    "q_on": q_on,
                    "raw_dur": raw_dur,
                    "pitches": pitches,
                    "mean_pitch": sum(pitches) / len(pitches),
                    "spell_overrides": spell_overrides,
                    "velocity": mean_vel,
                    "is_staccato": is_staccato,
                }
            )

    # Slice events across barlines first, then decide per-measure 1-voice vs 2-voice layout
    measure_segments: dict[int, list[dict[str, Any]]] = defaultdict(list)
    for ev in chord_events:
        remaining = float(ev["raw_dur"])
        cursor_ql = float(ev["q_on"])
        segs: list[tuple[int, float, float]] = []
        while remaining > 1e-4:
            m_num = int(cursor_ql // bar_ql) + 1
            if m_num > total_measures:
                break
            offset_in_m = round(cursor_ql - (m_num - 1) * bar_ql, 6)
            room_in_m = round(bar_ql - offset_in_m, 6)
            seg_dur = min(remaining, room_in_m)
            if seg_dur < min(grid_ql, 1.0 / 3.0) - 1e-3:
                break
            segs.append((m_num, offset_in_m, round(seg_dur, 6)))
            cursor_ql = round(cursor_ql + seg_dur, 6)
            remaining = round(remaining - seg_dur, 6)

        for seg_idx, (m_num, offset_in_m, seg_dur) in enumerate(segs):
            if len(segs) == 1:
                t_type = None
            elif seg_idx == 0:
                t_type = "start"
            elif seg_idx == len(segs) - 1:
                t_type = "stop"
            else:
                t_type = "continue"
            measure_segments[m_num].append(
                {
                    "offset": offset_in_m,
                    "dur": seg_dur,
                    "pitches": ev["pitches"],
                    "mean_pitch": ev["mean_pitch"],
                    "tie_type": t_type,
                    "spell_overrides": ev["spell_overrides"],
                    "velocity": ev["velocity"],
                    "is_staccato": ev["is_staccato"] and len(segs) == 1,
                }
            )

    def _clamp_and_insert_voice_stream(
        target_stream: stream.Stream,
        segs: list[dict[str, Any]],
        stem_dir: Optional[str],
        m_key_obj: key.Key,
        m_diatonic_map: dict[int, tuple[str, int]],
    ) -> list[tuple[float, float]]:
        if not segs:
            return []
        ordered = sorted(segs, key=lambda x: (x["offset"], -x["mean_pitch"]))
        # Merge any segments that land on the exact same offset within the same voice
        deduped: list[dict[str, Any]] = []
        for s in ordered:
            if deduped and abs(s["offset"] - deduped[-1]["offset"]) <= 1e-4:
                prev = deduped[-1]
                prev["pitches"] = sorted(set(prev["pitches"] + s["pitches"]))
                prev["mean_pitch"] = sum(prev["pitches"]) / len(prev["pitches"])
                prev["dur"] = max(prev["dur"], s["dur"])
                prev["spell_overrides"] = {**prev["spell_overrides"], **s["spell_overrides"]}
            else:
                deduped.append(dict(s))

        spans: list[tuple[float, float]] = []
        for i, s in enumerate(deduped):
            off = float(s["offset"])
            dur = float(s["dur"])
            if i + 1 < len(deduped):
                nxt_off = float(deduped[i + 1]["offset"])
                if nxt_off < off + dur - 1e-4:
                    dur = max(min(grid_ql, 1.0 / 3.0), round(nxt_off - off, 6))
                elif 0.0 < (nxt_off - (off + dur)) <= grid_ql and grid_ql <= 0.25:
                    dur = round(nxt_off - off, 6)
            el = _make_note_or_chord(
                s["pitches"],
                dur,
                tie_type=s["tie_type"],
                key_obj=m_key_obj,
                diatonic_map=m_diatonic_map,
                spell_overrides=s["spell_overrides"],
                stem_direction=stem_dir,
                is_staccato=bool(s.get("is_staccato", False)),
            )
            target_stream.insert(_to_exact_ql(off), el)
            spans.append((off, off + dur))
        return spans

    active_key_obj = key_obj
    active_diatonic_map = diatonic_map
    last_dynamic_mark: Optional[str] = None
    last_dynamic_measure = -99

    for m_idx in range(1, total_measures + 1):
        if section_keys_by_measure and m_idx in section_keys_by_measure:
            active_key_obj = section_keys_by_measure[m_idx]
            active_diatonic_map = _build_key_diatonic_map(active_key_obj)

        m_segs = sorted(
            measure_segments.get(m_idx, []),
            key=lambda x: (x["offset"], -x["dur"], -x["mean_pitch"]),
        )
        # Emit dynamic marking on treble staff when dynamic changes meaningfully
        if is_treble and m_segs:
            avg_v = sum(float(s["velocity"]) for s in m_segs) / len(m_segs)
            dyn_mark = _velocity_to_dynamic_mark(avg_v)
            if last_dynamic_mark is None or (
                dyn_mark != last_dynamic_mark and (m_idx - last_dynamic_measure >= 2)
            ):
                first_off = min(float(s["offset"]) for s in m_segs)
                measures[m_idx].insert(_to_exact_ql(first_off), dynamics.Dynamic(dyn_mark))
                last_dynamic_mark = dyn_mark
                last_dynamic_measure = m_idx

        # Detect if this measure genuinely benefits from 2-voice polyphony:
        # a held note (>= max(0.75, 2*grid_ql)) overlaps a distinct onset at >= 2 semitones distance
        has_poly_overlap = False
        if simplicity_mode != "simplified" and len(m_segs) >= 2:
            for i, sa in enumerate(m_segs):
                a_start = float(sa["offset"])
                a_end = a_start + float(sa["dur"])
                if float(sa["dur"]) < max(0.75, 2.0 * grid_ql) - 1e-4:
                    continue
                for j, sb in enumerate(m_segs):
                    if i == j:
                        continue
                    b_start = float(sb["offset"])
                    if (
                        abs(b_start - a_start) <= 1e-4
                        or (a_start + 1e-3 < b_start < a_end - max(grid_ql, 0.25) + 1e-3)
                    ) and abs(float(sa["mean_pitch"]) - float(sb["mean_pitch"])) >= 2.0:
                        has_poly_overlap = True
                        break
                if has_poly_overlap:
                    break

        if not has_poly_overlap:
            spans = _clamp_and_insert_voice_stream(
                measures[m_idx],
                m_segs,
                stem_dir=None,
                m_key_obj=active_key_obj,
                m_diatonic_map=active_diatonic_map,
            )
            _fill_measure_rests(measures[m_idx], bar_ql, spans)
        else:
            v1_segs: list[dict[str, Any]] = []
            v2_segs: list[dict[str, Any]] = []
            median_p = sorted(float(s["mean_pitch"]) for s in m_segs)[len(m_segs) // 2]
            for s in m_segs:
                off = float(s["offset"])
                mp = float(s["mean_pitch"])
                v1_busy = bool(v1_segs and float(v1_segs[-1]["offset"]) + float(v1_segs[-1]["dur"]) > off + 1e-3)
                v2_busy = bool(v2_segs and float(v2_segs[-1]["offset"]) + float(v2_segs[-1]["dur"]) > off + 1e-3)
                if v1_busy and not v2_busy:
                    if mp > float(v1_segs[-1]["mean_pitch"]) + 1.0:
                        moved = v1_segs.pop()
                        v2_segs.append(moved)
                        v1_segs.append(s)
                    else:
                        v2_segs.append(s)
                elif v2_busy and not v1_busy:
                    if mp < float(v2_segs[-1]["mean_pitch"]) - 1.0:
                        moved = v2_segs.pop()
                        v1_segs.append(moved)
                        v2_segs.append(s)
                    else:
                        v1_segs.append(s)
                else:
                    if mp >= median_p:
                        v1_segs.append(s)
                    else:
                        v2_segs.append(s)

            if not v1_segs or not v2_segs:
                spans = _clamp_and_insert_voice_stream(
                    measures[m_idx],
                    m_segs,
                    stem_dir=None,
                    m_key_obj=active_key_obj,
                    m_diatonic_map=active_diatonic_map,
                )
                _fill_measure_rests(measures[m_idx], bar_ql, spans)
            else:
                v1 = stream.Voice(id="1")
                v2 = stream.Voice(id="2")
                spans1 = _clamp_and_insert_voice_stream(
                    v1, v1_segs, stem_dir="up", m_key_obj=active_key_obj, m_diatonic_map=active_diatonic_map
                )
                spans2 = _clamp_and_insert_voice_stream(
                    v2, v2_segs, stem_dir="down", m_key_obj=active_key_obj, m_diatonic_map=active_diatonic_map
                )
                _fill_measure_rests(v1, bar_ql, spans1)
                _fill_measure_rests(v2, bar_ql, spans2)
                measures[m_idx].insert(0.0, v1)
                measures[m_idx].insert(0.0, v2)

    # Insert grace notes (zero rhythmic duration) in standard mode or if user kept them
    for g in graces:
        if simplicity_mode == "simplified" and not g.get("keep_grace", False):
            continue
        q_on = max(0.0, _snap_to_grid(float(g["onset_ql"]), grid_ql))
        m_num = int(q_on // bar_ql) + 1
        if 1 <= m_num <= total_measures:
            offset_in_m = round(q_on - (m_num - 1) * bar_ql, 6)
            gn = note.Note(
                _spell_pitch_for_key(
                    int(g["midi"]),
                    key_obj,
                    diatonic_map,
                    spell_override=g.get("_spell_override"),
                )
            )
            gn.duration = music21.duration.Duration(0.5)
            gn = gn.getGrace()
            gn.duration.slash = True
            measures[m_num].insert(offset_in_m, gn)

    # Insert high-compatibility text pedal markings (Ped. / *) on bass staff
    if not is_treble:
        for start_ql, end_ql in pedal_intervals_ql:
            s_q = max(0.0, _snap_to_grid(start_ql, grid_ql))
            e_q = max(s_q + grid_ql, _snap_to_grid(end_ql, grid_ql))

            m_start = int(s_q // bar_ql) + 1
            if 1 <= m_start <= total_measures:
                ped_expr = expressions.TextExpression("Ped.")
                ped_expr.style.fontStyle = "italic"
                ped_expr.style.fontWeight = "bold"
                ped_expr.placement = "below"
                measures[m_start].insert(round(s_q - (m_start - 1) * bar_ql, 6), ped_expr)

            m_end = int(e_q // bar_ql) + 1
            if 1 <= m_end <= total_measures:
                rel_expr = expressions.TextExpression("*")
                rel_expr.style.fontStyle = "italic"
                rel_expr.style.fontWeight = "bold"
                rel_expr.placement = "below"
                measures[m_end].insert(round(e_q - (m_end - 1) * bar_ql, 6), rel_expr)

    for m_idx in range(1, total_measures + 1):
        part.append(measures[m_idx])

    # Recompute accidentals consistently across measures against the resolved key signature
    part.makeAccidentals(
        inPlace=True,
        cautionaryPitchClass=False,
        cautionaryNotImmediateRepeat=False,
        overrideStatus=True,
    )


def _reduce_notes_for_beginners(
    active_notes: list[dict[str, Any]],
    notes_metadata: list[dict[str, Any]],
    time_signature: str,
    bar_ql: float,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Perform a true beginner piano reduction: single-note RH melody + sparse bass anchors."""
    beat_ql = 1.5 if time_signature in COMPOUND_METERS else 1.0
    lh_anchor_map: dict[str, float] = {
        "2/4": 2.0,
        "3/4": 3.0,
        "4/4": 2.0,
        "2/2": 2.0,
        "6/8": 1.5,
        "9/8": 1.5,
        "12/8": 3.0,
    }
    lh_anchor_ql = lh_anchor_map.get(
        time_signature.strip(),
        max(1.0, bar_ql / 2.0) if bar_ql >= 2.0 else bar_ql,
    )

    rh_regular_by_on: dict[float, list[tuple[dict[str, Any], dict[str, Any]]]] = defaultdict(list)
    lh_regular_by_bucket: dict[tuple[int, int], list[tuple[dict[str, Any], dict[str, Any]]]] = defaultdict(list)
    kept_pairs: list[tuple[dict[str, Any], dict[str, Any]]] = []

    for enr, meta in zip(active_notes, notes_metadata):
        hand = enr.get("hand") or "right"
        if enr.get("is_grace", False):
            # Only manually pinned grace notes reach here in simplified mode
            if enr.get("keep_grace", False):
                kept_pairs.append((enr, meta))
            continue
        q_on = round(float(enr["onset_ql"]), 4)
        if hand == "left":
            m_idx = max(0, int((q_on + 1e-6) // bar_ql))
            in_bar = max(0.0, q_on - m_idx * bar_ql)
            b_idx = max(0, int((in_bar + 1e-6) // lh_anchor_ql))
            lh_regular_by_bucket[(m_idx, b_idx)].append((enr, meta))
        else:
            rh_regular_by_on[q_on].append((enr, meta))

    # Right hand: collapse simultaneous chord stacks to single top melody note
    for q_on in sorted(rh_regular_by_on.keys()):
        group = rh_regular_by_on[q_on]
        best_enr, best_meta = max(
            group,
            key=lambda pair: (
                int(pair[0]["midi"]),
                float(pair[0].get("p_conf") or 0.9),
            ),
        )
        enr_copy = dict(best_enr)
        meta_copy = dict(best_meta)
        dur = _decompose_clean_duration(max(0.5, float(enr_copy["duration_ql"])), 0.5)
        enr_copy["duration_ql"] = round(dur, 6)
        meta_copy["duration_ql"] = round(dur, 4)
        kept_pairs.append((enr_copy, meta_copy))

    # Left hand: pick 1-2 sustained bass root anchors per measure on strong metric positions
    for (m_idx, b_idx) in sorted(lh_regular_by_bucket.keys()):
        bucket = lh_regular_by_bucket[(m_idx, b_idx)]
        anchor_on = round(m_idx * bar_ql + b_idx * lh_anchor_ql, 6)
        chosen_enr, chosen_meta = min(
            bucket,
            key=lambda pair: (
                0 if abs(float(pair[0]["onset_ql"]) - anchor_on) < 0.26 else 1,
                int(pair[0]["midi"]),
                abs(float(pair[0]["onset_ql"]) - anchor_on),
            ),
        )
        enr_copy = dict(chosen_enr)
        meta_copy = dict(chosen_meta)
        offset_in_m = round(anchor_on - m_idx * bar_ql, 6)
        m_num = m_idx + 1
        beat_in_m = round(1.0 + offset_in_m / beat_ql, 2)
        room_in_bar = round((m_idx + 1) * bar_ql - anchor_on, 6)
        dur_target = min(max(1.0, lh_anchor_ql), max(0.5, room_in_bar))
        dur = _decompose_clean_duration(dur_target, 0.5)

        enr_copy["onset_ql"] = anchor_on
        enr_copy["duration_ql"] = round(dur, 6)
        enr_copy["measure"] = m_num
        enr_copy["beat"] = beat_in_m

        meta_copy["duration_ql"] = round(dur, 4)
        meta_copy["measure"] = m_num
        meta_copy["beat"] = beat_in_m
        kept_pairs.append((enr_copy, meta_copy))

    kept_pairs.sort(key=lambda pair: (float(pair[0]["onset_ql"]), -int(pair[0]["midi"])))
    return [p[0] for p in kept_pairs], [p[1] for p in kept_pairs]


def build_musicxml_and_metadata(
    notes: list[dict[str, Any]],
    pedal_intervals: list[dict[str, Any]],
    sec_to_ql_fn: Callable[[float], float],
    time_signature: str,
    average_bpm: float,
    override_key: Optional[str] = None,
    simplicity_mode: str = "standard",
    quantize_grid: str = "1/16",
    title: str = "Piano2Score Transcription",
    enable_tuplets: bool = False,
) -> tuple[str, str, list[dict[str, Any]], list[dict[str, Any]]]:
    """Generate dual-staff MusicXML and updated notes_metadata + pedal_intervals.

    Returns:
        (musicxml_content, resolved_key, updated_notes_metadata, enriched_pedals)
    """
    grid_ql = 0.5 if simplicity_mode == "simplified" else {"1/8": 0.5, "1/16": 0.25, "1/32": 0.125}.get(quantize_grid, 0.25)
    _, _, bar_ql = parse_time_signature(time_signature)

    active_notes: list[dict[str, Any]] = []
    notes_metadata: list[dict[str, Any]] = []

    pre_items: list[tuple[dict[str, Any], bool, float, float, float]] = []
    triplet_inputs: list[tuple[str, float]] = []
    for item in notes:
        if item.get("deleted", False):
            continue
        is_grace = bool(item.get("is_grace", False))
        if is_grace and simplicity_mode == "simplified" and not item.get("keep_grace", False):
            continue
        t_on = float(item["t_on"])
        raw_t_sym_off = item.get("t_sym_off")
        t_off = float(item["t_off"] if raw_t_sym_off is None else raw_t_sym_off)
        q_on_raw = max(0.0, float(sec_to_ql_fn(t_on)) + float(item.get("onset_offset_ql") or 0.0))
        pre_items.append((item, is_grace, t_on, t_off, q_on_raw))
        if not is_grace:
            triplet_inputs.append((str(item.get("hand") or "right"), q_on_raw))

    triplet_beats = (
        _detect_triplet_beats(triplet_inputs, time_signature, simplicity_mode)
        if enable_tuplets
        else set()
    )

    for item, is_grace, t_on, t_off, q_on_raw in pre_items:
        hand_str = str(item.get("hand") or "right")
        b_idx = int(math.floor(q_on_raw + 1e-6))
        local_grid = (1.0 / 3.0) if (not is_grace and (hand_str, b_idx) in triplet_beats) else grid_ql
        q_on = max(0.0, _snap_to_grid(q_on_raw, local_grid))
        q_off_raw = float(sec_to_ql_fn(t_off)) + float(item.get("onset_offset_ql") or 0.0)
        override_dur = item.get("override_duration_ql")
        if is_grace:
            dur_ql = 0.0
        elif isinstance(override_dur, (int, float)) and float(override_dur) > 0.0:
            dur_ql = _decompose_clean_duration(float(override_dur), min(local_grid, grid_ql))
        else:
            dur_ql = _decompose_clean_duration(max(local_grid, q_off_raw - q_on), local_grid)

        in_pedal = any(
            float(ped["start_sec"]) - 0.03 <= t_on <= float(ped["end_sec"]) + 0.02
            for ped in pedal_intervals
        )
        phys_dur = max(0.0, t_off - t_on)
        is_staccato = (
            simplicity_mode == "standard"
            and not is_grace
            and not in_pedal
            and dur_ql <= 0.5
            and 0.015 <= phys_dur <= 0.125
        )

        midi_val = max(21, min(108, int(item["midi"])))
        pitch_name = music21.pitch.Pitch(midi_val).nameWithOctave.replace("-", "b")

        m_num = int(q_on // bar_ql) + 1
        offset_in_m = q_on - (m_num - 1) * bar_ql
        beat_ql = 1.5 if time_signature in COMPOUND_METERS else 1.0
        beat_in_m = round(1.0 + offset_in_m / beat_ql, 2)

        enriched = dict(item)
        enriched["midi"] = midi_val
        enriched["pitch"] = pitch_name
        enriched["onset_ql"] = round(q_on, 6)
        enriched["duration_ql"] = round(dur_ql, 6)
        enriched["measure"] = m_num
        enriched["beat"] = beat_in_m
        enriched["_is_staccato"] = is_staccato
        active_notes.append(enriched)

        notes_metadata.append(
            {
                "id": str(item["id"]),
                "pitch": pitch_name,
                "midi": midi_val,
                "measure": m_num,
                "beat": beat_in_m,
                "onset_sec": round(t_on, 4),
                "duration_ql": round(dur_ql, 4),
                "hand": hand_str,
                "confidence": round(0.9 if item.get("p_conf") is None else float(item.get("p_conf")), 4),
                "needs_review": bool(item.get("needs_review", False)),
                "is_grace": is_grace,
                "review_reason": item.get("review_reason"),
                "review_detail": item.get("review_detail"),
                "review_evidence": item.get("review_evidence"),
                "is_user_added": bool(item.get("is_user_added", False)),
                "deleted": False,
            }
        )

    # Enrich pedal intervals with ql coordinates
    enriched_pedals: list[dict[str, Any]] = []
    pedal_intervals_ql: list[tuple[float, float]] = []
    for ped in pedal_intervals:
        s_sec = float(ped["start_sec"])
        e_sec = float(ped["end_sec"])
        if e_sec <= s_sec + 0.05:
            continue
        s_ql = max(0.0, float(sec_to_ql_fn(s_sec)))
        e_ql = max(s_ql + grid_ql, float(sec_to_ql_fn(e_sec)))
        pedal_intervals_ql.append((s_ql, e_ql))
        enriched_pedals.append(
            {
                "start_sec": round(s_sec, 4),
                "end_sec": round(e_sec, 4),
                "start_ql": round(s_ql, 4),
                "end_ql": round(e_ql, 4),
            }
        )

    # Resolve key signature
    if override_key and override_key.strip():
        key_obj = parse_key_string(override_key)
        resolved_key = format_key_name(key_obj)
    else:
        resolved_key = estimate_key_signature(active_notes)
        key_obj = parse_key_string(resolved_key)

    diatonic_map = _build_key_diatonic_map(key_obj)

    # Prune residual key-aware semitone bleed before beginner reduction & spelling
    active_notes, notes_metadata = _prune_key_aware_chromatic_bleed(
        active_notes,
        notes_metadata,
        diatonic_map,
        grid_ql,
        simplicity_mode=simplicity_mode,
    )

    # Align displayed pitch spelling (e.g. Bb4 instead of A#4 in Eb Major) with resolved key
    if simplicity_mode == "simplified" and active_notes:
        active_notes, notes_metadata = _reduce_notes_for_beginners(
            active_notes,
            notes_metadata,
            time_signature,
            bar_ql,
        )

    spell_cache_key = (
        resolved_key,
        round(bar_ql, 4),
        round(grid_ql, 4),
        tuple((str(n["id"]), int(n["midi"]), round(float(n["onset_ql"]), 4)) for n in active_notes),
    )
    spellings = _SPELLING_CACHE.get(spell_cache_key)
    if spellings is None:
        spellings = _compute_contextual_spellings(
            active_notes,
            key_obj,
            diatonic_map,
            bar_ql,
            grid_ql,
        )
        if len(_SPELLING_CACHE) >= 64:
            _SPELLING_CACHE.pop(next(iter(_SPELLING_CACHE)))
        _SPELLING_CACHE[spell_cache_key] = spellings

    for enr, meta in zip(active_notes, notes_metadata):
        sp = spellings.get(str(enr["id"]))
        enr["_spell_override"] = sp
        spelled_name = _spell_pitch_for_key(
            int(enr["midi"]),
            key_obj,
            diatonic_map,
            spell_override=sp,
        ).nameWithOctave.replace("-", "b")
        enr["pitch"] = spelled_name
        meta["pitch"] = spelled_name

    max_end_ql = max(
        [n["onset_ql"] + max(n["duration_ql"], grid_ql) for n in active_notes] or [bar_ql]
    )
    total_measures = max(1, int(math.ceil(max_end_ql / bar_ql)))

    # Optional mid-piece key modulation detection when override_key is not locked
    section_keys_by_measure: dict[int, key.Key] = {}
    if not (override_key and override_key.strip()) and total_measures >= 12:
        curr_k_name = resolved_key
        curr_pcs = set(_build_key_diatonic_map(key_obj).keys())
        m_cursor = 5
        while m_cursor <= total_measures - 5:
            win_notes = [n for n in active_notes if m_cursor <= int(n["measure"]) < m_cursor + 6]
            if len(win_notes) >= 16:
                cand_k_name = estimate_key_signature(win_notes)
                if cand_k_name != curr_k_name:
                    cand_k_obj = parse_key_string(cand_k_name)
                    cand_pcs = set(_build_key_diatonic_map(cand_k_obj).keys())
                    curr_fit = sum(1 for n in win_notes if (int(n["midi"]) % 12) in curr_pcs) / len(win_notes)
                    cand_fit = sum(1 for n in win_notes if (int(n["midi"]) % 12) in cand_pcs) / len(win_notes)
                    if cand_fit - curr_fit >= 0.16:
                        section_keys_by_measure[m_cursor] = cand_k_obj
                        curr_k_name = cand_k_name
                        curr_pcs = cand_pcs
                        m_cursor += 6
                        continue
            m_cursor += 2

    score = stream.Score()
    score.metadata = music21.metadata.Metadata(title=title)

    rh_part = stream.Part(id="RH")
    rh_part.partName = "Piano (Right Hand)"
    lh_part = stream.Part(id="LH")
    lh_part.partName = "Piano (Left Hand)"

    rh_notes = [n for n in active_notes if n.get("hand", "right") == "right"]
    lh_notes = [n for n in active_notes if n.get("hand", "right") == "left"]

    _populate_hand_part(
        part=rh_part,
        hand_notes=rh_notes,
        total_measures=total_measures,
        bar_ql=bar_ql,
        grid_ql=grid_ql,
        ts_str=time_signature,
        key_obj=key_obj,
        clef_obj=clef.TrebleClef(),
        average_bpm=average_bpm,
        is_treble=True,
        simplicity_mode=simplicity_mode,
        pedal_intervals_ql=pedal_intervals_ql,
        section_keys_by_measure=section_keys_by_measure,
    )
    _populate_hand_part(
        part=lh_part,
        hand_notes=lh_notes,
        total_measures=total_measures,
        bar_ql=bar_ql,
        grid_ql=grid_ql,
        ts_str=time_signature,
        key_obj=key_obj,
        clef_obj=clef.BassClef(),
        average_bpm=average_bpm,
        is_treble=False,
        simplicity_mode=simplicity_mode,
        pedal_intervals_ql=pedal_intervals_ql,
        section_keys_by_measure=section_keys_by_measure,
    )

    score.insert(0.0, rh_part)
    score.insert(0.0, lh_part)

    # Group RH & LH into a Piano Grand Staff brace
    piano_group = music21.layout.StaffGroup(
        [rh_part, lh_part], name="Piano", symbol="brace", barTogether=True
    )
    score.insert(0.0, piano_group)

    exporter = m21ToXml.GeneralObjectExporter(score)
    xml_bytes = exporter.parse()
    musicxml_content = xml_bytes.decode("utf-8") if isinstance(xml_bytes, bytes) else str(xml_bytes)

    return musicxml_content, resolved_key, notes_metadata, enriched_pedals


def export_split_midi_bytes(
    notes: list[dict[str, Any]],
    pedal_intervals: list[dict[str, Any]],
    average_bpm: float = 100.0,
) -> bytes:
    """Export split-hand MIDI (RH + LH tracks) with CC64 sustain pedal events."""
    pm = pretty_midi.PrettyMIDI(initial_tempo=max(20.0, min(240.0, float(average_bpm))))
    rh_inst = pretty_midi.Instrument(program=0, name="Right Hand")
    lh_inst = pretty_midi.Instrument(program=0, name="Left Hand")

    for item in notes:
        if item.get("deleted", False):
            continue
        t_on = max(0.0, float(item["t_on"]))
        raw_t_sym_off = item.get("t_sym_off")
        t_off_val = item["t_off"] if raw_t_sym_off is None else raw_t_sym_off
        t_off = max(t_on + 0.03, float(t_off_val))
        raw_vel = item.get("velocity")
        vel = max(1, min(127, 72 if raw_vel is None else int(raw_vel)))
        midi_pitch = max(21, min(108, int(item["midi"])))
        pm_note = pretty_midi.Note(velocity=vel, pitch=midi_pitch, start=t_on, end=t_off)
        if item.get("hand", "right") == "left":
            lh_inst.notes.append(pm_note)
        else:
            rh_inst.notes.append(pm_note)

    for ped in pedal_intervals:
        s = max(0.0, float(ped["start_sec"]))
        e = max(s + 0.05, float(ped["end_sec"]))
        lh_inst.control_changes.append(pretty_midi.ControlChange(number=64, value=127, time=s))
        lh_inst.control_changes.append(pretty_midi.ControlChange(number=64, value=0, time=e))

    pm.instruments.append(rh_inst)
    pm.instruments.append(lh_inst)

    buf = io.BytesIO()
    pm.write(buf)
    return buf.getvalue()
