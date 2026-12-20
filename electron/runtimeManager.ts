import { app } from "electron";
import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type ComputeMode = "cuda" | "cpu";

export interface RuntimeSettings {
  runtimeDir: string;
  computeMode: ComputeMode;
  useChinaMirror: boolean;
  proxyUrl: string;
}

export interface ResolvedRuntimePaths {
  runtimeDir: string;
  pythonExe: string;
  runtimeRoot: string | null;
  modelsDir: string;
  binDir: string;
}

export interface RuntimeStatus {
  ready: boolean;
  isBundled: boolean;
  isInstalling: boolean;
  missing: string[];
  settings: RuntimeSettings;
  resolvedPaths: ResolvedRuntimePaths;
}

export interface RuntimeInstallProgress {
  stage: string;
  percent: number;
  message: string;
  logLine?: string;
  done?: boolean;
  error?: string;
}

const PYTHON_EMBED_URLS_CHINA = [
  "https://mirrors.huaweicloud.com/python/3.10.11/python-3.10.11-embed-amd64.zip",
  "https://www.python.org/ftp/python/3.10.11/python-3.10.11-embed-amd64.zip",
];

const PYTHON_EMBED_URLS_GLOBAL = [
  "https://www.python.org/ftp/python/3.10.11/python-3.10.11-embed-amd64.zip",
  "https://mirrors.huaweicloud.com/python/3.10.11/python-3.10.11-embed-amd64.zip",
];

const GET_PIP_URLS = [
  "https://bootstrap.pypa.io/get-pip.py",
  "https://mirrors.aliyun.com/pypi/get-pip.py",
];

const TSINGHUA_PYPI = "https://pypi.tuna.tsinghua.edu.cn/simple";

const CORE_PACKAGES = [
  "setuptools<81",
  "wheel",
  "fastapi==0.115.0",
  "uvicorn==0.30.6",
  "sse-starlette==2.1.3",
  "pydantic==2.9.2",
  "psutil==6.0.0",
  "numpy==1.26.4",
  "scipy==1.14.1",
  "soxr==0.5.0.post1",
  "einops==0.8.0",
  "rotary-embedding-torch==0.8.3",
  "tqdm==4.66.5",
  "music21==9.1.0",
  "mir_eval==0.7",
  "pretty_midi==0.2.10",
  "moduleconf==0.1.4",
];

let activeInstallChild: ChildProcess | null = null;
let installCancelled = false;
let isInstallingNow = false;

export function getDefaultRuntimeDir(): string {
  return path.join(app.getPath("userData"), "runtime-env");
}

function getSettingsFilePath(): string {
  return path.join(app.getPath("userData"), "runtime-settings.json");
}

export function loadRuntimeSettings(): RuntimeSettings {
  const defaults: RuntimeSettings = {
    runtimeDir: getDefaultRuntimeDir(),
    computeMode: "cuda",
    useChinaMirror: true,
    proxyUrl: "",
  };
  try {
    const p = getSettingsFilePath();
    if (!fs.existsSync(p)) return defaults;
    const raw = JSON.parse(fs.readFileSync(p, "utf-8")) as Partial<RuntimeSettings>;
    return {
      runtimeDir:
        typeof raw.runtimeDir === "string" && raw.runtimeDir.trim()
          ? raw.runtimeDir.trim()
          : defaults.runtimeDir,
      computeMode: raw.computeMode === "cpu" ? "cpu" : "cuda",
      useChinaMirror:
        typeof raw.useChinaMirror === "boolean" ? raw.useChinaMirror : defaults.useChinaMirror,
      proxyUrl: typeof raw.proxyUrl === "string" ? raw.proxyUrl.trim() : "",
    };
  } catch {
    return defaults;
  }
}

export function saveRuntimeSettings(partial: Partial<RuntimeSettings>): RuntimeSettings {
  const current = loadRuntimeSettings();
  const next: RuntimeSettings = {
    runtimeDir:
      typeof partial.runtimeDir === "string" && partial.runtimeDir.trim()
        ? partial.runtimeDir.trim()
        : current.runtimeDir,
    computeMode:
      partial.computeMode === "cpu" || partial.computeMode === "cuda"
        ? partial.computeMode
        : current.computeMode,
    useChinaMirror:
      typeof partial.useChinaMirror === "boolean"
        ? partial.useChinaMirror
        : current.useChinaMirror,
    proxyUrl: typeof partial.proxyUrl === "string" ? partial.proxyUrl.trim() : current.proxyUrl,
  };
  const p = getSettingsFilePath();
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(next, null, 2), "utf-8");
  return next;
}

function getPlatformBinSubdir(): string {
  if (process.platform === "win32") return "win-x64";
  if (process.platform === "darwin") return "mac-arm64";
  return "linux-x64";
}

function checkRuntimeCompleteness(paths: ResolvedRuntimePaths): string[] {
  const missing: string[] = [];
  if (!fs.existsSync(paths.pythonExe)) {
    missing.push("Python 3.10 运行时");
  } else {
    const runtimeRoot = paths.runtimeRoot || path.dirname(paths.pythonExe);
    const readyMarker = path.join(runtimeRoot, ".p2s_ready");
    const sitePkgDir =
      process.platform === "win32"
        ? path.join(runtimeRoot, "Lib", "site-packages")
        : path.join(runtimeRoot, "lib", "python3.10", "site-packages");
    const hasCorePkgs =
      fs.existsSync(readyMarker) ||
      (fs.existsSync(path.join(sitePkgDir, "torch")) &&
        fs.existsSync(path.join(sitePkgDir, "transkun")) &&
        fs.existsSync(path.join(sitePkgDir, "beat_this")) &&
        fs.existsSync(path.join(sitePkgDir, "fastapi")));
    if (!hasCorePkgs) {
      missing.push("PyTorch / Transkun / Beat This 推理依赖");
    }
  }
  if (!fs.existsSync(path.join(paths.modelsDir, "transkun_v2.pt"))) {
    missing.push("Transkun V2 钢琴转录模型权重");
  }
  if (!fs.existsSync(path.join(paths.modelsDir, "beat_this_final0.ckpt"))) {
    missing.push("Beat This! 节拍识别模型权重");
  }
  const ffmpegName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  if (!fs.existsSync(path.join(paths.binDir, ffmpegName))) {
    missing.push("FFmpeg 音频解码器");
  }
  return missing;
}

export function getRuntimeStatus(overrideSettings?: Partial<RuntimeSettings>): RuntimeStatus {
  const settings = overrideSettings
    ? { ...loadRuntimeSettings(), ...overrideSettings }
    : loadRuntimeSettings();
  const platSub = getPlatformBinSubdir();
  const pyName = process.platform === "win32" ? "python.exe" : path.join("bin", "python");

  // 1. Check bundled offline runtime inside packaged resources (full portable edition)
  if (app.isPackaged) {
    const bundledRoot = path.join(process.resourcesPath, "python-runtime");
    const bundledPaths: ResolvedRuntimePaths = {
      runtimeDir: process.resourcesPath,
      pythonExe: path.join(bundledRoot, pyName),
      runtimeRoot: bundledRoot,
      modelsDir: path.join(process.resourcesPath, "models"),
      binDir: path.join(process.resourcesPath, "bin", platSub),
    };
    if (checkRuntimeCompleteness(bundledPaths).length === 0) {
      return {
        ready: true,
        isBundled: true,
        isInstalling: isInstallingNow,
        missing: [],
        settings,
        resolvedPaths: bundledPaths,
      };
    }
  }

  // 2. Check user-selected runtime directory
  const userDir = settings.runtimeDir;
  const userPyRoot = path.join(userDir, "python-runtime");
  const userPaths: ResolvedRuntimePaths = {
    runtimeDir: userDir,
    pythonExe: path.join(userPyRoot, pyName),
    runtimeRoot: userPyRoot,
    modelsDir: path.join(userDir, "models"),
    binDir: path.join(userDir, "bin", platSub),
  };
  const userMissing = checkRuntimeCompleteness(userPaths);
  if (userMissing.length === 0) {
    return {
      ready: true,
      isBundled: false,
      isInstalling: isInstallingNow,
      missing: [],
      settings,
      resolvedPaths: userPaths,
    };
  }

  // 3. Dev environment fallback when running unpacked from repo (not packaged)
  if (!app.isPackaged && process.env.P2S_FORCE_THIN_SETUP !== "1") {
    const repoRoot = app.getAppPath();
    const condaRoot = "D:\\Public_Environment\\Conda\\envs\\piano2score";
    const devPy =
      process.env.P2S_PYTHON_EXE && fs.existsSync(process.env.P2S_PYTHON_EXE)
        ? process.env.P2S_PYTHON_EXE
        : path.join(condaRoot, "python.exe");
    const devPaths: ResolvedRuntimePaths = {
      runtimeDir: repoRoot,
      pythonExe: devPy,
      runtimeRoot: fs.existsSync(condaRoot) ? condaRoot : path.dirname(devPy),
      modelsDir: path.join(repoRoot, "resources", "models"),
      binDir: path.join(repoRoot, "resources", "bin", platSub),
    };
    if (checkRuntimeCompleteness(devPaths).length === 0) {
      return {
        ready: true,
        isBundled: true,
        isInstalling: isInstallingNow,
        missing: [],
        settings,
        resolvedPaths: devPaths,
      };
    }
  }

  return {
    ready: false,
    isBundled: false,
    isInstalling: isInstallingNow,
    missing: userMissing,
    settings,
    resolvedPaths: userPaths,
  };
}

function buildNetEnv(proxyUrl: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" };
  const cleaned = proxyUrl.trim();
  if (cleaned) {
    env.HTTP_PROXY = cleaned;
    env.HTTPS_PROXY = cleaned;
    env.http_proxy = cleaned;
    env.https_proxy = cleaned;
  }
  return env;
}

function runCommandStreaming(
  cmd: string,
  args: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    onLine?: (line: string) => void;
  }
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (installCancelled) {
      reject(new Error("用户已取消安装"));
      return;
    }
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    activeInstallChild = child;

    let stderrTail = "";
    const handleChunk = (buf: Buffer, isErr: boolean) => {
      const text = buf.toString("utf-8");
      if (isErr) {
        stderrTail = (stderrTail + text).slice(-2000);
      }
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line && opts.onLine) {
          opts.onLine(line);
        }
      }
    };

    child.stdout?.on("data", (d: Buffer) => handleChunk(d, false));
    child.stderr?.on("data", (d: Buffer) => handleChunk(d, true));
    child.on("error", (err) => {
      if (activeInstallChild === child) activeInstallChild = null;
      reject(err);
    });
    child.on("close", (code) => {
      if (activeInstallChild === child) activeInstallChild = null;
      if (installCancelled) {
        reject(new Error("用户已取消安装"));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(`命令退出码 ${code}: ${stderrTail.trim() || cmd}`));
      }
    });
  });
}

async function downloadFileWithCurl(
  urls: string[],
  destPath: string,
  proxyUrl: string,
  onLog: (line: string) => void
): Promise<void> {
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  const tmpPath = `${destPath}.part`;
  const env = buildNetEnv(proxyUrl);
  let lastErr: unknown = null;

  for (const url of urls) {
    try {
      onLog(`[DL] ${url}`);
      const curlArgs = [
        "-L",
        "--fail",
        "--retry",
        "2",
        "--connect-timeout",
        "25",
        "-sS",
        "-o",
        tmpPath,
        url,
      ];
      if (proxyUrl.trim()) {
        curlArgs.unshift(proxyUrl.trim());
        curlArgs.unshift("-x");
      }
      await runCommandStreaming("curl.exe", curlArgs, { env, onLine: onLog });
      fs.renameSync(tmpPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      onLog(`[WARN] 下载失败，尝试备用源: ${err instanceof Error ? err.message : String(err)}`);
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function patchEmbeddablePth(pythonDir: string): void {
  const pthFile = path.join(pythonDir, "python310._pth");
  if (!fs.existsSync(pthFile)) return;
  let content = fs.readFileSync(pthFile, "utf-8");
  content = content.replace(/^#\s*import site/m, "import site");
  if (!content.includes("Lib\\site-packages")) {
    content = `${content.trimEnd()}\nLib\\site-packages\n`;
  }
  if (!content.includes("import site")) {
    content = `${content.trimEnd()}\nimport site\n`;
  }
  fs.writeFileSync(pthFile, content, "utf-8");
}

export function cancelRuntimeInstall(): boolean {
  installCancelled = true;
  if (activeInstallChild && activeInstallChild.exitCode === null) {
    try {
      activeInstallChild.kill();
    } catch {
      // ignore
    }
    return true;
  }
  return false;
}

export async function installRuntimeEnvironment(
  inputSettings: Partial<RuntimeSettings>,
  emitProgress: (evt: RuntimeInstallProgress) => void
): Promise<RuntimeStatus> {
  if (isInstallingNow) {
    throw new Error("已有环境下载安装任务正在进行中");
  }
  const settings = saveRuntimeSettings(inputSettings);
  isInstallingNow = true;
  installCancelled = false;

  const runtimeDir = path.resolve(settings.runtimeDir);
  const pythonDir = path.join(runtimeDir, "python-runtime");
  const pythonExe = path.join(pythonDir, "python.exe");
  const cacheDir = path.join(runtimeDir, ".cache");
  const env = buildNetEnv(settings.proxyUrl);

  const report = (stage: string, percent: number, message: string, logLine?: string) => {
    emitProgress({ stage, percent, message, ...(logLine ? { logLine } : {}) });
  };

  try {
    fs.mkdirSync(runtimeDir, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });

    // Step 1: Portable Embeddable Python 3.10.11
    if (!fs.existsSync(pythonExe)) {
      report("python", 5, "正在下载独立 Python 3.10.11 运行时（约 8.6 MB）...");
      const pyZip = path.join(cacheDir, "python-3.10.11-embed-amd64.zip");
      const pyUrls = settings.useChinaMirror ? PYTHON_EMBED_URLS_CHINA : PYTHON_EMBED_URLS_GLOBAL;
      await downloadFileWithCurl(pyUrls, pyZip, settings.proxyUrl, (line) =>
        report("python", 8, "正在下载 Python 3.10.11 运行时...", line)
      );

      report("python", 11, "正在解压 Python 3.10.11 运行时...");
      fs.mkdirSync(pythonDir, { recursive: true });
      await runCommandStreaming("tar.exe", ["-xf", pyZip, "-C", pythonDir], {
        env,
        onLine: (line) => report("python", 12, "正在解压 Python 运行时...", line),
      });
      patchEmbeddablePth(pythonDir);
      try {
        fs.unlinkSync(pyZip);
      } catch {
        // ignore
      }
    } else {
      patchEmbeddablePth(pythonDir);
      report("python", 13, "检测到已有 Python 3.10 运行时，跳过下载");
    }

    // Step 2: Bootstrap pip inside embedded Python
    const pipExists = fs.existsSync(path.join(pythonDir, "Scripts", "pip.exe"));
    if (!pipExists) {
      report("pip", 15, "正在初始化 pip 包管理器...");
      const getPipPath = path.join(cacheDir, "get-pip.py");
      await downloadFileWithCurl(GET_PIP_URLS, getPipPath, settings.proxyUrl, (line) =>
        report("pip", 17, "正在下载 get-pip.py...", line)
      );
      const getPipArgs = [getPipPath, "--no-warn-script-location"];
      if (settings.useChinaMirror) {
        getPipArgs.push("-i", TSINGHUA_PYPI, "--trusted-host", "pypi.tuna.tsinghua.edu.cn");
      }
      await runCommandStreaming(pythonExe, getPipArgs, {
        cwd: pythonDir,
        env,
        onLine: (line) => report("pip", 20, "正在安装 pip 与基础构建工具...", line),
      });
      try {
        fs.unlinkSync(getPipPath);
      } catch {
        // ignore
      }
    } else {
      report("pip", 21, "pip 已就绪，跳过初始化");
    }

    // Step 3: Install PyTorch & Torchaudio (CUDA 12.1 or CPU)
    const torchLabel =
      settings.computeMode === "cuda"
        ? "PyTorch 2.4.1 (NVIDIA CUDA 12.1 加速版，约 2.5 GB)"
        : "PyTorch 2.4.1 (CPU 轻量版，约 220 MB)";
    report("torch", 24, `正在下载并安装 ${torchLabel}...`);

    const torchIndex =
      settings.computeMode === "cuda"
        ? "https://download.pytorch.org/whl/cu121"
        : "https://download.pytorch.org/whl/cpu";
    const torchArgs = [
      "-m",
      "pip",
      "install",
      "--no-warn-script-location",
      "--prefer-binary",
      "--index-url",
      torchIndex,
      "torch==2.4.1",
      "torchaudio==2.4.1",
    ];
    let torchPct = 26;
    await runCommandStreaming(pythonExe, torchArgs, {
      cwd: pythonDir,
      env,
      onLine: (line) => {
        if (line.includes("Downloading") || line.includes("Installing")) {
          torchPct = Math.min(50, torchPct + 2);
        }
        report("torch", torchPct, `正在安装 ${torchLabel}...`, line);
      },
    });

    // Step 4: Install core audio, DSP, server & music21 wheels + transkun & beat-this (--no-deps)
    report("deps", 53, "正在安装乐谱排版与推理依赖（FastAPI / music21 / SciPy / soxr）...");
    const mirrorFlags = settings.useChinaMirror
      ? ["-i", TSINGHUA_PYPI, "--trusted-host", "pypi.tuna.tsinghua.edu.cn"]
      : [];

    let depsPct = 55;
    await runCommandStreaming(
      pythonExe,
      ["-m", "pip", "install", "--no-warn-script-location", "--prefer-binary", ...mirrorFlags, ...CORE_PACKAGES],
      {
        cwd: pythonDir,
        env,
        onLine: (line) => {
          if (line.includes("Downloading") || line.includes("Installing") || line.includes("Successfully")) {
            depsPct = Math.min(68, depsPct + 1);
          }
          report("deps", depsPct, "正在安装核心音频与制谱依赖...", line);
        },
      }
    );

    report("deps", 69, "正在安装 Transkun V2 与 Beat This! 推理包...");
    await runCommandStreaming(
      pythonExe,
      [
        "-m",
        "pip",
        "install",
        "--no-warn-script-location",
        "--no-deps",
        ...mirrorFlags,
        "beat-this==1.1.0",
        "transkun==2.0.1",
      ],
      {
        cwd: pythonDir,
        env,
        onLine: (line) => report("deps", 71, "正在安装 Transkun V2 与 Beat This!...", line),
      }
    );

    // Step 5: Download & SHA256-verify models + LGPL FFmpeg via backend/setup_runtime.py
    report("models", 73, "正在下载并校验 AI 模型权重与 FFmpeg 解码器...");
    const backendBase = app.isPackaged
      ? path.join(process.resourcesPath, "backend_pkg")
      : app.getAppPath();
    const setupScript = path.join(backendBase, "backend", "setup_runtime.py");
    const setupArgs = [setupScript, "--runtime-dir", runtimeDir];
    if (settings.useChinaMirror) {
      setupArgs.push("--china-mirror");
    }

    await runCommandStreaming(pythonExe, setupArgs, {
      cwd: runtimeDir,
      env,
      onLine: (line) => {
        if (line.startsWith("P2S_PROGRESS:")) {
          try {
            const parsed = JSON.parse(line.slice("P2S_PROGRESS:".length)) as {
              stage?: string;
              percent?: number;
              message?: string;
            };
            report(
              parsed.stage || "models",
              typeof parsed.percent === "number" ? parsed.percent : 80,
              parsed.message || "正在下载模型与解码器...",
              parsed.message
            );
            return;
          } catch {
            // fall through to plain log line
          }
        }
        report("models", 82, "正在下载并校验模型与解码器...", line);
      },
    });

    // Step 6: Write ready marker
    const readyMarker = path.join(pythonDir, ".p2s_ready");
    fs.writeFileSync(
      readyMarker,
      JSON.stringify(
        {
          version: "0.1.0",
          computeMode: settings.computeMode,
          installedAt: new Date().toISOString(),
        },
        null,
        2
      ),
      "utf-8"
    );

    const finalStatus = getRuntimeStatus(settings);
    if (!finalStatus.ready) {
      throw new Error(`安装完成但检测到缺失项: ${finalStatus.missing.join("、")}`);
    }
    emitProgress({
      stage: "done",
      percent: 100,
      message: "AI 推理环境与模型已全部就绪，正在启动本地引擎...",
      done: true,
    });
    return finalStatus;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitProgress({
      stage: "error",
      percent: 0,
      message: msg,
      error: msg,
    });
    throw err;
  } finally {
    isInstallingNow = false;
    activeInstallChild = null;
  }
}
