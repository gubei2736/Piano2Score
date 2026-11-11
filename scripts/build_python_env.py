"""Package isolated Python 3.10.14 runtime using conda-pack and short Windows paths."""

from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
LOCK_FILE = REPO_ROOT / "backend" / "requirements-lock.txt"
DEFAULT_STAGE_PREFIX = Path(tempfile.gettempdir()) / "p2s_env"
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


def _resolve_env_prefix_and_python(conda_env_name: str) -> tuple[Path, Path]:
    direct_prefix = Path(r"D:\Public_Environment\Conda\envs") / conda_env_name
    direct_py = direct_prefix / ("python.exe" if sys.platform == "win32" else "bin/python")
    if direct_prefix.is_dir() and direct_py.is_file():
        return direct_prefix, direct_py

    conda_bat = _find_conda_bat()
    out = subprocess.check_output(
        [conda_bat, "run", "-n", conda_env_name, "python", "-c", "import sys; print(sys.prefix)"],
        text=True,
    ).strip()
    prefix = Path(out.splitlines()[-1].strip())
    py = prefix / ("python.exe" if sys.platform == "win32" else "bin/python")
    return prefix, py


def build_runtime(
    conda_env_name: str = "piano2score",
    archive_path: Path = DEFAULT_ARCHIVE,
    short_unpack_dir: Path = DEFAULT_STAGE_PREFIX,
    output_dir: Path = DEFAULT_UNPACK_OUT,
    skip_pack: bool = False,
) -> None:
    """Pack a clean Conda/Micromamba Python 3.10.14 runtime without Scripts/activate.bat reliance."""
    if short_unpack_dir.exists():
        shutil.rmtree(short_unpack_dir)

    try:
        if not skip_pack:
            env_prefix, env_python = _resolve_env_prefix_and_python(conda_env_name)
            env_vars = os.environ.copy()
            conda_bin = str(Path(r"D:\Public_Environment\Conda\condabin"))
            conda_scripts = str(Path(r"D:\Public_Environment\Conda\Scripts"))
            env_vars["PATH"] = os.pathsep.join([conda_bin, conda_scripts, env_vars.get("PATH", "")])

            has_pack = subprocess.run(
                [str(env_python), "-c", "import conda_pack"],
                check=False,
                capture_output=True,
            ).returncode == 0
            if not has_pack:
                _run(
                    [str(env_python), "-m", "pip", "install", "--quiet", "conda-pack"],
                    env=env_vars,
                )
            # Use direct --format no-archive into short Windows path to avoid MAX_PATH & gzip overhead
            conda_pack_bin = env_prefix / ("Scripts/conda-pack.exe" if sys.platform == "win32" else "bin/conda-pack")
            pack_cmd = (
                [str(conda_pack_bin)]
                if conda_pack_bin.is_file()
                else [str(env_python), "-m", "conda_pack.cli"]
            )
            _run(
                pack_cmd
                + [
                    "--prefix",
                    str(env_prefix),
                    "--ignore-missing-files",
                    "--ignore-editable-packages",
                    "--format",
                    "no-archive",
                    "-o",
                    str(short_unpack_dir),
                ],
                env=env_vars,
            )
        else:
            if not archive_path.is_file():
                raise FileNotFoundError(f"Packed archive not found: {archive_path}")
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
        print(f"[COPY] Copying standalone runtime -> {output_dir}")
        shutil.copytree(short_unpack_dir, output_dir, symlinks=False)
        print(f"[OK] Standalone Python runtime prepared at {output_dir}")
    finally:
        if short_unpack_dir.exists():
            shutil.rmtree(short_unpack_dir, ignore_errors=True)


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
