import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme } from "electron";
import { ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

interface HandshakePayload {
  port: number;
  pid: number;
  token_sha256: string;
  status: string;
}

interface BackendConfig {
  baseUrl: string;
  token: string;
}

let mainWindow: BrowserWindow | null = null;
let sidecarProc: ChildProcess | null = null;
let backendConfig: BackendConfig | null = null;
let backendStartPromise: Promise<BackendConfig> | null = null;
let isQuitting = false;

function getAgentEndpointPath(): string {
  return path.join(app.getPath("userData"), "runtime", "agent_api.json");
}

function removeAgentEndpointFile(): void {
  try {
    const p = getAgentEndpointPath();
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  } catch {
    // ignore cleanup failures
  }
}

function getPlatformBinDir(): string {
  const base = app.isPackaged
    ? path.join(process.resourcesPath, "bin")
    : path.join(app.getAppPath(), "resources", "bin");
  if (process.platform === "win32") return path.join(base, "win-x64");
  if (process.platform === "darwin") return path.join(base, "mac-arm64");
  return path.join(base, "linux-x64");
}

function getModelsDir(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, "models")
    : path.join(app.getAppPath(), "resources", "models");
}

function resolvePythonExecutable(): { pythonExe: string; runtimeRoot: string | null } {
  if (process.env.P2S_PYTHON_EXE && fs.existsSync(process.env.P2S_PYTHON_EXE)) {
    return { pythonExe: process.env.P2S_PYTHON_EXE, runtimeRoot: null };
  }

  if (app.isPackaged) {
    const runtimeRoot = path.join(process.resourcesPath, "python-runtime");
    const exe =
      process.platform === "win32"
        ? path.join(runtimeRoot, "python.exe")
        : path.join(runtimeRoot, "bin", "python");
    return { pythonExe: exe, runtimeRoot };
  }

  const publicCondaPython = "D:\\Public_Environment\\Conda\\envs\\piano2score\\python.exe";
  if (fs.existsSync(publicCondaPython)) {
    return {
      pythonExe: publicCondaPython,
      runtimeRoot: "D:\\Public_Environment\\Conda\\envs\\piano2score",
    };
  }

  return { pythonExe: process.platform === "win32" ? "python.exe" : "python3", runtimeRoot: null };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForHandshake(
  handshakePath: string,
  expectedTokenSha256: string,
  proc: ChildProcess,
  timeoutMs = 45000
): Promise<HandshakePayload> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Python sidecar exited early with code ${proc.exitCode}`);
    }
    if (fs.existsSync(handshakePath)) {
      try {
        const raw = fs.readFileSync(handshakePath, "utf-8");
        const data = JSON.parse(raw) as HandshakePayload;
        if (data.status === "ready" && typeof data.port === "number") {
          if (data.token_sha256 !== expectedTokenSha256) {
            throw new Error("Sidecar handshake token_sha256 mismatch!");
          }
          try {
            fs.unlinkSync(handshakePath);
          } catch {
            // Best-effort cleanup
          }
          return data;
        }
      } catch (err) {
        if (err instanceof SyntaxError) {
          // File may still be flushing; retry shortly
        } else {
          throw err;
        }
      }
    }
    await sleep(150);
  }
  throw new Error(`Timed out waiting for Python sidecar handshake at ${handshakePath}`);
}

async function startBackendSidecar(): Promise<BackendConfig> {
  if (backendConfig && sidecarProc && sidecarProc.exitCode === null) {
    return backendConfig;
  }
  if (backendStartPromise) {
    return backendStartPromise;
  }

  backendStartPromise = (async () => {
    const authToken = crypto.randomBytes(32).toString("hex");
    const expectedSha = crypto.createHash("sha256").update(authToken, "utf-8").digest("hex");

    const userDataDir = app.getPath("userData");
    const runtimeDir = path.join(userDataDir, "runtime");
    fs.mkdirSync(runtimeDir, { recursive: true });
    const handshakePath = path.join(runtimeDir, `handshake-${crypto.randomUUID()}.json`);

    const { pythonExe, runtimeRoot } = resolvePythonExecutable();
    const binDir = getPlatformBinDir();
    const modelsDir = getModelsDir();
    const ffmpegName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    const ffmpegPath = path.join(binDir, ffmpegName);

    const pathSegments: string[] = [];
    if (runtimeRoot) {
      pathSegments.push(runtimeRoot);
      if (process.platform === "win32") {
        pathSegments.push(path.join(runtimeRoot, "Library", "bin"));
        pathSegments.push(path.join(runtimeRoot, "Scripts"));
      } else {
        pathSegments.push(path.join(runtimeRoot, "bin"));
      }
    }
    pathSegments.push(binDir);
    if (process.env.PATH) {
      pathSegments.push(process.env.PATH);
    }

    const appRoot = app.isPackaged ? process.resourcesPath : app.getAppPath();
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: pathSegments.join(path.delimiter),
      PYTHONNOUSERSITE: "1",
      PYTORCH_ENABLE_MPS_FALLBACK: "1",
      P2S_AUTH_TOKEN: authToken,
      P2S_FFMPEG_PATH: ffmpegPath,
      P2S_MODELS_DIR: modelsDir,
      PYTHONPATH: app.isPackaged ? path.join(appRoot, "backend_pkg") : appRoot,
    };

    const args = [
      "-m",
      "backend.server",
      "--handshake-file",
      handshakePath,
      "--parent-pid",
      String(process.pid),
      "--data-dir",
      userDataDir,
    ];

    const proc = spawn(pythonExe, args, {
      cwd: appRoot,
      env: spawnEnv,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    sidecarProc = proc;
    proc.stdout?.on("data", (chunk) => {
      process.stdout.write(`[sidecar] ${chunk.toString()}`);
    });
    proc.stderr?.on("data", (chunk) => {
      process.stderr.write(`[sidecar:err] ${chunk.toString()}`);
    });
    proc.on("exit", (code) => {
      backendConfig = null;
      backendStartPromise = null;
      removeAgentEndpointFile();
      if (!isQuitting) {
        console.warn(`[electron] Python sidecar exited unexpectedly (code=${code})`);
      }
    });

    const handshake = await waitForHandshake(handshakePath, expectedSha, proc);
    backendConfig = {
      baseUrl: `http://127.0.0.1:${handshake.port}`,
      token: authToken,
    };
    try {
      const agentPath = getAgentEndpointPath();
      fs.mkdirSync(path.dirname(agentPath), { recursive: true });
      const tmpAgentPath = `${agentPath}.tmp`;
      fs.writeFileSync(
        tmpAgentPath,
        JSON.stringify(
          {
            baseUrl: backendConfig.baseUrl,
            token: authToken,
            pid: handshake.pid,
            electronPid: process.pid,
            startedAt: new Date().toISOString(),
            openapiUrl: `${backendConfig.baseUrl}/openapi.json`,
          },
          null,
          2
        ),
        "utf-8"
      );
      fs.renameSync(tmpAgentPath, agentPath);
    } catch (err) {
      console.warn("[electron] Failed to write agent_api.json:", err);
    }
    return backendConfig;
  })();

  try {
    return await backendStartPromise;
  } finally {
    backendStartPromise = null;
  }
}

function resolveAppIconPath(): string | undefined {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, "dist", "icon.png"),
    path.join(appPath, "public", "icon.png"),
    path.join(appPath, "build", "icon.png"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function createWindow(): void {
  const isDark = nativeTheme.shouldUseDarkColors;
  const appIcon = resolveAppIconPath();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1120,
    minHeight: 720,
    title: "Piano2Score",
    ...(appIcon ? { icon: appIcon } : {}),
    backgroundColor: isDark ? "#121211" : "#EFECE6",
    autoHideMenuBar: true,
    ...(process.platform === "win32" || process.platform === "linux"
      ? {
          titleBarStyle: "hidden" as const,
          titleBarOverlay: {
            color: isDark ? "#1B1B19" : "#F8F7F4",
            symbolColor: isDark ? "#ECE9E2" : "#1C1B18",
            height: 32,
          },
        }
      : { titleBarStyle: "hiddenInset" as const }),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL).catch(() => {
      mainWindow?.loadFile(path.join(app.getAppPath(), "dist", "index.html"));
    });
  } else if (!app.isPackaged && process.env.P2S_PREFER_DIST !== "1") {
    const devUrl = "http://127.0.0.1:5173";
    mainWindow.loadURL(devUrl).catch(() => {
      mainWindow?.loadFile(path.join(app.getAppPath(), "dist", "index.html"));
    });
  } else {
    mainWindow.loadFile(path.join(app.getAppPath(), "dist", "index.html"));
  }

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function registerIpcHandlers(): void {
  ipcMain.handle("p2s:get-backend-config", async () => {
    return await startBackendSidecar();
  });

  ipcMain.handle("p2s:select-audio-file", async () => {
    if (!mainWindow) return null;
    const res = await dialog.showOpenDialog(mainWindow, {
      title: "选择纯钢琴音频文件",
      properties: ["openFile"],
      filters: [
        {
          name: "Audio Files",
          extensions: ["wav", "mp3", "flac", "m4a", "ogg", "aac"],
        },
      ],
    });
    if (res.canceled || res.filePaths.length === 0) {
      return null;
    }
    return res.filePaths[0];
  });

  ipcMain.handle("p2s:export-pdf", async (_event, defaultFilename?: string) => {
    if (!mainWindow) return { canceled: true };
    const e2eTarget = process.env.P2S_E2E_PDF_OUT?.trim();
    let targetPath = e2eTarget || "";
    if (!targetPath) {
      const saveRes = await dialog.showSaveDialog(mainWindow, {
        title: "导出矢量五线谱 PDF",
        defaultPath: defaultFilename || "Piano2Score_Sheet.pdf",
        filters: [{ name: "PDF Document", extensions: ["pdf"] }],
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { canceled: true };
      }
      targetPath = saveRes.filePath;
    }

    const pdfBuffer = await mainWindow.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      pageSize: "A4",
    });
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.writeFileSync(targetPath, pdfBuffer);
    return { canceled: false, filePath: targetPath };
  });

  ipcMain.handle(
    "p2s:save-text-file",
    async (_event, defaultFilename: string, filters: Electron.FileFilter[], content: string) => {
      if (!mainWindow) return { canceled: true };
      const saveRes = await dialog.showSaveDialog(mainWindow, {
        defaultPath: defaultFilename,
        filters,
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { canceled: true };
      }
      fs.writeFileSync(saveRes.filePath, content, "utf-8");
      return { canceled: false, filePath: saveRes.filePath };
    }
  );

  ipcMain.handle("p2s:set-theme", (_event, isDark: boolean) => {
    nativeTheme.themeSource = isDark ? "dark" : "light";
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.setBackgroundColor(isDark ? "#121211" : "#EFECE6");
      if (typeof mainWindow.setTitleBarOverlay === "function") {
        mainWindow.setTitleBarOverlay({
          color: isDark ? "#1B1B19" : "#F8F7F4",
          symbolColor: isDark ? "#ECE9E2" : "#1C1B18",
          height: 32,
        });
      }
    } catch {
      // ignore on platforms without titleBarOverlay support
    }
  });

  ipcMain.handle("p2s:write-clipboard", (_event, text: string) => {
    clipboard.writeText(String(text ?? ""));
    return true;
  });

  ipcMain.handle(
    "p2s:save-binary-file",
    async (_event, defaultFilename: string, filters: Electron.FileFilter[], bytes: Uint8Array) => {
      if (!mainWindow) return { canceled: true };
      const saveRes = await dialog.showSaveDialog(mainWindow, {
        defaultPath: defaultFilename,
        filters,
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { canceled: true };
      }
      fs.writeFileSync(saveRes.filePath, Buffer.from(bytes));
      return { canceled: false, filePath: saveRes.filePath };
    }
  );
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  // 单例限制：若已有实例在运行，则当前新实例直接退出，不触碰后端子进程与端点文件
  app.quit();
} else {
  app.on("second-instance", (_event, _commandLine, _workingDirectory) => {
    // 当尝试多次启动时，复用并唤醒已存在的窗口
    if (mainWindow) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      if (!mainWindow.isVisible()) {
        mainWindow.show();
      }
      try {
        mainWindow.setAlwaysOnTop(true);
        mainWindow.focus();
        mainWindow.setAlwaysOnTop(false);
      } catch {
        mainWindow.focus();
      }
    }
  });

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    nativeTheme.themeSource = "light";
    registerIpcHandlers();
    createWindow();
    startBackendSidecar().catch((err) => {
      console.error("[electron] Failed to prewarm backend sidecar:", err);
    });

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });

  app.on("before-quit", () => {
    isQuitting = true;
    removeAgentEndpointFile();
    if (sidecarProc && sidecarProc.exitCode === null) {
      sidecarProc.kill();
    }
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });
}
