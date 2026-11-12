import type { BackendConfig } from "./api";

export interface SaveFileResult {
  canceled: boolean;
  filePath?: string;
}

export interface FileFilter {
  name: string;
  extensions: string[];
}

export interface Piano2ScoreBridge {
  getBackendConfig: () => Promise<BackendConfig>;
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
