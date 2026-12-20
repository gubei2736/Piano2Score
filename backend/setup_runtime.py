"""Download and SHA256-verify Piano2Score models and LGPL FFmpeg into a user-chosen runtime directory."""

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

TRANSKUN_WEIGHT_SHA256 = "50a80010effc2a59ffcd068a95cd2b29bd7f23a27a3515bc3ccd209c89a3d44c"
BEAT_THIS_CKPT_URL = "https://cloud.cp.jku.at/public.php/dav/files/7ik4RrBKTS273gp/final0.ckpt"
BEAT_THIS_CKPT_SHA256 = "8c328b45f59d8dd3dff219253ff6a8d6482be57d0133a29140e2febbf8eb8331"

FFMPEG_WIN64_ARCHIVE = "ffmpeg-n8.1.3-35-gf1acb0a266-win64-lgpl-shared-8.1.zip"
FFMPEG_WIN64_URLS = [
    f"https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-11-12-39/{FFMPEG_WIN64_ARCHIVE}",
    f"https://ghfast.top/https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-11-11-12-39/{FFMPEG_WIN64_ARCHIVE}",
]
FFMPEG_WIN64_SHA256 = "f7697c270197c04bf72759c65ada64fcaea663bcb80767c390752d2412ea2dcf"


def emit_progress(stage: str, percent: int, message: str) -> None:
    payload = json.dumps(
        {"stage": stage, "percent": int(percent), "message": message},
        ensure_ascii=False,
    )
    print(f"P2S_PROGRESS:{payload}", flush=True)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while chunk := fh.read(1024 * 1024):
            h.update(chunk)
    return h.hexdigest()


def verify_sha256(path: Path, expected: str, label: str) -> str:
    actual = sha256_file(path)
    if actual.lower() != expected.lower():
        raise RuntimeError(
            f"SHA256 校验失败: {label} ({path})\n期望: {expected}\n实际: {actual}"
        )
    return actual


def download_with_progress(
    urls: list[str],
    dest: Path,
    label: str,
    stage: str,
    pct_start: int,
    pct_end: int,
) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_dest = dest.with_suffix(dest.suffix + ".part")
    last_err: Exception | None = None

    for url in urls:
        try:
            emit_progress(stage, pct_start, f"正在下载 {label}...")
            req = urllib.request.Request(url, headers={"User-Agent": "Piano2Score-Setup/1.0"})
            with urllib.request.urlopen(req, timeout=180) as resp, open(tmp_dest, "wb") as out:
                total = int(resp.headers.get("Content-Length") or 0)
                downloaded = 0
                last_pct = pct_start
                while True:
                    chunk = resp.read(256 * 1024)
                    if not chunk:
                        break
                    out.write(chunk)
                    downloaded += len(chunk)
                    if total > 0:
                        frac = min(1.0, downloaded / total)
                        curr_pct = int(pct_start + frac * (pct_end - pct_start))
                        if curr_pct > last_pct:
                            last_pct = curr_pct
                            mb_done = downloaded / (1024 * 1024)
                            mb_tot = total / (1024 * 1024)
                            emit_progress(
                                stage,
                                curr_pct,
                                f"正在下载 {label} ({mb_done:.1f} / {mb_tot:.1f} MB)...",
                            )
            os.replace(tmp_dest, dest)
            return
        except Exception as exc:
            last_err = exc
            print(f"[WARN] Download failed from {url}: {exc}", flush=True)
            if tmp_dest.is_file():
                tmp_dest.unlink(missing_ok=True)

    raise RuntimeError(f"下载 {label} 失败: {last_err}")


def ensure_transkun(models_dir: Path) -> str:
    models_dir.mkdir(parents=True, exist_ok=True)
    dst = models_dir / "transkun_v2.pt"
    if dst.is_file() and sha256_file(dst).lower() == TRANSKUN_WEIGHT_SHA256:
        emit_progress("models", 76, "Transkun V2 权重已就绪（SHA256 校验通过）")
        return TRANSKUN_WEIGHT_SHA256

    emit_progress("models", 74, "正在提取并校验 Transkun V2 模型权重...")
    src = Path(str(importlib.resources.files("transkun") / "pretrained" / "2.0.pt"))
    if not src.is_file():
        raise FileNotFoundError(f"未在已安装的 transkun 包中找到权重文件: {src}")
    verify_sha256(src, TRANSKUN_WEIGHT_SHA256, "transkun pretrained/2.0.pt")
    shutil.copy2(src, dst)
    verify_sha256(dst, TRANSKUN_WEIGHT_SHA256, "models/transkun_v2.pt")
    emit_progress("models", 78, "Transkun V2 权重校验完成")
    return TRANSKUN_WEIGHT_SHA256


def ensure_beat_this(models_dir: Path) -> str:
    models_dir.mkdir(parents=True, exist_ok=True)
    dst = models_dir / "beat_this_final0.ckpt"
    if dst.is_file() and sha256_file(dst).lower() == BEAT_THIS_CKPT_SHA256:
        emit_progress("models", 86, "Beat This! 节拍模型已就绪（SHA256 校验通过）")
        return BEAT_THIS_CKPT_SHA256

    download_with_progress(
        [BEAT_THIS_CKPT_URL],
        dst,
        "Beat This! 节拍模型权重",
        stage="models",
        pct_start=79,
        pct_end=85,
    )
    verify_sha256(dst, BEAT_THIS_CKPT_SHA256, "models/beat_this_final0.ckpt")
    emit_progress("models", 86, "Beat This! 节拍模型校验完成")
    return BEAT_THIS_CKPT_SHA256


def ensure_ffmpeg_win64(runtime_dir: Path, use_china_mirror: bool = False) -> dict[str, str]:
    out_dir = runtime_dir / "bin" / "win-x64"
    out_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg_exe = out_dir / "ffmpeg.exe"
    license_txt = out_dir / "LICENSE.txt"

    if ffmpeg_exe.is_file() and license_txt.is_file() and list(out_dir.glob("*.dll")):
        emit_progress("ffmpeg", 96, "FFmpeg LGPL 共享解码器已就绪")
        return {"ffmpeg.exe": sha256_file(ffmpeg_exe)}

    cache_dir = runtime_dir / ".cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    archive_path = cache_dir / FFMPEG_WIN64_ARCHIVE
    urls = list(reversed(FFMPEG_WIN64_URLS)) if use_china_mirror else list(FFMPEG_WIN64_URLS)
    if not archive_path.is_file() or sha256_file(archive_path).lower() != FFMPEG_WIN64_SHA256:
        download_with_progress(
            urls,
            archive_path,
            "FFmpeg LGPL 音频解码器",
            stage="ffmpeg",
            pct_start=87,
            pct_end=94,
        )
    verify_sha256(archive_path, FFMPEG_WIN64_SHA256, FFMPEG_WIN64_ARCHIVE)

    emit_progress("ffmpeg", 95, "正在解压 FFmpeg 解码器组件...")
    extracted: dict[str, str] = {}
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
                if sub_path.suffix.lower() == ".exe" and sub_path.name.lower() != "ffmpeg.exe":
                    continue
                target_file = out_dir / sub_path.name
                with zf.open(member, "r") as src_f, open(target_file, "wb") as dst_f:
                    shutil.copyfileobj(src_f, dst_f)
                extracted[sub_path.name] = sha256_file(target_file)

    if not ffmpeg_exe.is_file() or not license_txt.is_file():
        raise RuntimeError("解压后的 FFmpeg 缺少 ffmpeg.exe 或 LICENSE.txt")

    archive_path.unlink(missing_ok=True)
    emit_progress("ffmpeg", 97, f"FFmpeg 组件已就绪（共 {len(extracted)} 个文件）")
    return extracted


def main() -> int:
    parser = argparse.ArgumentParser(description="Setup Piano2Score models and FFmpeg in runtime dir.")
    parser.add_argument("--runtime-dir", type=str, required=True)
    parser.add_argument("--china-mirror", action="store_true")
    args = parser.parse_args()

    runtime_dir = Path(args.runtime_dir).resolve()
    models_dir = runtime_dir / "models"

    transkun_sha = ensure_transkun(models_dir)
    beat_sha = ensure_beat_this(models_dir)
    ffmpeg_hashes = ensure_ffmpeg_win64(runtime_dir, use_china_mirror=args.china_mirror)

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
    manifest_path = runtime_dir / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    emit_progress("finalize", 99, "模型与音频解码器已校验完毕")
    return 0


if __name__ == "__main__":
    sys.exit(main())
