"""Fetch and SHA256-verify offline models and LGPLv2.1 shared FFmpeg binaries."""

from __future__ import annotations

import argparse
import hashlib
import importlib.resources
import json
import os
import shutil
import sys
import urllib.request
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
RESOURCES_DIR = REPO_ROOT / "resources"
MODELS_DIR = RESOURCES_DIR / "models"
BIN_DIR = RESOURCES_DIR / "bin"

TRANSKUN_WEIGHT_SHA256 = "50a80010effc2a59ffcd068a95cd2b29bd7f23a27a3515bc3ccd209c89a3d44c"
BEAT_THIS_CKPT_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt"
BEAT_THIS_CKPT_SHA256 = "8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331"

# Pinned immutable BtbN LGPLv2.1 shared release archive for reproducible SHA256 verification.
FFMPEG_WIN64_ARCHIVE = "ffmpeg-n8.1.3-35-gf1acb0a266-win64-lgpl-shared-8.1.zip"
FFMPEG_WIN64_URL = (
    "https://github.com/BtbN/FFmpeg-Builds/releases/download/"
    f"autobuild-2026-11-11-12-39/{FFMPEG_WIN64_ARCHIVE}"
)
FFMPEG_WIN64_SHA256 = "f7697c270197c04bf72759c65ada64fcaea663bcb80767c390752d2412ea2dcf"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(1024 * 1024)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path: Path, expected: str, label: str) -> str:
    actual = sha256_file(path)
    if actual.lower() != expected.lower():
        raise RuntimeError(
            f"SHA256 mismatch for {label} ({path}):\n"
            f"  expected: {expected}\n"
            f"  actual:   {actual}"
        )
    print(f"[OK] {label} SHA256 verified: {actual}")
    return actual


def download_file(url: str, dest: Path, label: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = dest.with_suffix(dest.suffix + ".part")
    print(f"[DL] Fetching {label} from {url} ...")
    req = urllib.request.Request(url, headers={"User-Agent": "Piano2Score-Fetcher/1.0"})
    with urllib.request.urlopen(req, timeout=180) as resp, open(tmp_dest, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 256)
    os.replace(tmp_dest, dest)


def ensure_transkun_weights(check_only: bool = False) -> str:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    dst = MODELS_DIR / "transkun_v2.pt"

    if dst.is_file() and sha256_file(dst) == TRANSKUN_WEIGHT_SHA256:
        print(f"[OK] transkun_v2.pt already verified at {dst}")
        return TRANSKUN_WEIGHT_SHA256

    if check_only:
        raise FileNotFoundError(f"Missing or invalid {dst}")

    src = Path(str(importlib.resources.files("transkun") / "pretrained" / "2.0.pt"))
    if not src.is_file():
        raise FileNotFoundError(f"Transkun wheel weight not found at {src}")

    verify_sha256(src, TRANSKUN_WEIGHT_SHA256, "transkun pretrained/2.0.pt")
    shutil.copy2(src, dst)
    return verify_sha256(dst, TRANSKUN_WEIGHT_SHA256, "resources/models/transkun_v2.pt")


def ensure_beat_this_weights(check_only: bool = False) -> str:
    MODELS_DIR.mkdir(parents=True, exist_ok=True)
    dst = MODELS_DIR / "beat_this_final0.ckpt"

    if dst.is_file() and sha256_file(dst) == BEAT_THIS_CKPT_SHA256:
        print(f"[OK] beat_this_final0.ckpt already verified at {dst}")
        return BEAT_THIS_CKPT_SHA256

    if check_only:
        raise FileNotFoundError(f"Missing or invalid {dst}")

    download_file(BEAT_THIS_CKPT_URL, dst, "Beat This! final0.ckpt")
    return verify_sha256(dst, BEAT_THIS_CKPT_SHA256, "resources/models/beat_this_final0.ckpt")


def ensure_ffmpeg_win64(check_only: bool = False) -> dict[str, str]:
    if "lgpl-shared" not in FFMPEG_WIN64_ARCHIVE or "gpl" in FFMPEG_WIN64_ARCHIVE.replace("lgpl", ""):
        raise RuntimeError("Compliance violation: FFmpeg archive must be LGPL shared build.")

    out_dir = BIN_DIR / "win-x64"
    out_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg_exe = out_dir / "ffmpeg.exe"
    license_txt = out_dir / "LICENSE.txt"

    if ffmpeg_exe.is_file() and license_txt.is_file():
        dlls = list(out_dir.glob("*.dll"))
        if dlls:
            print(f"[OK] FFmpeg win-x64 LGPL shared already present ({len(dlls)} DLLs)")
            return {"ffmpeg.exe": sha256_file(ffmpeg_exe)}

    if check_only:
        raise FileNotFoundError(f"Missing bundled FFmpeg win-x64 binaries in {out_dir}")

    cache_root = Path(os.environ.get("PIP_CACHE_DIR", str(RESOURCES_DIR / ".cache"))).parent
    archive_path = cache_root / FFMPEG_WIN64_ARCHIVE
    if not archive_path.is_file() or sha256_file(archive_path) != FFMPEG_WIN64_SHA256:
        download_file(FFMPEG_WIN64_URL, archive_path, FFMPEG_WIN64_ARCHIVE)
    verify_sha256(archive_path, FFMPEG_WIN64_SHA256, FFMPEG_WIN64_ARCHIVE)

    extracted_hashes: dict[str, str] = {}
    with zipfile.ZipFile(archive_path, "r") as zf:
        for member in zf.infolist():
            if member.is_dir():
                continue
            rel_parts = Path(member.filename).parts
            if len(rel_parts) < 2:
                continue
            sub_path = Path(*rel_parts[1:])
            if sub_path == Path("LICENSE.txt") or (
                sub_path.parts[0] == "bin" and sub_path.suffix.lower() in {".exe", ".dll"}
            ):
                # Keep only ffmpeg.exe (plus all DLLs and LICENSE.txt)
                if sub_path.suffix.lower() == ".exe" and sub_path.name.lower() != "ffmpeg.exe":
                    continue
                target_file = out_dir / sub_path.name
                with zf.open(member, "r") as src_f, open(target_file, "wb") as dst_f:
                    shutil.copyfileobj(src_f, dst_f)
                extracted_hashes[sub_path.name] = sha256_file(target_file)

    if not ffmpeg_exe.is_file() or not license_txt.is_file():
        raise RuntimeError("Extracted FFmpeg archive missing ffmpeg.exe or LICENSE.txt")

    print(f"[OK] Extracted {len(extracted_hashes)} FFmpeg LGPL-shared files to {out_dir}")
    return extracted_hashes


def main() -> int:
    parser = argparse.ArgumentParser(description="Fetch and verify Piano2Score models and FFmpeg.")
    parser.add_argument("--check-only", action="store_true", help="Verify existing assets only.")
    args = parser.parse_args()

    transkun_sha = ensure_transkun_weights(check_only=args.check_only)
    beat_sha = ensure_beat_this_weights(check_only=args.check_only)
    ffmpeg_hashes = ensure_ffmpeg_win64(check_only=args.check_only)

    manifest = {
        "transkun_v2.pt": {"sha256": transkun_sha, "license": "MIT"},
        "beat_this_final0.ckpt": {"sha256": beat_sha, "license": "MIT"},
        "ffmpeg_win64_lgpl_shared": {
            "archive": FFMPEG_WIN64_ARCHIVE,
            "archive_sha256": FFMPEG_WIN64_SHA256,
            "license": "LGPLv2.1",
            "files": ffmpeg_hashes,
        },
    }
    manifest_path = RESOURCES_DIR / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"[DONE] Wrote resource manifest to {manifest_path}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
