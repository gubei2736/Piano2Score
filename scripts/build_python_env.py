"""Package isolated Python 3.10.14 runtime using conda-pack and short Windows paths."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
LOCK_FILE = REPO_ROOT / "backend" / "requirements-lock.txt"
DEFAULT_STAGE_PREFIX = Path(r"C:\p2s_env")
DEFAULT_ARCHIVE = REPO_ROOT / "runtime-python.tar.gz"
DEFAULT_UNPACK_OUT = REPO_ROOT / "resources" / "python-runtime"


def _run(cmd: list[str], env: dict[str, str] | None = None) -> None:
    print("[CMD]", " ".join(cmd))
    res = subprocess.run(cmd, env=env, check=False)
    if res.returncode != 0:
        raise RuntimeError(f"Command failed with exit code {res.returncode}: {' '.join(cmd)}")


def _find_conda_bat() -> str:
    candidates = [
        r"D:\Public_Environment\Conda\condabin\conda.bat",
        r"D:\Public_Environment\Conda\Scripts\conda.bat",
    ]
    for c in candidates:
        if Path(c).is_file():
            return c
    found = shutil.which("conda")
    if found:
        return found
    raise FileNotFoundError("Unable to locate conda.bat.")


def build_runtime(
    conda_env_name: str = "piano2score",
    archive_path: Path = DEFAULT_ARCHIVE,
    short_unpack_dir: Path = DEFAULT_STAGE_PREFIX,
    output_dir: Path = DEFAULT_UNPACK_OUT,
    skip_pack: bool = False,
) -> None:
    """Pack a clean Conda/Micromamba Python 3.10.14 runtime without Scripts/activate.bat reliance."""
    if not skip_pack:
        # Ensure conda-pack is installed inside the base/target conda environment
        conda_bat = _find_conda_bat()
        _run(
            [
                conda_bat,
                "run",
                "-n",
                conda_env_name,
                "python",
                "-m",
                "pip",
                "install",
                "--quiet",
                "conda-pack",
            ]
        )
        if archive_path.is_file():
            archive_path.unlink()
        _run(
            [
                conda_bat,
                "run",
                "-n",
                conda_env_name,
                "conda-pack",
                "--ignore-missing-files",
                "-o",
                str(archive_path),
            ]
        )

    if not archive_path.is_file():
        raise FileNotFoundError(f"Packed archive not found: {archive_path}")

    # Unpack into short Windows path first to bypass MAX_PATH 260 issues
    if short_unpack_dir.exists():
        shutil.rmtree(short_unpack_dir)
    short_unpack_dir.mkdir(parents=True, exist_ok=True)

    print(f"[UNPACK] Extracting {archive_path} -> {short_unpack_dir}")
    with tarfile.open(archive_path, "r:gz") as tf:
        tf.extractall(path=short_unpack_dir)

    unpack_bin = short_unpack_dir / "Scripts" / "conda-unpack.exe"
    if unpack_bin.is_file():
        _run([str(unpack_bin)])

    # Mirror unpacked runtime into resources/python-runtime for electron-builder extraResources
    if output_dir.exists():
        shutil.rmtree(output_dir)
    shutil.copytree(short_unpack_dir, output_dir, symlinks=False)
    print(f"[OK] Standalone Python runtime prepared at {output_dir}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Build standalone conda-pack Python runtime.")
    parser.add_argument("--env", default="piano2score", help="Conda environment name to pack.")
    parser.add_argument("--archive", type=Path, default=DEFAULT_ARCHIVE)
    parser.add_argument("--short-dir", type=Path, default=DEFAULT_STAGE_PREFIX)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_UNPACK_OUT)
    parser.add_argument("--skip-pack", action="store_true")
    args = parser.parse_args()

    build_runtime(
        conda_env_name=args.env,
        archive_path=args.archive,
        short_unpack_dir=args.short_dir,
        output_dir=args.output_dir,
        skip_pack=args.skip_pack,
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
