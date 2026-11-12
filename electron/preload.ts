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

contextBridge.exposeInMainWorld("piano2score", {
  getBackendConfig: (): Promise<BackendConfigPayload> =>
    ipcRenderer.invoke("p2s:get-backend-config"),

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
