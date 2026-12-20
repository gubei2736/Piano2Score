import { contextBridge, ipcRenderer, webUtils } from "electron";

export interface BackendConfigPayload {
  baseUrl: string;
  token: string;
}

export interface SaveFileResult {
  canceled: boolean;
  filePath?: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface RuntimeSettingsPayload {
  runtimeDir: string;
  computeMode: "cuda" | "cpu";
  useChinaMirror: boolean;
  proxyUrl: string;
}

export interface RuntimeStatusPayload {
  ready: boolean;
  isBundled: boolean;
  isInstalling: boolean;
  missing: string[];
  settings: RuntimeSettingsPayload;
  resolvedPaths: {
    runtimeDir: string;
    pythonExe: string;
    runtimeRoot: string | null;
    modelsDir: string;
    binDir: string;
  };
}

export interface RuntimeInstallProgressPayload {
  stage: string;
  percent: number;
  message: string;
  logLine?: string;
  done?: boolean;
  error?: string;
}

contextBridge.exposeInMainWorld("piano2score", {
  getBackendConfig: (): Promise<BackendConfigPayload> =>
    ipcRenderer.invoke("p2s:get-backend-config"),

  getRuntimeStatus: (): Promise<RuntimeStatusPayload> =>
    ipcRenderer.invoke("p2s:get-runtime-status"),

  selectRuntimeDir: (defaultDir?: string): Promise<string | null> =>
    ipcRenderer.invoke("p2s:select-runtime-dir", defaultDir),

  saveRuntimeSettings: (
    settings: Partial<RuntimeSettingsPayload>
  ): Promise<{ status: RuntimeStatusPayload; backendConfig: BackendConfigPayload | null }> =>
    ipcRenderer.invoke("p2s:save-runtime-settings", settings),

  installRuntime: (
    settings: Partial<RuntimeSettingsPayload>
  ): Promise<{ status: RuntimeStatusPayload; backendConfig: BackendConfigPayload | null }> =>
    ipcRenderer.invoke("p2s:install-runtime", settings),

  cancelRuntimeInstall: (): Promise<boolean> =>
    ipcRenderer.invoke("p2s:cancel-runtime-install"),

  onRuntimeInstallProgress: (cb: (evt: RuntimeInstallProgressPayload) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: RuntimeInstallProgressPayload) => {
      cb(payload);
    };
    ipcRenderer.on("p2s:runtime-progress", handler);
    return () => {
      ipcRenderer.removeListener("p2s:runtime-progress", handler);
    };
  },

  selectAudioFile: (): Promise<string | null> =>
    ipcRenderer.invoke("p2s:select-audio-file"),
  getPathForFile: (file: File): string => {
    try {
      return webUtils.getPathForFile(file) || "";
    } catch {
      return "";
    }
  },

  exportPdf: (defaultFilename?: string): Promise<SaveFileResult> =>
    ipcRenderer.invoke("p2s:export-pdf", defaultFilename),
  setTheme: (isDark: boolean): Promise<void> =>
    ipcRenderer.invoke("p2s:set-theme", isDark),
  writeClipboardText: (text: string): Promise<boolean> =>
    ipcRenderer.invoke("p2s:write-clipboard", text),

  saveTextFile: (
    defaultFilename: string,
    filters: FileFilter[],
    content: string
  ): Promise<SaveFileResult> =>
    ipcRenderer.invoke("p2s:save-text-file", defaultFilename, filters, content),

  saveBinaryFile: (
    defaultFilename: string,
    filters: FileFilter[],
    bytes: Uint8Array
  ): Promise<SaveFileResult> =>
    ipcRenderer.invoke("p2s:save-binary-file", defaultFilename, filters, bytes),
});
