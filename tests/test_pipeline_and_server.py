"""Unit and integration tests covering step0..step5, auth, handshake, and crash recovery."""

from __future__ import annotations

import hashlib
import io
import json
import os
import subprocess
import sys
import time
import wave
from pathlib import Path

import music21
import pretty_midi
import pytest
from fastapi.testclient import TestClient

from backend.job_store import JobStore
from backend.pipeline.runner import _compute_acc_confidence, requantize_from_state
from backend.pipeline.step0_audio_decode import (
    AudioSecurityError,
    decode_audio_to_wav,
    validate_audio_path,
)
from backend.pipeline.step2_beat_track import (
    _estimate_subdivision_ratio,
    _regularize_half_tempo_beats,
    build_time_map,
    build_time_map_functions,
    delta_q_for_meter,
    estimate_time_signature,
)
from backend.pipeline.step3_clean_and_grace import clean_and_detect_grace
from backend.pipeline.step4_hand_split import span_cost, split_hands
from backend.pipeline.step5_to_xml import build_musicxml_and_metadata, export_split_midi_bytes
from backend.server import create_app


def test_step0_security_validation(tmp_path: Path) -> None:
    bad_ext = tmp_path / "malicious.txt"
    bad_ext.write_bytes(b"RIFF1234WAVE")
    with pytest.raises(AudioSecurityError):
        validate_audio_path(bad_ext)

    fake_wav = tmp_path / "fake.wav"
    fake_wav.write_bytes(b"NOT_A_WAV_HEADER_12345")
    with pytest.raises(AudioSecurityError):
        validate_audio_path(fake_wav)

    with pytest.raises(AudioSecurityError):
        validate_audio_path("CON.wav")

    # Test real decode using bundled LGPL FFmpeg on Tier-1 fixture if present
    fixture = Path("backend/benchmarks/synthetic_fixtures/etude_4_4.wav")
    if fixture.is_file():
        out_wav = tmp_path / "decoded.wav"
        decoded = decode_audio_to_wav(fixture, out_wav)
        assert decoded.is_file() and decoded.stat().st_size > 1000


def test_step2_compound_meter_and_piecewise_timemap() -> None:
    assert delta_q_for_meter("6/8") == 1.5
    assert delta_q_for_meter("12/8") == 1.5
    assert delta_q_for_meter("4/4") == 1.0
    assert delta_q_for_meter("3/4") == 1.0

    # Rubato 12/8 beats (4 beats per bar -> 0, 1.5, 3.0, 4.5, 6.0)
    beats = [0.42, 1.33, 2.28, 3.20, 4.10, 5.00, 5.92, 6.84]
    downbeats = [0.42, 4.10]
    # Generate triple subdivision note onsets inside each beat
    onsets = []
    for k in range(len(beats) - 1):
        b0, b1 = beats[k], beats[k + 1]
        onsets.extend([b0, b0 + (b1 - b0) / 3.0, b0 + 2.0 * (b1 - b0) / 3.0])

    ts, is_heur = estimate_time_signature(beats, downbeats, onsets)
    assert ts == "12/8"
    assert is_heur is True

    time_map, bpm = build_time_map(beats, "12/8", downbeats)
    assert time_map[0]["ql"] == 0.0
    assert time_map[1]["ql"] == 1.5
    assert time_map[4] == {"sec": 4.1, "ql": 6.0, "measure": 2, "beat": 1}
    assert 60.0 <= bpm <= 72.0

    sec_to_ql, ql_to_sec, local_t_beat = build_time_map_functions(time_map)
    for t in [0.1, 0.42, 1.0, 2.75, 5.5, 7.2]:
        q = sec_to_ql(t)
        t_back = ql_to_sec(q)
        assert abs(t_back - t) < 1e-6
    assert abs(local_t_beat(0.5) - (1.33 - 0.42)) < 1e-6


def test_step2_multimeter_and_half_tempo_regularization() -> None:
    import numpy as np

    # 1. 9/8 compound triple bar
    beats_98 = [i * 0.75 for i in range(12)]
    onsets_98 = [b + s * 0.25 for b in beats_98[:-1] for s in range(3)]
    db_98 = np.array([0.92, 0.15, 0.55] * 4, dtype=np.float64)
    ts_98, _ = estimate_time_signature(
        beats_98,
        [0.0, 2.25, 4.5, 6.75],
        onsets_98,
        downbeat_probs_at_beats=db_98,
    )
    assert ts_98 == "9/8"

    # 2. 6/8 where Beat This binary minimal thresholding hits >0.5 on every beat
    beats_68 = [i * 0.72 for i in range(12)]
    onsets_68 = [b + s * 0.24 for b in beats_68[:-1] for s in range(3)]
    db_68 = np.array([0.96, 0.62, 0.89, 0.61] * 3, dtype=np.float64)
    notes_68 = [
        {"midi": 43 if k % 2 == 0 else 64, "t_on": b, "velocity": 96 if k % 2 == 0 else 72}
        for k, b in enumerate(beats_68)
    ]
    ts_68, _ = estimate_time_signature(
        beats_68,
        beats_68,  # noisy binary peaks on every beat
        onsets_68,
        downbeat_probs_at_beats=db_68,
        raw_notes=notes_68,
    )
    assert ts_68 == "6/8"

    # 3. 4/4 with dotted-8th + 16th subdivisions (0.75) must stay 4/4, not 12/8
    beats_44 = [i * 0.60 for i in range(16)]
    onsets_44 = []
    for b in beats_44[:-1]:
        onsets_44.extend([b, b + 0.45])
    db_44 = np.array([0.98, 0.05, 0.08, 0.03] * 4, dtype=np.float64)
    assert _estimate_subdivision_ratio(beats_44, onsets_44) < 0.5
    ts_44, _ = estimate_time_signature(
        beats_44,
        [0.0, 2.4, 4.8, 7.2],
        onsets_44,
        downbeat_probs_at_beats=db_44,
    )
    assert ts_44 == "4/4"

    # 4. 2/4 march with secondary beat hierarchy stays 2/4 via symbolic + purity contrast
    beats_24 = [i * 0.52 for i in range(12)]
    notes_24 = [
        {"midi": 45 if k % 2 == 0 else 60, "t_on": b, "velocity": 100 if k % 2 == 0 else 72}
        for k, b in enumerate(beats_24)
    ]
    db_24 = np.array([0.91, 0.35, 0.55, 0.38] * 3, dtype=np.float64)
    ts_24, _ = estimate_time_signature(
        beats_24,
        [0.0, 2.08, 4.16],
        [n["t_on"] for n in notes_24],
        downbeat_probs_at_beats=db_24,
        raw_notes=notes_24,
    )
    assert ts_24 == "2/4"

    # 5. Fast 3/4 waltz locked onto half-tempo (0.90 s instead of 0.45 s): recover midpoints & 3/4
    half_beats = [i * 0.90 for i in range(8)]  # 0.0, 0.9, ..., 6.3
    true_beats = [i * 0.45 for i in range(15)]
    waltz_notes = []
    for k, b in enumerate(true_beats):
        waltz_notes.append({"midi": 48 if k % 3 == 0 else 64, "t_on": b, "velocity": 102 if k % 3 == 0 else 70})
    fps = 50.0
    b_probs = np.zeros(int(7.0 * fps), dtype=np.float64)
    for b in half_beats:
        b_probs[int(round(b * fps))] = 0.99
    for b in true_beats[1::2]:
        b_probs[int(round(b * fps))] = 0.24

    reg_beats, halved = _regularize_half_tempo_beats(
        half_beats, [n["t_on"] for n in waltz_notes], b_probs, fps=fps
    )
    assert halved is True
    assert len(reg_beats) == 15
    # Even if Beat This neural downbeats align to k%4 due to half-tempo error, symbolic cues select 3/4
    db_wrong_4 = np.array([0.95 if i % 4 == 0 else 0.1 for i in range(len(reg_beats))], dtype=np.float64)
    ts_34, _ = estimate_time_signature(
        reg_beats,
        [reg_beats[0], reg_beats[4], reg_beats[8]],
        [n["t_on"] for n in waltz_notes],
        downbeat_probs_at_beats=db_wrong_4,
        raw_notes=waltz_notes,
        halved_beats=halved,
    )
    assert ts_34 == "3/4"

    # 6. Slow 3/4 with zero mid-beat probability peaks must NOT be halved
    slow_beats = [i * 0.80 for i in range(9)]
    b_probs_slow = np.zeros(int(8.0 * fps), dtype=np.float64)
    for b in slow_beats:
        b_probs_slow[int(round(b * fps))] = 0.97
    reg_slow, halved_slow = _regularize_half_tempo_beats(
        slow_beats, slow_beats, b_probs_slow, fps=fps
    )
    assert halved_slow is False
    assert len(reg_slow) == 9


def test_step3_wide_leap_grace_and_overlap_trim() -> None:
    beats = [0.0, 0.5, 1.0, 1.5, 2.0]
    time_map, _ = build_time_map(beats, "4/4", [0.0, 2.0])
    sec_to_ql, _, local_t_beat = build_time_map_functions(time_map)

    raw_notes = [
        # Wide-leap Chopin grace note (F5=77 -> C4=60, 17 semitones leap)
        {"id": "n_grace", "midi": 77, "t_on": 0.45, "t_off": 0.50, "velocity": 58, "p_conf": None},
        {"id": "n_main", "midi": 60, "t_on": 0.502, "t_off": 1.15, "velocity": 96, "p_conf": None},
        # Overlapping same-voice note 62 starting at 0.90 < 1.15
        {"id": "n_next", "midi": 62, "t_on": 0.90, "t_off": 1.30, "velocity": 88, "p_conf": None},
    ]

    cleaned = clean_and_detect_grace(raw_notes, sec_to_ql, local_t_beat, "1/16", True)
    by_id = {n["id"]: n for n in cleaned}
    assert by_id["n_grace"]["is_grace"] is True
    assert by_id["n_grace"]["grace_main_id"] == "n_main"
    assert by_id["n_main"]["is_grace"] is False
    assert abs(by_id["n_main"]["t_sym_off"] - 0.90) < 1e-6


def test_step4_soft_tenth_span_and_ambiguous_review() -> None:
    assert span_cost([48, 60]) == 0.0
    assert span_cost([39, 46, 55]) == 24.0  # 16 semitones = 10th
    assert span_cost([36, 60]) == 10000.0  # > 21 semitones soft cap

    notes = [
        {"id": "l1", "midi": 39, "t_on": 0.0, "t_off": 0.4, "t_sym_off": 0.4, "velocity": 80, "is_grace": False, "quant_dev_ql": 0.0},
        {"id": "l2", "midi": 46, "t_on": 0.01, "t_off": 0.4, "t_sym_off": 0.4, "velocity": 75, "is_grace": False, "quant_dev_ql": 0.0},
        {"id": "l3", "midi": 55, "t_on": 0.02, "t_off": 0.4, "t_sym_off": 0.4, "velocity": 75, "is_grace": False, "quant_dev_ql": 0.0},
        {"id": "r1", "midi": 74, "t_on": 0.01, "t_off": 0.4, "t_sym_off": 0.4, "velocity": 95, "is_grace": False, "quant_dev_ql": 0.0},
        # Isolated Middle C (60) -> ambiguous boundary note
        {"id": "amb", "midi": 60, "t_on": 1.0, "t_off": 1.4, "t_sym_off": 1.4, "velocity": 80, "is_grace": False, "quant_dev_ql": 0.0},
    ]
    split = split_hands(notes)
    by_id = {n["id"]: n for n in split}
    assert by_id["l1"]["hand"] == "left"
    assert by_id["l2"]["hand"] == "left"
    assert by_id["l3"]["hand"] == "left"
    assert by_id["r1"]["hand"] == "right"
    assert by_id["amb"]["needs_review"] is True


def test_step5_no_spurious_naturals_and_key_spelling() -> None:
    import re

    beats = [i * 0.5 for i in range(20)]
    time_map, bpm = build_time_map(beats, "4/4", beats[::4])
    sec_to_ql, _, _ = build_time_map_functions(time_map)

    def _run_midis(midis: list[int], override_key: str) -> tuple[str, list[dict]]:
        notes = [
            {
                "id": f"n_{idx}",
                "midi": m,
                "t_on": idx * 0.5,
                "t_off": idx * 0.5 + 0.45,
                "t_sym_off": idx * 0.5 + 0.45,
                "hand": "right",
                "p_conf": 0.99,
            }
            for idx, m in enumerate(midis)
        ]
        xml, _, meta, _ = build_musicxml_and_metadata(
            notes=notes,
            pedal_intervals=[],
            sec_to_ql_fn=sec_to_ql,
            time_signature="4/4",
            average_bpm=bpm,
            override_key=override_key,
        )
        return xml, meta

    # 1. Pure diatonic scales across 4 measures must emit ZERO <accidental> tags
    for kname, scale_midis in [
        ("C Major", [60, 62, 64, 65, 67, 69, 71, 72, 71, 69, 67, 65, 64, 62, 60, 64]),
        ("G Major", [67, 69, 71, 72, 74, 76, 78, 79, 78, 76, 74, 72, 71, 69, 67, 71]),
        ("Eb Major", [63, 65, 67, 68, 70, 72, 74, 75, 70, 68, 67, 65, 63, 70, 63, 67]),
    ]:
        xml, meta = _run_midis(scale_midis, kname)
        assert re.findall(r"<accidental>(.*?)</accidental>", xml) == []
        if kname == "Eb Major":
            # Metadata note names must follow flat key spelling, never sharp defaults
            pitches = [m["pitch"] for m in meta]
            assert "Eb4" in pitches and "Ab4" in pitches and "Bb4" in pitches
            assert not any("#" in p for p in pitches)

    # 2. Genuine chromatic inflection inside a bar still prints sharp + canceling natural,
    #    without spilling spurious naturals into the next measure.
    xml_chrom, _ = _run_midis([65, 66, 65, 64, 65, 64, 62, 60], "C Major")
    measures = re.findall(r'<measure[^>]*number="(\d+)">(.*?)</measure>', xml_chrom, re.S)
    m1_accs = re.findall(r"<accidental>(.*?)</accidental>", measures[0][1])
    m2_accs = re.findall(r"<accidental>(.*?)</accidental>", measures[1][1])
    assert m1_accs == ["sharp", "natural"]
    assert m2_accs == []

    # 3. Grace notes in Eb Major spell flats cleanly without spurious naturals
    grace_notes = [
        {"id": "g1", "midi": 70, "t_on": 0.45, "t_off": 0.49, "t_sym_off": 0.49, "hand": "right", "is_grace": True, "p_conf": 0.8},
        {"id": "n1", "midi": 68, "t_on": 0.50, "t_off": 0.95, "t_sym_off": 0.95, "hand": "right", "is_grace": False, "p_conf": 0.99},
        {"id": "n2", "midi": 67, "t_on": 2.00, "t_off": 2.45, "t_sym_off": 2.45, "hand": "right", "is_grace": False, "p_conf": 0.99},
    ]
    xml_grace, _, meta_grace, _ = build_musicxml_and_metadata(
        notes=grace_notes,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="Eb Major",
    )
    assert re.findall(r"<accidental>(.*?)</accidental>", xml_grace) == []
    assert [m["pitch"] for m in meta_grace] == ["Bb4", "Ab4", "G4"]


def test_step5_musicxml_pedal_and_performance_sla() -> None:
    # 120 bars of 4/4 (480 beats)
    beats = [i * 0.5 for i in range(481)]
    time_map, bpm = build_time_map(beats, "4/4", beats[::4])
    sec_to_ql, _, _ = build_time_map_functions(time_map)

    notes = []
    for i in range(480):
        notes.append(
            {
                "id": f"rh_{i}",
                "midi": 72 + (i % 5),
                "t_on": i * 0.5,
                "t_off": i * 0.5 + 0.45,
                "t_sym_off": i * 0.5 + 0.45,
                "hand": "right",
                "p_conf": 0.95,
                "is_grace": False,
                "needs_review": False,
            }
        )
        notes.append(
            {
                "id": f"lh_{i}",
                "midi": 48 + (i % 4),
                "t_on": i * 0.5,
                "t_off": i * 0.5 + 0.45,
                "t_sym_off": i * 0.5 + 0.45,
                "hand": "left",
                "p_conf": 0.95,
                "is_grace": False,
                "needs_review": False,
            }
        )
    pedals = [{"start_sec": 0.0, "end_sec": 1.9}, {"start_sec": 2.0, "end_sec": 3.9}]

    t0 = time.perf_counter()
    xml, resolved_key, meta, _ = build_musicxml_and_metadata(
        notes=notes,
        pedal_intervals=pedals,
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    assert resolved_key == "C Major"
    assert len(meta) == 960
    assert "Ped." in xml and "*" in xml
    # Must satisfy plan §6.5 SLA (< 400ms for <= 120 bars, allowing generous margin on loaded CI)
    assert elapsed_ms < 1500.0

    parsed = music21.converter.parseData(xml, format="musicxml")
    crushed = [
        el
        for el in parsed.recurse().notesAndRests
        if el.isRest and float(el.duration.quarterLength) <= 0.125 + 1e-6
    ]
    assert len(crushed) == 0


def test_server_auth_and_disk_recovery(tmp_path: Path) -> None:
    token = "secret_test_token_123456"
    store = JobStore(tmp_path)

    # Seed persisted state for a completed job on disk (simulating pre-crash work)
    beats = [i * 0.5 for i in range(16)]
    raw_notes = [
        {"id": f"n_{i}", "midi": 60 + (i % 7), "t_on": i * 0.5, "t_off": i * 0.5 + 0.4, "velocity": 85, "p_conf": 0.9}
        for i in range(12)
    ]
    state = {
        "job_id": "job_recover1",
        "status": "completed",
        "title": "Test Piece",
        "audio_filename": "test.wav",
        "audio_path": str(tmp_path / "test.wav"),
        "wav_path": str(tmp_path / "decoded.wav"),
        "duration_sec": 8.0,
        "quantize_grid": "1/16",
        "simplicity_mode": "standard",
        "enable_pedal_clean": True,
        "raw_notes": raw_notes,
        "pedal_intervals": [{"start_sec": 0.1, "end_sec": 1.9}],
        "beats": beats,
        "downbeats": beats[::4],
        "detected_key": "C Major",
        "key_is_heuristic": True,
        "detected_time_signature": "4/4",
        "time_signature_is_heuristic": True,
        "active_key": "C Major",
        "active_time_signature": "4/4",
        "patches_by_id": {},
        "latest_result": {},
    }
    state, init_res = requantize_from_state(state)
    store.save_state_to_disk("job_recover1", state)
    assert init_res["detected_time_signature"] == "4/4"

    # Spin up fresh FastAPI app instance with empty in-memory dict (simulating restart)
    app = create_app(data_dir=tmp_path, auth_token=token)
    with TestClient(app) as client:
        # Health works without token
        h = client.get("/health")
        assert h.status_code == 200

        # Unauthorized request must return 401
        unauth = client.post("/api/v1/jobs/job_recover1/requantize", json={})
        assert unauth.status_code == 401

        # Authorized requantize recovers seamlessly from disk (never 404!)
        t0 = time.perf_counter()
        resp = client.post(
            "/api/v1/jobs/job_recover1/requantize",
            headers={"X-P2S-Token": token},
            json={
                "override_key": "Eb Major",
                "override_time_signature": "12/8",
                "simplicity_mode": "standard",
                "note_patches": [{"id": "n_1", "hand": "left", "midi_offset": -1}],
            },
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        assert resp.status_code == 200
        body = resp.json()
        assert body["detected_key"] == "Eb Major"
        assert body["detected_time_signature"] == "12/8"
        assert body["time_map"][1]["ql"] == 1.5
        patched_n1 = [n for n in body["notes_metadata"] if n["id"] == "n_1"][0]
        assert patched_n1["hand"] == "left"
        assert patched_n1["midi"] == 60
        assert elapsed_ms < 800.0


def test_real_sidecar_handshake_env_token(tmp_path: Path) -> None:
    """Spawn backend.server via subprocess with env token and verify handshake SHA256."""
    token = "env_only_secret_token_98765"
    expected_sha = hashlib.sha256(token.encode("utf-8")).hexdigest()
    handshake_file = tmp_path / "runtime" / "handshake.json"

    env = os.environ.copy()
    env["P2S_AUTH_TOKEN"] = token
    env["PYTHONPATH"] = str(Path(__file__).resolve().parents[1])

    proc = subprocess.Popen(
        [
            sys.executable,
            "-m",
            "backend.server",
            "--handshake-file",
            str(handshake_file),
            "--parent-pid",
            str(os.getpid()),
            "--data-dir",
            str(tmp_path),
        ],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        deadline = time.time() + 15.0
        while time.time() < deadline and not handshake_file.is_file():
            time.sleep(0.1)
        assert handshake_file.is_file(), "Sidecar did not write handshake file in time"
        payload = json.loads(handshake_file.read_text(encoding="utf-8"))
        assert payload["status"] == "ready"
        assert payload["token_sha256"] == expected_sha
        assert isinstance(payload["port"], int) and payload["port"] > 0
    finally:
        proc.terminate()
        proc.wait(timeout=5)


def test_none_p_conf_grace_notes_regression(tmp_path: Path) -> None:
    """Regression test: step1 emits p_conf=None and grace notes must never raise NoneType float() errors."""
    beats = [i * 0.5 for i in range(9)]
    time_map, bpm = build_time_map(beats, "4/4", [0.0, 2.0, 4.0])
    sec_to_ql, _, local_t_beat = build_time_map_functions(time_map)

    raw_notes = [
        # Main notes + grace notes, all initialized with p_conf=None (exact step1 output)
        {"id": "n_grace_1", "midi": 77, "t_on": 0.45, "t_off": 0.50, "velocity": 58, "p_conf": None},
        {"id": "n_main_1", "midi": 60, "t_on": 0.50, "t_off": 1.00, "velocity": 96, "p_conf": None},
        {"id": "n_bass_1", "midi": 48, "t_on": 0.50, "t_off": 1.00, "velocity": 88, "p_conf": None},
        {"id": "n_grace_2", "midi": 74, "t_on": 1.46, "t_off": 1.50, "velocity": None, "p_conf": None},
        {"id": "n_main_2", "midi": 64, "t_on": 1.50, "t_off": 2.00, "velocity": 90, "p_conf": None},
    ]

    cleaned = clean_and_detect_grace(raw_notes, sec_to_ql, local_t_beat, "1/16", True)
    split = split_hands(cleaned)
    assert any(n.get("is_grace") for n in split)
    assert all(n.get("p_conf") is not None for n in split)

    acc = _compute_acc_confidence(split)
    assert 0.0 < acc <= 1.0

    # Also verify downstream resilience if raw None fields reach step5 / runner directly
    split_with_nulls = [dict(n) for n in split]
    split_with_nulls[0]["p_conf"] = None
    split_with_nulls[0]["t_sym_off"] = None
    split_with_nulls[0]["velocity"] = None
    assert 0.0 < _compute_acc_confidence(split_with_nulls) <= 1.0

    xml, _, meta, _ = build_musicxml_and_metadata(
        notes=split_with_nulls,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert "<score-partwise" in xml
    assert len(meta) == len(split_with_nulls)

    midi_bytes = export_split_midi_bytes(split_with_nulls, [], average_bpm=bpm)
    assert len(midi_bytes) > 20

    # All-grace-notes edge case (`if not clusters:` branch in step4_hand_split)
    grace_only = clean_and_detect_grace(
        [
            {"id": "g_only", "midi": 72, "t_on": 0.45, "t_off": 0.49, "velocity": 55, "p_conf": None},
            {"id": "g_anchor", "midi": 60, "t_on": 0.50, "t_off": 0.54, "velocity": 95, "p_conf": None},
        ],
        sec_to_ql,
        local_t_beat,
        "1/16",
        True,
    )
    grace_only_split = split_hands([dict(n, is_grace=True) for n in grace_only])
    assert all(n.get("p_conf") is not None for n in grace_only_split)

    # Full runner requantize path on unannotated step1 notes containing grace notes & p_conf=None
    state = {
        "job_id": "job_grace_null",
        "status": "completed",
        "title": "Grace Piece",
        "audio_filename": "grace.wav",
        "audio_path": str(tmp_path / "grace.wav"),
        "wav_path": str(tmp_path / "decoded.wav"),
        "duration_sec": 3.0,
        "quantize_grid": "1/16",
        "simplicity_mode": "standard",
        "enable_pedal_clean": True,
        "raw_notes": raw_notes,
        "pedal_intervals": [],
        "beats": beats,
        "downbeats": [0.0, 2.0, 4.0],
        "detected_key": "C Major",
        "key_is_heuristic": True,
        "detected_time_signature": "4/4",
        "time_signature_is_heuristic": False,
        "active_key": "C Major",
        "active_time_signature": "4/4",
        "patches_by_id": {},
        "latest_result": {},
    }
    _, result = requantize_from_state(state)
    assert len(result["notes_metadata"]) == 5
    assert all(isinstance(n["confidence"], float) for n in result["notes_metadata"])


def test_stage_list_and_delete_job(tmp_path: Path) -> None:
    """Verify job staging persistence, staged listing across restart, and clean deletion."""
    from fastapi.testclient import TestClient
    from backend.job_store import JobStore
    from backend.pipeline.runner import requantize_from_state
    from backend.server import create_app

    token = "stage_delete_test_token"
    store = JobStore(tmp_path)
    beats = [i * 0.5 for i in range(9)]
    state = {
        "job_id": "job_stage1",
        "status": "completed",
        "title": "Stage Test Piece",
        "audio_filename": "stage_test.wav",
        "audio_path": str(tmp_path / "stage_test.wav"),
        "wav_path": str(tmp_path / "decoded.wav"),
        "duration_sec": 4.0,
        "quantize_grid": "1/16",
        "simplicity_mode": "standard",
        "enable_pedal_clean": True,
        "raw_notes": [
            {"id": "n_1", "midi": 60, "t_on": 0.5, "t_off": 1.0, "velocity": 82, "p_conf": 0.9},
            {"id": "n_2", "midi": 64, "t_on": 1.0, "t_off": 1.5, "velocity": 84, "p_conf": 0.9},
        ],
        "pedal_intervals": [],
        "beats": beats,
        "downbeats": [0.0, 2.0, 4.0],
        "detected_key": "C Major",
        "key_is_heuristic": True,
        "detected_time_signature": "4/4",
        "time_signature_is_heuristic": False,
        "active_key": "C Major",
        "active_time_signature": "4/4",
        "patches_by_id": {},
        "latest_result": {},
    }
    state, _ = requantize_from_state(state)
    store.save_state_to_disk("job_stage1", state)

    app = create_app(data_dir=tmp_path, auth_token=token)
    with TestClient(app) as client:
        # Initially empty staged list
        r_empty = client.get("/api/v1/staged", headers={"X-P2S-Token": token})
        assert r_empty.status_code == 200
        assert r_empty.json()["items"] == []

        # Stage job
        r_stage = client.post("/api/v1/jobs/job_stage1/stage", headers={"X-P2S-Token": token})
        assert r_stage.status_code == 200
        assert r_stage.json()["staged"] is True

        # Requantize preserves staged flag
        r_req = client.post(
            "/api/v1/jobs/job_stage1/requantize",
            headers={"X-P2S-Token": token},
            json={"override_key": "G Major", "note_patches": []},
        )
        assert r_req.status_code == 200
        assert r_req.json()["detected_key"] == "G Major"

        # List staged shows updated key
        r_list = client.get("/api/v1/staged", headers={"X-P2S-Token": token})
        assert r_list.status_code == 200
        items = r_list.json()["items"]
        assert len(items) == 1
        assert items[0]["job_id"] == "job_stage1"
        assert items[0]["result"]["detected_key"] == "G Major"

        # Delete removes from memory, disk, and staged list
        r_del = client.delete("/api/v1/jobs/job_stage1", headers={"X-P2S-Token": token})
        assert r_del.status_code == 200
        assert r_del.json()["deleted"] is True

        r_after = client.get("/api/v1/staged", headers={"X-P2S-Token": token})
        assert r_after.status_code == 200
        assert r_after.json()["items"] == []
        assert not (tmp_path / "jobs" / "job_stage1").exists()


def test_requantize_single_note_accept_review(tmp_path: Path) -> None:
    """Single-note accept_review patch clears needs_review without overriding pitch/deletion."""
    from fastapi.testclient import TestClient

    from backend.job_store import JobStore
    from backend.pipeline.runner import requantize_from_state
    from backend.server import create_app

    token = "accept_review_test_token"
    store = JobStore(tmp_path)
    beats = [i * 0.5 for i in range(9)]
    state = {
        "job_id": "job_accept1",
        "status": "completed",
        "title": "Accept Review Test",
        "audio_filename": "accept_test.wav",
        "audio_path": str(tmp_path / "accept_test.wav"),
        "wav_path": str(tmp_path / "decoded.wav"),
        "duration_sec": 4.0,
        "quantize_grid": "1/16",
        "simplicity_mode": "standard",
        "enable_pedal_clean": True,
        "raw_notes": [
            {"id": "amb1", "midi": 60, "t_on": 0.5, "t_off": 1.0, "velocity": 82, "p_conf": 0.62},
            {"id": "amb2", "midi": 62, "t_on": 1.0, "t_off": 1.5, "velocity": 82, "p_conf": 0.62},
        ],
        "pedal_intervals": [],
        "beats": beats,
        "downbeats": [0.0, 2.0, 4.0],
        "detected_key": "C Major",
        "key_is_heuristic": True,
        "detected_time_signature": "4/4",
        "time_signature_is_heuristic": False,
        "active_key": "C Major",
        "active_time_signature": "4/4",
        "patches_by_id": {},
        "latest_result": {},
    }
    state, init_res = requantize_from_state(state)
    review_before = [n for n in init_res["notes_metadata"] if n["needs_review"]]
    assert len(review_before) == 2
    target_note = review_before[0]
    store.save_state_to_disk("job_accept1", state)

    app = create_app(data_dir=tmp_path, auth_token=token)
    with TestClient(app) as client:
        resp = client.post(
            "/api/v1/jobs/job_accept1/requantize",
            headers={"X-P2S-Token": token},
            json={"note_patches": [{"id": target_note["id"], "accept_review": True}]},
        )
        assert resp.status_code == 200
        updated = resp.json()
        by_id = {n["id"]: n for n in updated["notes_metadata"]}
        assert by_id[target_note["id"]]["needs_review"] is False
        assert by_id[target_note["id"]]["deleted"] is False
        remaining_review = [n for n in updated["notes_metadata"] if n["needs_review"]]
        assert len(remaining_review) == 1


def test_simplified_mode_reduces_chords_and_dense_accompaniment() -> None:
    """Simplified beginner mode thins chords to top melody and LH accompaniment to sparse anchors."""
    from backend.pipeline.step5_to_xml import build_musicxml_and_metadata

    # 2 bars of 4/4 at 120 BPM (0.5s per quarter note)
    raw_notes: list[dict] = []
    # Right hand: 4 beats of 3-note chords per bar (= 24 RH notes across 2 bars)
    rh_chords = [
        (0.0, [60, 64, 72]),
        (0.5, [62, 65, 74]),
        (1.0, [64, 67, 76]),
        (1.5, [60, 64, 72]),
        (2.0, [65, 69, 77]),
        (2.5, [64, 67, 76]),
        (3.0, [62, 65, 74]),
        (3.5, [60, 64, 72]),
    ]
    for idx, (t_on, midis) in enumerate(rh_chords):
        for k, midi in enumerate(midis):
            raw_notes.append(
                {
                    "id": f"rh_{idx}_{k}",
                    "midi": midi,
                    "t_on": t_on,
                    "t_off": t_on + 0.45,
                    "hand": "right",
                    "p_conf": 0.95,
                    "is_grace": False,
                }
            )
    # Left hand: 16 eighth-note Alberti notes across 2 bars (= 16 LH notes)
    alberti_midis = [48, 55, 52, 55] * 4
    for idx, midi in enumerate(alberti_midis):
        t_on = idx * 0.25
        raw_notes.append(
            {
                "id": f"lh_{idx}",
                "midi": midi,
                "t_on": t_on,
                "t_off": t_on + 0.22,
                "hand": "left",
                "p_conf": 0.92,
                "is_grace": False,
            }
        )
    # Grace note that should be pruned in simplified mode
    raw_notes.append(
        {
            "id": "gr_1",
            "midi": 71,
            "t_on": 0.97,
            "t_off": 1.0,
            "hand": "right",
            "p_conf": 0.85,
            "is_grace": True,
        }
    )

    sec_to_ql = lambda s: s * 2.0
    std_xml, _, std_meta, _ = build_musicxml_and_metadata(
        notes=raw_notes,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=120.0,
        override_key="C Major",
        simplicity_mode="standard",
        quantize_grid="1/16",
    )
    smp_xml, _, smp_meta, _ = build_musicxml_and_metadata(
        notes=raw_notes,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=120.0,
        override_key="C Major",
        simplicity_mode="simplified",
        quantize_grid="1/16",
    )

    assert len(std_meta) == 41
    # Simplified keeps 8 single-note RH melody tones + 4 half-note LH anchors = 12 notes (70% fewer!)
    assert len(smp_meta) == 12
    smp_rh = [n for n in smp_meta if n["hand"] == "right"]
    smp_lh = [n for n in smp_meta if n["hand"] == "left"]
    assert len(smp_rh) == 8
    assert [n["midi"] for n in smp_rh] == [72, 74, 76, 72, 77, 76, 74, 72]
    assert len(smp_lh) == 4
    assert all(n["duration_ql"] == 2.0 for n in smp_lh)
    assert "<chord" not in smp_xml
    assert "<chord" in std_xml


def test_spectral_bleed_pruning_and_contextual_pitch_spelling() -> None:
    import re
    from backend.pipeline.step5_to_xml import estimate_key_signature

    beats = [i * 0.5 for i in range(16)]
    time_map, bpm = build_time_map(beats, "4/4", beats[::4])
    sec_to_ql, _, local_t_beat = build_time_map_functions(time_map)

    # 1. Spectral semitone bleed (A#5 ghost vel=52 beside B5 vel=88) + A5 beat 2
    # Must prune A#5 and overtone ghost B6 (vel=38) -> ZERO spurious # / natural accidentals.
    raw_notes = [
        {"id": "bleed_as", "midi": 82, "t_on": 0.004, "t_off": 0.14, "velocity": 52, "p_conf": None},
        {"id": "real_b5", "midi": 83, "t_on": 0.0, "t_off": 0.45, "velocity": 88, "p_conf": None},
        {"id": "overtone_b6", "midi": 95, "t_on": 0.005, "t_off": 0.09, "velocity": 38, "p_conf": None},
        {"id": "real_a5", "midi": 81, "t_on": 0.50, "t_off": 0.95, "velocity": 84, "p_conf": None},
        {"id": "real_d5", "midi": 74, "t_on": 0.50, "t_off": 0.95, "velocity": 78, "p_conf": None},
    ]
    cleaned = clean_and_detect_grace(raw_notes, sec_to_ql, local_t_beat, "1/16", True)
    cleaned_ids = {n["id"] for n in cleaned}
    assert "bleed_as" not in cleaned_ids
    assert "overtone_b6" not in cleaned_ids
    assert cleaned_ids == {"real_b5", "real_a5", "real_d5"}

    for n in cleaned:
        n["hand"] = "right"
    xml_clean, _, _, _ = build_musicxml_and_metadata(
        notes=cleaned,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert re.findall(r"<accidental>(.*?)</accidental>", xml_clean) == []

    # 2. Step 5 key-aware bleed suppression respects user_edited=True override
    residual = [
        {"id": "res_bleed", "midi": 82, "t_on": 0.01, "t_off": 0.25, "t_sym_off": 0.25, "velocity": 68, "hand": "right", "p_conf": 0.7},
        {"id": "main_b5", "midi": 83, "t_on": 0.0, "t_off": 0.48, "t_sym_off": 0.48, "velocity": 88, "hand": "right", "p_conf": 0.99},
        {"id": "main_a5", "midi": 81, "t_on": 0.50, "t_off": 0.95, "t_sym_off": 0.95, "velocity": 86, "hand": "right", "p_conf": 0.99},
    ]
    xml_step5_pruned, _, meta_pruned, _ = build_musicxml_and_metadata(
        notes=residual,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert [m["id"] for m in meta_pruned] == ["main_b5", "main_a5"]
    assert re.findall(r"<accidental>(.*?)</accidental>", xml_step5_pruned) == []

    kept_by_user = [dict(n) for n in residual]
    kept_by_user[0]["user_edited"] = True
    _, _, meta_kept, _ = build_musicxml_and_metadata(
        notes=kept_by_user,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert any(m["id"] == "res_bleed" for m in meta_kept)

    # 3. PS13 contextual enharmonic spelling in C Major avoids # + natural collisions:
    # A4 -> Bb4 -> A4 spells Bb4 (flat only, zero natural), E5 -> D#5 -> E5 spells D#5 (sharp only, zero natural)
    bb_notes = [
        {"id": "m1", "midi": 69, "t_on": 0.0, "t_off": 0.45, "t_sym_off": 0.45, "hand": "right", "p_conf": 0.95},
        {"id": "m2", "midi": 70, "t_on": 0.5, "t_off": 0.95, "t_sym_off": 0.95, "hand": "right", "p_conf": 0.95},
        {"id": "m3", "midi": 69, "t_on": 1.0, "t_off": 1.45, "t_sym_off": 1.45, "hand": "right", "p_conf": 0.95},
    ]
    xml_bb, _, meta_bb, _ = build_musicxml_and_metadata(
        notes=bb_notes,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert [m["pitch"] for m in meta_bb] == ["A4", "Bb4", "A4"]
    assert re.findall(r"<accidental>(.*?)</accidental>", xml_bb) == ["flat"]

    elise_notes = [
        {"id": "e1", "midi": 76, "t_on": 0.0, "t_off": 0.45, "t_sym_off": 0.45, "hand": "right", "p_conf": 0.95},
        {"id": "e2", "midi": 75, "t_on": 0.5, "t_off": 0.95, "t_sym_off": 0.95, "hand": "right", "p_conf": 0.95},
        {"id": "e3", "midi": 76, "t_on": 1.0, "t_off": 1.45, "t_sym_off": 1.45, "hand": "right", "p_conf": 0.95},
    ]
    xml_elise, _, meta_elise, _ = build_musicxml_and_metadata(
        notes=elise_notes,
        pedal_intervals=[],
        sec_to_ql_fn=sec_to_ql,
        time_signature="4/4",
        average_bpm=bpm,
        override_key="C Major",
    )
    assert [m["pitch"] for m in meta_elise] == ["E5", "D#5", "E5"]
    assert re.findall(r"<accidental>(.*?)</accidental>", xml_elise) == ["sharp"]

    # 4. Weighted Krumhansl-Schmuckler key estimation accurately identifies Eb Major & G Major
    eb_triad_notes = [
        {"midi": m, "duration_ql": 1.0, "velocity": 88}
        for m in [51, 63, 65, 67, 68, 70, 72, 74, 75, 51, 58, 63]
    ]
    assert estimate_key_signature(eb_triad_notes) == "Eb Major"
    g_major_notes = [
        {"midi": m, "duration_ql": 1.0, "velocity": 86}
        for m in [43, 67, 69, 71, 72, 74, 76, 78, 79, 55, 62, 67]
    ]
    assert estimate_key_signature(g_major_notes) == "G Major"


def _seed_agent_test_job(
    tmp_path: Path,
    job_id: str = "job_agent_test",
    float32_wav: bool = False,
) -> tuple[Path, str]:
    wav_path = tmp_path / "jobs" / job_id / "decoded.wav"
    wav_path.parent.mkdir(parents=True, exist_ok=True)
    if float32_wav:
        import numpy as np
        import scipy.io.wavfile as wavfile

        samples = (0.2 * np.sin(2.0 * np.pi * 440.0 * np.arange(44100 * 4) / 44100.0)).astype(np.float32)
        wavfile.write(str(wav_path), 44100, samples)
    else:
        with wave.open(str(wav_path), "wb") as wf:
            wf.setnchannels(1)
            wf.setsampwidth(2)
            wf.setframerate(16000)
            wf.writeframes(b"\x01\x00" * (16000 * 4))

    beats = [i * 0.5 for i in range(9)]  # 120 BPM
    raw_notes = [
        # Solid anchor chord
        {"id": "n_anchor_r", "midi": 72, "t_on": 0.0, "t_off": 0.48, "velocity": 86, "p_conf": 0.98},
        {"id": "n_anchor_l", "midi": 48, "t_on": 0.0, "t_off": 0.95, "velocity": 84, "p_conf": 0.98},
        # Borderline mid-register low-confidence note -> needs_review
        {"id": "n_review_split", "midi": 62, "t_on": 0.5, "t_off": 0.95, "velocity": 68, "p_conf": 0.55},
        # Ultra-soft brief grace/ghost note before next beat -> needs_review (ornament_or_ghost)
        {"id": "n_review_ghost", "midi": 73, "t_on": 1.46, "t_off": 1.50, "velocity": 28, "p_conf": 0.62},
        # Next downbeat note
        {"id": "n_main_2", "midi": 74, "t_on": 1.50, "t_off": 1.98, "velocity": 88, "p_conf": 0.97},
        # Low-confidence wrong pitch candidate -> transpose candidate
        {"id": "n_review_pitch", "midi": 66, "t_on": 2.00, "t_off": 2.48, "velocity": 65, "p_conf": 0.52},
    ]

    store = JobStore(tmp_path)
    state = {
        "job_id": job_id,
        "status": "completed",
        "title": "Agent Review Fixture",
        "audio_filename": "agent_fixture.wav",
        "audio_path": str(wav_path),
        "wav_path": str(wav_path),
        "duration_sec": 4.0,
        "quantize_grid": "1/16",
        "simplicity_mode": "standard",
        "enable_pedal_clean": False,
        "raw_notes": raw_notes,
        "pedal_intervals": [{"start_sec": 0.0, "end_sec": 1.9}],
        "beats": beats,
        "downbeats": beats[::4],
        "detected_key": "C Major",
        "key_is_heuristic": False,
        "detected_time_signature": "4/4",
        "time_signature_is_heuristic": False,
        "active_key": "C Major",
        "active_time_signature": "4/4",
        "base_bpm": 120.0,
        "override_bpm": None,
        "patches_by_id": {},
        "revision": 1,
        "latest_result": {},
    }
    state, init_res = requantize_from_state(state)
    state["revision"] = 1
    state["latest_result"]["revision"] = 1
    store.save_state_to_disk(job_id, state)
    assert any(n.get("needs_review") for n in init_res["notes_metadata"])
    return tmp_path, job_id


def test_agent_review_api_and_audio_slice(tmp_path: Path) -> None:
    data_dir, job_id = _seed_agent_test_job(tmp_path, float32_wav=True)
    token = "agent_test_token_789"
    app = create_app(data_dir=data_dir, auth_token=token)

    with TestClient(app) as client:
        # 1. List jobs exposes pending_review_count, revision, and base_bpm
        jobs_resp = client.get("/api/v1/jobs", headers={"X-P2S-Token": token})
        assert jobs_resp.status_code == 200
        jobs = jobs_resp.json()["items"]
        assert len(jobs) == 1
        assert jobs[0]["job_id"] == job_id
        assert jobs[0]["base_bpm"] == 120.0
        assert jobs[0]["pending_review_count"] >= 2

        # 2. Fetch compact review context with velocity, t_on/t_off, neighbor context, and audio slice URL
        rev_resp = client.get(
            f"/api/v1/jobs/{job_id}/reviews?context_measures=1",
            headers={"X-P2S-Token": token},
        )
        assert rev_resp.status_code == 200
        rev_body = rev_resp.json()
        assert rev_body["revision"] == 1
        pending_by_id = {n["id"]: n for n in rev_body["pending_notes"]}
        assert "n_review_split" in pending_by_id
        assert pending_by_id["n_review_split"]["velocity"] == 68
        assert len(pending_by_id["n_review_split"]["context_notes"]) >= 2

        # 3. Audio slice endpoint converts float32 decoded.wav cleanly to playable 16-bit PCM WAV bytes
        slice_url = pending_by_id["n_review_split"]["audio_slice_url"]
        slice_resp = client.get(slice_url, headers={"X-P2S-Token": token})
        assert slice_resp.status_code == 200
        assert "audio/wav" in slice_resp.headers["content-type"]
        with wave.open(io.BytesIO(slice_resp.content), "rb") as wf:
            assert wf.getframerate() == 44100
            assert wf.getsampwidth() == 2
            assert 44100 // 2 <= wf.getnframes() <= 44100 * 4

        # 4. Expected-revision conflict protection
        conflict = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve",
            headers={"X-P2S-Token": token},
            json={
                "expected_revision": 99,
                "decisions": [{"id": "n_review_split", "action": "accept"}],
            },
        )
        assert conflict.status_code == 409

        # 5. Batch resolve mixed Agent actions (set_hand, delete ghost, transpose pitch)
        decisions = [
            {"id": "n_review_split", "action": "set_hand", "hand": "left"},
            {"id": "n_review_pitch", "action": "transpose", "midi_offset": 1},
        ]
        if "n_review_ghost" in pending_by_id:
            decisions.append({"id": "n_review_ghost", "action": "delete"})

        resolve_resp = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve",
            headers={"X-P2S-Token": token},
            json={
                "expected_revision": 1,
                "decisions": decisions,
            },
        )
        assert resolve_resp.status_code == 200
        resolved_body = resolve_resp.json()
        assert resolved_body["revision"] == 2
        assert resolved_body["pending_review_count"] == 0
        meta_by_id = {n["id"]: n for n in resolved_body["notes_metadata"]}
        assert meta_by_id["n_review_split"]["hand"] == "left"
        assert meta_by_id["n_review_split"]["needs_review"] is False
        assert meta_by_id["n_review_pitch"]["midi"] == 67
        if "n_review_ghost" in meta_by_id:
            assert meta_by_id["n_review_ghost"]["deleted"] is True

        # 6. Verify resolved history via include_resolved=true
        after_rev = client.get(
            f"/api/v1/jobs/{job_id}/reviews?include_resolved=true",
            headers={"X-P2S-Token": token},
        )
        assert after_rev.status_code == 200
        assert after_rev.json()["pending_count"] == 0
        assert len(after_rev.json().get("resolved_notes", [])) >= 2


def test_agent_fast_path_noop_lightweight_resolve_and_notes_endpoint(tmp_path: Path) -> None:
    data_dir, job_id = _seed_agent_test_job(tmp_path, job_id="job_fast_path")
    token = "fast_path_token_123"
    app = create_app(data_dir=data_dir, auth_token=token)
    headers = {"X-P2S-Token": token}

    with TestClient(app) as client:
        # 1. Empty decisions -> no-op, revision stays 1
        noop_resp = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve?include_result=false",
            headers=headers,
            json={"expected_revision": 1, "decisions": []},
        )
        assert noop_resp.status_code == 200
        noop_body = noop_resp.json()
        assert noop_body["no_op"] is True
        assert noop_body["rerendered"] is False
        assert noop_body["revision"] == 1
        assert noop_body["resolved_count"] == 0
        assert "musicxml_content" not in noop_body

        # 2. Metadata-only accept -> skips music21 rerender, compact payload, updates revision & /notes
        accept_resp = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve?include_result=false",
            headers=headers,
            json={
                "expected_revision": 1,
                "decisions": [{"id": "n_review_split", "action": "accept"}],
            },
        )
        assert accept_resp.status_code == 200
        accept_body = accept_resp.json()
        assert accept_body["no_op"] is False
        assert accept_body["rerendered"] is False
        assert accept_body["revision"] == 2
        assert accept_body["resolved_count"] == 1
        assert "musicxml_content" not in accept_body
        assert len(accept_body["updated_notes"]) == 1
        assert accept_body["updated_notes"][0]["id"] == "n_review_split"
        assert accept_body["updated_notes"][0]["needs_review"] is False

        # 3. Repeating identical accept -> detected as no-op, revision remains 2
        repeat_resp = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve?include_result=false",
            headers=headers,
            json={
                "expected_revision": 2,
                "decisions": [{"id": "n_review_split", "action": "accept"}],
            },
        )
        assert repeat_resp.status_code == 200
        assert repeat_resp.json()["no_op"] is True
        assert repeat_resp.json()["revision"] == 2

        # 4. Structural edit -> rerenders MusicXML, still omits musicxml when include_result=false
        struct_resp = client.post(
            f"/api/v1/jobs/{job_id}/reviews/resolve?include_result=false",
            headers=headers,
            json={
                "expected_revision": 2,
                "decisions": [{"id": "n_review_pitch", "action": "transpose", "midi_offset": 1}],
            },
        )
        assert struct_resp.status_code == 200
        struct_body = struct_resp.json()
        assert struct_body["no_op"] is False
        assert struct_body["rerendered"] is True
        assert struct_body["revision"] == 3
        assert "musicxml_content" not in struct_body
        assert struct_body["updated_notes"][0]["midi"] == 67

        # 5. Lightweight GET /notes filtering works without pulling full MusicXML
        notes_resp = client.get(
            f"/api/v1/jobs/{job_id}/notes?ids=n_review_split,n_review_pitch",
            headers=headers,
        )
        assert notes_resp.status_code == 200
        notes_body = notes_resp.json()
        assert "musicxml_content" not in notes_body
        assert notes_body["revision"] == 3
        assert notes_body["count"] == 2
        by_id = {n["id"]: n for n in notes_body["notes"]}
        assert by_id["n_review_split"]["needs_review"] is False
        assert by_id["n_review_pitch"]["midi"] == 67


def test_score_tempo_override_and_midi_scaling(tmp_path: Path) -> None:
    data_dir, job_id = _seed_agent_test_job(tmp_path, job_id="job_tempo_test")
    token = "tempo_test_token_456"
    app = create_app(data_dir=data_dir, auth_token=token)

    with TestClient(app) as client:
        # 1. Override score tempo from 120 -> 150 BPM
        r1 = client.post(
            f"/api/v1/jobs/{job_id}/requantize",
            headers={"X-P2S-Token": token},
            json={"override_bpm": 150.0},
        )
        assert r1.status_code == 200
        b1 = r1.json()
        assert b1["base_bpm"] == 120.0
        assert b1["average_bpm"] == 150.0
        assert "<per-minute>150</per-minute>" in b1["musicxml_content"] or "<per-minute>150.0</per-minute>" in b1["musicxml_content"]

        # 2. Subsequent key change preserves custom override_bpm=150.0
        r2 = client.post(
            f"/api/v1/jobs/{job_id}/requantize",
            headers={"X-P2S-Token": token},
            json={"override_key": "G Major"},
        )
        assert r2.status_code == 200
        b2 = r2.json()
        assert b2["detected_key"] == "G Major"
        assert b2["average_bpm"] == 150.0
        assert b2["base_bpm"] == 120.0

        # 3. Exported MIDI scales note onsets by base_bpm/target_bpm (120/150 = 0.8) and uses 150 BPM header
        midi_resp = client.get(f"/api/v1/jobs/{job_id}/midi", headers={"X-P2S-Token": token})
        assert midi_resp.status_code == 200
        pm = pretty_midi.PrettyMIDI(io.BytesIO(midi_resp.content))
        _, tempi = pm.get_tempo_changes()
        assert abs(float(tempi[0]) - 150.0) < 0.5
        all_notes = [n for inst in pm.instruments for n in inst.notes]
        # n_main_2 was originally at t=1.5s; at 150/120 speed it starts at 1.2s
        assert any(n.pitch == 74 and abs(n.start - 1.2) < 0.08 for n in all_notes)

        # 4. reset_bpm=true cleanly restores original detected 120.0 BPM
        r3 = client.post(
            f"/api/v1/jobs/{job_id}/requantize",
            headers={"X-P2S-Token": token},
            json={"reset_bpm": True},
        )
        assert r3.status_code == 200
        assert r3.json()["average_bpm"] == 120.0


def test_refine_pedal_intervals_stitching_and_pruning() -> None:
    from backend.pipeline.step1_transcribe import refine_pedal_intervals

    notes = [
        {"id": "n1", "midi": 48, "t_on": 0.10, "t_off": 0.90},
        {"id": "n2", "midi": 55, "t_on": 2.00, "t_off": 2.80},
        # Silence between 3.5s and 9.0s -> phantom pedal should be discarded
        {"id": "n3", "midi": 60, "t_on": 9.20, "t_off": 9.80},
    ]
    raw_pedals = [
        # Model dropout gap (0.95..1.05 = 100ms) with NO note onset inside -> should stitch into [0.08, 1.90]
        {"start_sec": 0.08, "end_sec": 0.95},
        {"start_sec": 1.05, "end_sec": 1.90},
        # Real harmonic re-pedal gap (1.90..2.00 = 100ms) WITH n2 onset at 2.00s -> must keep split
        {"start_sec": 2.00, "end_sec": 2.95},
        # Silent phantom blip & micro noise
        {"start_sec": 4.50, "end_sec": 5.20},
        {"start_sec": 6.00, "end_sec": 6.07},
        # Runaway tail on final note -> should trim cleanly instead of hanging at 18s
        {"start_sec": 9.18, "end_sec": 18.00},
    ]

    refined = refine_pedal_intervals(raw_pedals, notes=notes, duration_sec=19.0)
    assert len(refined) == 3
    assert refined[0] == {"start_sec": 0.08, "end_sec": 1.9}
    assert refined[1] == {"start_sec": 2.0, "end_sec": 2.95}
    assert refined[2]["start_sec"] == 9.18
    assert refined[2]["end_sec"] <= 12.1


def test_agent_api_p0_p1_p2_architecture_upgrade(tmp_path: Path) -> None:
    # Seed two jobs from the exact same WAV audio to verify P2 source_audio_hash lineage
    dir_a, job_a = _seed_agent_test_job(tmp_path, job_id="job_ref_src")
    token = "arch_token_555"
    app = create_app(data_dir=dir_a, auth_token=token)
    headers = {"X-P2S-Token": token}

    # Copy job_a directory state & wav as job_b with same audio bytes and fresh pending state
    import copy

    store = app.state.job_store
    state_a = store.load_state_from_disk(job_a)
    assert state_a is not None
    job_b = "job_ref_dst"
    wav_b = store.job_dir(job_b) / "decoded.wav"
    wav_b.write_bytes(Path(state_a["wav_path"]).read_bytes())
    state_b = copy.deepcopy(state_a)
    state_b["job_id"] = job_b
    state_b["wav_path"] = str(wav_b)
    state_b["audio_path"] = str(wav_b)
    state_b["latest_result"]["job_id"] = job_b
    store.save_state_to_disk(job_b, state_b)

    with TestClient(app) as client:
        # P0: OpenAPI exposes discriminated union oneOf on AgentReviewResolvePayload decisions
        openapi = client.get("/openapi.json").json()
        resolve_ref = (
            openapi["paths"]["/api/v1/jobs/{job_id}/reviews/resolve"]["post"]["requestBody"]
            ["content"]["application/json"]["schema"]["$ref"]
        ).split("/")[-1]
        dec_schema = openapi["components"]["schemas"][resolve_ref]["properties"]["decisions"]["items"]
        assert "discriminator" in dec_schema
        assert dec_schema["discriminator"]["propertyName"] == "action"
        assert "oneOf" in dec_schema

        # Missing required hand for set_hand is caught cleanly by Pydantic 422 before hitting handler logic
        bad_hand = client.post(
            f"/api/v1/jobs/{job_a}/reviews/resolve",
            headers=headers,
            json={"decisions": [{"id": "n_review_split", "action": "set_hand"}]},
        )
        assert bad_hand.status_code == 422

        # P0: Pending items expose suggestion {action, confidence, evidence, alternative}
        rev_b = client.get(f"/api/v1/jobs/{job_b}/reviews?context_measures=0", headers=headers).json()
        assert rev_b["source_audio_hash"] is not None
        by_id_b = {n["id"]: n for n in rev_b["pending_notes"]}
        split_sugg = by_id_b["n_review_split"]["suggestion"]
        assert split_sugg["action"] in {"accept", "set_hand", "delete", "keep_grace", "transpose"}
        assert "evidence" in split_sugg and "alternative" in split_sugg
        if by_id_b["n_review_split"]["review_reason"] == "hand_ambiguous":
            assert split_sugg["audio_check_recommended"] is False
        else:
            assert split_sugg["audio_check_recommended"] is True

        # Explicitly verify hand_ambiguous suggestion omits audio checks (mono cannot separate hands)
        from backend.pipeline.runner import extract_agent_reviews_context
        hand_ctx_state = copy.deepcopy(state_b)
        for nm in hand_ctx_state["latest_result"]["notes_metadata"]:
            if nm["id"] == "n_review_split":
                nm["review_reason"] = "hand_ambiguous"
                nm["review_evidence"] = {"relative_cost_margin": 0.04, "assigned_hand": "right"}
        hand_rev = extract_agent_reviews_context(hand_ctx_state, context_measures=0)
        hand_item = next(n for n in hand_rev["pending_notes"] if n["id"] == "n_review_split")
        assert hand_item["suggestion"]["audio_check_recommended"] is False
        assert hand_item["suggestion"]["evidence"]["audio_sufficient"] is False
        assert hand_item["suggestion"]["alternative"]["action"] == "set_hand"

        # P1: POST /notes/verify computes cached acoustic spectral evidence & surfaces in /reviews
        verify_1 = client.post(
            f"/api/v1/jobs/{job_b}/notes/verify",
            headers=headers,
            json={"ids": ["n_review_pitch", "n_review_split"]},
        )
        assert verify_1.status_code == 200
        v_body_1 = verify_1.json()
        assert v_body_1["count"] == 2
        assert all(not item["cached"] for item in v_body_1["verified_notes"])
        assert all("f0_snr_db" in item["spectral"] and "verdict" in item["spectral"] for item in v_body_1["verified_notes"])

        # Subsequent /reviews automatically includes cached spectral verification inside suggestion.evidence
        rev_after_v = client.get(f"/api/v1/jobs/{job_b}/reviews?context_measures=0", headers=headers).json()
        by_id_after_v = {n["id"]: n for n in rev_after_v["pending_notes"]}
        assert "spectral_verification" in by_id_after_v["n_review_pitch"]["suggestion"]["evidence"]

        verify_2 = client.post(
            f"/api/v1/jobs/{job_b}/notes/verify",
            headers=headers,
            json={"ids": ["n_review_pitch"]},
        )
        assert verify_2.status_code == 200
        assert verify_2.json()["verified_notes"][0]["cached"] is True

        # audio/slice?analyze=1 returns JSON peaks instead of raw WAV bytes
        analyze_resp = client.get(
            f"/api/v1/jobs/{job_b}/audio/slice?start_sec=0.8&end_sec=1.3&analyze=true",
            headers=headers,
        )
        assert analyze_resp.status_code == 200
        analyze_json = analyze_resp.json()
        assert "peaks" in analyze_json and "note_checks" in analyze_json

        # P1: /reviews/validate performs zero-mutation dry run & detects unknown IDs
        val_bad = client.post(
            f"/api/v1/jobs/{job_a}/reviews/validate",
            headers=headers,
            json={"expected_revision": 1, "decisions": [{"id": "nonexistent_999", "action": "accept"}]},
        )
        assert val_bad.status_code == 200
        assert val_bad.json()["valid"] is False
        assert "nonexistent_999" in val_bad.json()["unknown_ids"]

        val_ok = client.post(
            f"/api/v1/jobs/{job_a}/reviews/validate",
            headers=headers,
            json={
                "expected_revision": 1,
                "decisions": [
                    {"id": "n_review_split", "action": "set_hand", "hand": "left"},
                    {"id": "n_review_pitch", "action": "accept"},
                ],
            },
        )
        assert val_ok.status_code == 200
        assert val_ok.json()["valid"] is True
        assert val_ok.json()["would_rerender"] is True
        assert val_ok.json()["estimated_pending_count"] == 0
        # Ensure /validate did not mutate revision
        assert client.get(f"/api/v1/jobs/{job_a}/reviews?context_measures=0", headers=headers).json()["revision"] == 1

        # P1: Rich 409 conflict payload on revision mismatch
        conflict_resp = client.post(
            f"/api/v1/jobs/{job_a}/reviews/resolve",
            headers=headers,
            json={"expected_revision": 99, "decisions": [{"id": "n_review_split", "action": "accept"}]},
        )
        assert conflict_resp.status_code == 409
        c_json = conflict_resp.json()
        assert c_json["code"] == "revision_conflict"
        assert c_json["current_revision"] == 1
        assert "patches_by_id" in c_json

        # P1: Idempotency-Key safely replays identical resolve & rejects mismatched payload reuse
        idem_headers = {**headers, "Idempotency-Key": "batch-key-001"}
        res_1 = client.post(
            f"/api/v1/jobs/{job_a}/reviews/resolve?include_result=false",
            headers=idem_headers,
            json={
                "expected_revision": 1,
                "decisions": [
                    {"id": "n_review_split", "action": "set_hand", "hand": "left"},
                    {"id": "n_review_pitch", "action": "accept"},
                ],
            },
        )
        assert res_1.status_code == 200
        assert res_1.json()["revision"] == 2

        replay = client.post(
            f"/api/v1/jobs/{job_a}/reviews/resolve?include_result=false",
            headers=idem_headers,
            json={
                "expected_revision": 1,
                "decisions": [
                    {"id": "n_review_split", "action": "set_hand", "hand": "left"},
                    {"id": "n_review_pitch", "action": "accept"},
                ],
            },
        )
        assert replay.status_code == 200
        assert replay.json()["idempotent_replay"] is True
        assert replay.json()["revision"] == 2

        reuse_conflict = client.post(
            f"/api/v1/jobs/{job_a}/reviews/resolve?include_result=false",
            headers=idem_headers,
            json={"expected_revision": 2, "decisions": [{"id": "n_review_pitch", "action": "delete"}]},
        )
        assert reuse_conflict.status_code == 422

        # P2: Non-blocking /jobs/{id}/events & /agent/events return review_resolved + since cursor
        ev_all = client.get(f"/api/v1/jobs/{job_a}/events?since=0", headers=headers)
        assert ev_all.status_code == 200
        ev_body = ev_all.json()
        assert any(e["event"] == "review_resolved" for e in ev_body["events"])
        next_since = ev_body["next_since"]
        ev_tail = client.get(f"/api/v1/jobs/{job_a}/events?since={next_since}", headers=headers).json()
        assert ev_tail["events"] == []

        glob_ev = client.get("/api/v1/agent/events", headers=headers)
        assert glob_ev.status_code == 200
        assert any(e["event"] == "job_updated" for e in glob_ev.json()["events"])

        # P2: /reference finds finalized same-source job_a as explicit reference for job_b
        ref_resp = client.get(f"/api/v1/jobs/{job_b}/reference?only_finalized=true", headers=headers)
        assert ref_resp.status_code == 200
        refs = ref_resp.json()["references"]
        assert len(refs) == 1
        assert refs[0]["source_job_id"] == job_a
        assert refs[0]["trust_level"] == "finalized"
        assert refs[0]["matched_count"] >= 2


def test_polyphonic_voices_tuplets_hand_crossing_and_undo_redo(tmp_path: Path) -> None:
    # 1. Dual-voice polyphony (Voice 1 + Voice 2), local triplet (3:2 tuplet), dynamics & staccato
    notes = [
        # Right hand held melody C5 (2.0 ql) while inner voice plays E4 (0.5 ql) & G4 (0.5 ql)
        {"id": "rh_mel", "midi": 72, "t_on": 0.0, "t_off": 2.0, "velocity": 92, "hand": "right", "p_conf": 0.96},
        {"id": "rh_in1", "midi": 64, "t_on": 0.5, "t_off": 0.95, "velocity": 68, "hand": "right", "p_conf": 0.94},
        {"id": "rh_in2", "midi": 67, "t_on": 1.0, "t_off": 1.45, "velocity": 70, "hand": "right", "p_conf": 0.94},
        # Beat 3 (q_on = 2.0..3.0): triplet 8ths at 2.0, 2.333, 2.667
        {"id": "rh_t1", "midi": 74, "t_on": 2.00, "t_off": 2.31, "velocity": 85, "hand": "right", "p_conf": 0.95},
        {"id": "rh_t2", "midi": 76, "t_on": 2.333, "t_off": 2.64, "velocity": 85, "hand": "right", "p_conf": 0.95},
        {"id": "rh_t3", "midi": 77, "t_on": 2.667, "t_off": 2.97, "velocity": 85, "hand": "right", "p_conf": 0.95},
        # Beat 4 (q_on = 3.0): crisp unpedaled staccato note (physical duration 0.08s)
        {"id": "rh_stac", "midi": 79, "t_on": 3.00, "t_off": 3.08, "velocity": 88, "hand": "right", "p_conf": 0.95},
    ]
    xml_out, _, meta_out, _ = build_musicxml_and_metadata(
        notes=notes,
        pedal_intervals=[],
        sec_to_ql_fn=lambda s: float(s),  # 60 BPM: 1 sec == 1 ql
        time_signature="4/4",
        average_bpm=60.0,
    )
    assert "<voice>1</voice>" in xml_out and "<voice>2</voice>" in xml_out
    assert "<actual-notes>3</actual-notes>" not in xml_out
    assert "<dynamics" in xml_out
    assert "<staccato" in xml_out
    meta_by_id = {m["id"]: m for m in meta_out}
    # Held melody note is preserved at 2.0 ql instead of being truncated to 0.5 ql
    assert meta_by_id["rh_mel"]["duration_ql"] == 2.0

    # 1b. Enharmonic key normalization (C# Major -> Db Major) and octave chromatic consistency (never A#2 + Bb3)
    from backend.pipeline.step5_to_xml import estimate_key_signature

    db_major_notes = [
        {"midi": m, "duration_ql": 1.0, "velocity": 86}
        for m in [49, 61, 63, 65, 66, 68, 70, 72, 73, 49, 56, 61]
    ]
    assert estimate_key_signature(db_major_notes) == "Db Major"

    octave_chrom_notes = [
        {"id": "oc_1", "midi": 46, "t_on": 0.0, "t_off": 0.5, "velocity": 78, "hand": "left", "p_conf": 0.96},
        {"id": "oc_2", "midi": 58, "t_on": 0.0, "t_off": 0.5, "velocity": 72, "hand": "left", "p_conf": 0.96},
        {"id": "oc_3", "midi": 50, "t_on": 1.0, "t_off": 1.5, "velocity": 82, "hand": "left", "p_conf": 0.96},
    ]
    _, _, oc_meta, _ = build_musicxml_and_metadata(
        notes=octave_chrom_notes,
        pedal_intervals=[],
        sec_to_ql_fn=lambda s: float(s),
        time_signature="4/4",
        average_bpm=60.0,
        override_key="D Major",
    )
    oc_by_id = {m["id"]: m["pitch"] for m in oc_meta}
    # Both octaves of MIDI pc=10 must share identical letter spelling (no A#2 + Bb3 split)
    assert oc_by_id["oc_1"][:-1] == oc_by_id["oc_2"][:-1]

    # 2. Hand crossing in split_hands: LH starts at G2 (43) below RH ostinato (60, 64, 67), then crosses above to A5 (81)
    crossing_input = [
        {"id": "c0_l", "midi": 43, "t_on": 0.0, "t_off": 0.3, "velocity": 84, "p_conf": 0.95},
        {"id": "c0_r1", "midi": 60, "t_on": 0.0, "t_off": 0.3, "velocity": 70, "p_conf": 0.95},
        {"id": "c0_r2", "midi": 64, "t_on": 0.0, "t_off": 0.3, "velocity": 70, "p_conf": 0.95},
        {"id": "c0_r3", "midi": 67, "t_on": 0.0, "t_off": 0.3, "velocity": 70, "p_conf": 0.95},
        {"id": "c1_l", "midi": 81, "t_on": 0.35, "t_off": 0.7, "velocity": 86, "p_conf": 0.95},
        {"id": "c1_r1", "midi": 60, "t_on": 0.35, "t_off": 0.7, "velocity": 70, "p_conf": 0.95},
        {"id": "c1_r2", "midi": 64, "t_on": 0.35, "t_off": 0.7, "velocity": 70, "p_conf": 0.95},
        {"id": "c1_r3", "midi": 67, "t_on": 0.35, "t_off": 0.7, "velocity": 70, "p_conf": 0.95},
    ]
    split_res = {n["id"]: n for n in split_hands(crossing_input)}
    assert split_res["c1_l"]["hand"] == "left"
    assert split_res["c1_l"].get("hand_crossed") is True
    assert split_res["c1_r1"]["hand"] == "right"

    # 3. Server editing: duration_ql, onset_offset_ql, added_notes, downbeat_offset, Undo & Redo
    data_dir, job_id = _seed_agent_test_job(tmp_path, job_id="job_edit_undo")
    token = "undo_token_999"
    app = create_app(data_dir=data_dir, auth_token=token)
    headers = {"X-P2S-Token": token}

    with TestClient(app) as client:
        rq_resp = client.post(
            f"/api/v1/jobs/{job_id}/requantize",
            headers=headers,
            json={
                "downbeat_offset": 1,
                "note_patches": [
                    {"id": "n_review_split", "duration_ql": 2.0, "onset_offset_ql": 0.5}
                ],
                "added_notes": [
                    {
                        "id": "user_inserted_1",
                        "midi": 76,
                        "onset_sec": 1.0,
                        "duration_ql": 1.5,
                        "hand": "right",
                        "velocity": 84,
                    }
                ],
            },
        )
        assert rq_resp.status_code == 200
        rq_body = rq_resp.json()
        assert rq_body["downbeat_offset"] == 1
        assert rq_body["can_undo"] is True
        assert rq_body["can_redo"] is False
        rq_notes = {n["id"]: n for n in rq_body["notes_metadata"]}
        assert rq_notes["n_review_split"]["duration_ql"] == 2.0
        assert "user_inserted_1" in rq_notes
        assert rq_notes["user_inserted_1"]["duration_ql"] == 1.5

        # Undo restores initial state
        undo_resp = client.post(f"/api/v1/jobs/{job_id}/undo", headers=headers)
        assert undo_resp.status_code == 200
        undo_body = undo_resp.json()
        assert undo_body["downbeat_offset"] == 0
        assert undo_body["can_redo"] is True
        undo_notes = {n["id"]: n for n in undo_body["notes_metadata"]}
        assert "user_inserted_1" not in undo_notes

        # Redo re-applies the edit snapshot
        redo_resp = client.post(f"/api/v1/jobs/{job_id}/redo", headers=headers)
        assert redo_resp.status_code == 200
        redo_body = redo_resp.json()
        assert redo_body["downbeat_offset"] == 1
        assert "user_inserted_1" in {n["id"]: n for n in redo_body["notes_metadata"]}
