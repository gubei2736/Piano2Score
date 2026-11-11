"""Step 0: Audio path security validation and LGPL FFmpeg decoding."""

from __future__ import annotations

import os
import platform
import stat
import subprocess
from pathlib import Path
from typing import Optional

ALLOWED_EXTENSIONS = {".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aac"}

# Reserved Windows device base names that must never be opened as audio files.
_WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


class AudioSecurityError(ValueError):
    """Raised when an input audio path fails extension, file-type, or magic-byte checks."""


class AudioDecodeError(RuntimeError):
    """Raised when bundled FFmpeg fails to decode the audio input."""


def _is_valid_audio_magic(header: bytes) -> bool:
    """Validate first 12 bytes against common audio container magic signatures."""
    if len(header) < 4:
        return False

    # WAV: RIFF....WAVE
    if len(header) >= 12 and header[0:4] == b"RIFF" and header[8:12] == b"WAVE":
        return True
    # FLAC: fLaC
    if header[0:4] == b"fLaC":
        return True
    # Ogg: OggS
    if header[0:4] == b"OggS":
        return True
    # MP4 / M4A / AAC-in-MP4: ....ftyp
    if len(header) >= 8 and header[4:8] == b"ftyp":
        return True
    # MP3 with ID3v2 tag
    if header[0:3] == b"ID3":
        return True
    # Raw ADIF AAC
    if header[0:4] == b"ADIF":
        return True
    # Raw MP3 frame sync (0xFFE0 mask, MPEG audio layer I/II/III) or ADTS AAC (0xFFF0 mask)
    if header[0] == 0xFF and (header[1] & 0xE0) == 0xE0:
        return True

    return False


def validate_audio_path(audio_path: str | Path) -> Path:
    """Validate audio path extension, non-symlink regular file status, and magic bytes."""
    raw = str(audio_path)
    if raw.startswith("\\\\.\\") or raw.startswith("\\\\?\\"):
        raise AudioSecurityError("Device paths are not permitted.")

    candidate = Path(raw)
    stem_upper = candidate.stem.upper()
    if stem_upper in _WINDOWS_RESERVED_NAMES:
        raise AudioSecurityError(f"Reserved device name not allowed: {candidate.name}")

    ext = candidate.suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise AudioSecurityError(
            f"Unsupported audio extension '{ext}'. Allowed: {sorted(ALLOWED_EXTENSIONS)}"
        )

    # Reject symlinks anywhere along the path and verify regular file status.
    if candidate.is_symlink():
        raise AudioSecurityError("Symbolic links are not permitted for audio input.")

    abs_path = Path(os.path.abspath(raw))
    for parent in [abs_path, *abs_path.parents]:
        if parent.is_symlink():
            raise AudioSecurityError("Symbolic link parent directory is not permitted.")

    if not abs_path.exists():
        raise AudioSecurityError(f"Audio file does not exist: {abs_path}")

    st = os.lstat(abs_path)
    if not stat.S_ISREG(st.st_mode):
        raise AudioSecurityError("Input path is not a regular file.")

    with open(abs_path, "rb") as fh:
        header = fh.read(12)

    if not _is_valid_audio_magic(header):
        raise AudioSecurityError(
            f"File header failed audio magic-byte verification: {abs_path.name}"
        )

    return abs_path


def resolve_bundled_ffmpeg(explicit_path: Optional[str | Path] = None) -> Path:
    """Locate the bundled LGPL shared FFmpeg binary without falling back to global PATH."""
    candidates: list[Path] = []
    if explicit_path:
        candidates.append(Path(explicit_path))

    env_path = os.environ.get("P2S_FFMPEG_PATH")
    if env_path:
        candidates.append(Path(env_path))

    repo_root = Path(__file__).resolve().parents[2]
    sys_name = platform.system().lower()
    if sys_name == "windows":
        candidates.append(repo_root / "resources" / "bin" / "win-x64" / "ffmpeg.exe")
        # Packaged Electron extraResources path layout
        candidates.append(repo_root.parent / "bin" / "win-x64" / "ffmpeg.exe")
    elif sys_name == "darwin":
        candidates.append(repo_root / "resources" / "bin" / "mac-arm64" / "ffmpeg")
        candidates.append(repo_root.parent / "bin" / "mac-arm64" / "ffmpeg")
    else:
        candidates.append(repo_root / "resources" / "bin" / "linux-x64" / "ffmpeg")

    for candidate in candidates:
        if candidate.is_file():
            return candidate

    raise FileNotFoundError(
        "Bundled LGPL FFmpeg binary not found. Run scripts/fetch_models.py first "
        "or set P2S_FFMPEG_PATH."
    )


def decode_audio_to_wav(
    audio_path: str | Path,
    output_wav_path: str | Path,
    ffmpeg_path: Optional[str | Path] = None,
) -> Path:
    """Validate and decode an audio file to 44100 Hz, Mono, float32 PCM WAV."""
    validated_input = validate_audio_path(audio_path)
    ffmpeg_bin = resolve_bundled_ffmpeg(ffmpeg_path)
    out_path = Path(output_wav_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)

    env = os.environ.copy()
    bin_dir = str(ffmpeg_bin.parent)
    env["PATH"] = bin_dir + os.pathsep + env.get("PATH", "")

    cmd = [
        str(ffmpeg_bin),
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(validated_input),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "44100",
        "-c:a",
        "pcm_f32le",
        str(out_path),
    ]

    proc = subprocess.run(
        cmd,
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0 or not out_path.is_file() or out_path.stat().st_size < 44:
        raise AudioDecodeError(
            f"FFmpeg decode failed (code={proc.returncode}): {proc.stderr.strip()}"
        )

    return out_path
