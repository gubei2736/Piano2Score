import type { BackendConfig } from "./api";

export interface SaveFileResult {
  canceled: boolean;
  filePath?: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface RuntimeSettings {
  runtimeDir: string;
  computeMode: "cuda" | "cpu";
  useChinaMirror: boolean;
  proxyUrl: string;
}

export interface RuntimeStatus {
  ready: boolean;
  isBundled: boolean;
  isInstalling: boolean;
  missing: string[];
  settings: RuntimeSettings;
  resolvedPaths: {
    runtimeDir: string;
    pythonExe: string;
    runtimeRoot: string | null;
    modelsDir: string;
    binDir: string;
  };
}

export interface RuntimeInstallProgress {
  stage: string;
  percent: number;
  message: string;
  logLine?: string;
  done?: boolean;
  error?: string;
}

export interface Piano2ScoreBridge {
  getBackendConfig: () => Promise<BackendConfig>;
  getRuntimeStatus?: () => Promise<RuntimeStatus>;
  selectRuntimeDir?: (defaultDir?: string) => Promise<string | null>;
  saveRuntimeSettings?: (
    settings: Partial<RuntimeSettings>
  ) => Promise<{ status: RuntimeStatus; backendConfig: BackendConfig | null }>;
  installRuntime?: (
    settings: Partial<RuntimeSettings>
  ) => Promise<{ status: RuntimeStatus; backendConfig: BackendConfig | null }>;
  cancelRuntimeInstall?: () => Promise<boolean>;
  onRuntimeInstallProgress?: (cb: (evt: RuntimeInstallProgress) => void) => () => void;
  selectAudioFile: () => Promise<string | null>;
  getPathForFile?: (file: File) => string;
  setTheme?: (isDark: boolean) => Promise<void>;
  writeClipboardText?: (text: string) => Promise<boolean>;
  exportPdf: (defaultFilename?: string) => Promise<SaveFileResult>;
  saveTextFile: (
    defaultFilename: string,
    filters: FileFilter[],
    content: string
  ) => Promise<SaveFileResult>;
  saveBinaryFile: (
    defaultFilename: string,
    filters: FileFilter[],
    bytes: Uint8Array
  ) => Promise<SaveFileResult>;
}

declare global {
  interface Window {
    piano2score?: Piano2ScoreBridge;
  }
}

export {};
