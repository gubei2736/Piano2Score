import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Cpu,
  Download,
  FolderOpen,
  HardDrive,
  Loader2,
  Settings2,
  X,
} from "lucide-react";
import type { BackendConfig } from "../types/api";
import type {
  RuntimeInstallProgress,
  RuntimeSettings,
  RuntimeStatus,
} from "../types/global";

interface RuntimeSetupModalProps {
  open: boolean;
  status: RuntimeStatus | null;
  onClose: () => void;
  onStatusUpdated: (status: RuntimeStatus, backendConfig: BackendConfig | null) => void;
}

export const RuntimeSetupModal: React.FC<RuntimeSetupModalProps> = ({
  open,
  status,
  onClose,
  onStatusUpdated,
}) => {
  const [runtimeDir, setRuntimeDir] = useState<string>(status?.settings.runtimeDir || "");
  const [computeMode, setComputeMode] = useState<"cuda" | "cpu">(
    status?.settings.computeMode || "cuda"
  );
  const [useChinaMirror, setUseChinaMirror] = useState<boolean>(
    status?.settings.useChinaMirror ?? true
  );
  const [proxyUrl, setProxyUrl] = useState<string>(status?.settings.proxyUrl || "");
  const [installing, setInstalling] = useState<boolean>(false);
  const [progress, setProgress] = useState<RuntimeInstallProgress | null>(null);
  const [logs, setLogs] = useState<string[]>([]);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [savingDir, setSavingDir] = useState<boolean>(false);
  const logBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!status) return;
    setRuntimeDir(status.settings.runtimeDir);
    setComputeMode(status.settings.computeMode);
    setUseChinaMirror(status.settings.useChinaMirror);
    setProxyUrl(status.settings.proxyUrl);
  }, [status]);

  useEffect(() => {
    if (!open || !window.piano2score?.onRuntimeInstallProgress) return;
    const unsub = window.piano2score.onRuntimeInstallProgress((evt) => {
      setProgress(evt);
      if (evt.logLine) {
        setLogs((prev) => [...prev.slice(-160), evt.logLine!]);
      }
      if (evt.error) {
        setErrorMsg(evt.error);
      }
    });
    return unsub;
  }, [open]);

  useEffect(() => {
    if (logBoxRef.current) {
      logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
    }
  }, [logs]);

  if (!open) return null;

  const handleBrowseDir = async () => {
    if (installing || !window.piano2score?.selectRuntimeDir) return;
    const picked = await window.piano2score.selectRuntimeDir(runtimeDir || undefined);
    if (picked) {
      setRuntimeDir(picked);
      setErrorMsg(null);
      if (window.piano2score.saveRuntimeSettings) {
        setSavingDir(true);
        try {
          const res = await window.piano2score.saveRuntimeSettings({
            runtimeDir: picked,
            computeMode,
            useChinaMirror,
            proxyUrl,
          });
          onStatusUpdated(res.status, res.backendConfig);
        } finally {
          setSavingDir(false);
        }
      }
    }
  };

  const handleSaveSettingsOnly = async () => {
    if (installing || !window.piano2score?.saveRuntimeSettings) return;
    setSavingDir(true);
    setErrorMsg(null);
    try {
      const res = await window.piano2score.saveRuntimeSettings({
        runtimeDir: runtimeDir.trim(),
        computeMode,
        useChinaMirror,
        proxyUrl: proxyUrl.trim(),
      });
      onStatusUpdated(res.status, res.backendConfig);
      if (res.status.ready) {
        onClose();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingDir(false);
    }
  };

  const handleStartInstall = async () => {
    if (installing || !window.piano2score?.installRuntime) return;
    const trimmedDir = runtimeDir.trim();
    if (!trimmedDir) {
      setErrorMsg("请先选择有效的存储目录");
      return;
    }
    setInstalling(true);
    setErrorMsg(null);
    setLogs([]);
    setProgress({
      stage: "init",
      percent: 2,
      message: "正在准备下载目录与组件清单...",
    });
    try {
      const payload: Partial<RuntimeSettings> = {
        runtimeDir: trimmedDir,
        computeMode,
        useChinaMirror,
        proxyUrl: proxyUrl.trim(),
      };
      const res = await window.piano2score.installRuntime(payload);
      onStatusUpdated(res.status, res.backendConfig);
      if (res.status.ready) {
        window.setTimeout(() => {
          onClose();
        }, 700);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setInstalling(false);
    }
  };

  const handleCancelInstall = async () => {
    await window.piano2score?.cancelRuntimeInstall?.();
  };

  const isReady = Boolean(status?.ready);
  const isBundled = Boolean(status?.isBundled);

  return (
    <div
      data-testid="runtime-setup-modal"
      className="no-print fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4"
      onClick={() => {
        if (!installing) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-xl rounded-2xl p-6 border shadow-2xl space-y-4 max-h-[90vh] overflow-y-auto"
        style={{
          backgroundColor: "var(--bg-paper)",
          borderColor: "var(--border-subtle)",
          color: "var(--ink-primary)",
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div className="space-y-1">
            <h3 className="text-base font-semibold flex items-center gap-2">
              <Settings2 className="w-4 h-4" style={{ color: "var(--accent-primary)" }} />
              AI 推理环境与模型配置
            </h3>
            <p className="text-xs" style={{ color: "var(--ink-muted)" }}>
              主程序仅含轻量界面，首次转录前需将独立 Python / PyTorch 运行时、Transkun V2 / Beat This! 模型与 FFmpeg 下载到本地目录。
            </p>
          </div>
          {!installing && (
            <button
              type="button"
              onClick={onClose}
              className="p-1 rounded-lg hover:opacity-75"
              aria-label="关闭"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Status Banner */}
        <div
          className="rounded-xl px-3.5 py-2.5 border text-xs flex items-start gap-2.5"
          style={{
            backgroundColor: isReady ? "rgba(44, 94, 79, 0.08)" : "rgba(217, 119, 6, 0.08)",
            borderColor: isReady ? "rgba(44, 94, 79, 0.35)" : "rgba(217, 119, 6, 0.35)",
          }}
        >
          {isReady ? (
            <CheckCircle2
              className="w-4 h-4 shrink-0 mt-0.5"
              style={{ color: "var(--accent-primary)" }}
            />
          ) : (
            <HardDrive className="w-4 h-4 shrink-0 mt-0.5" style={{ color: "var(--accent-amber)" }} />
          )}
          <div className="min-w-0 space-y-0.5">
            <div className="font-semibold">
              {isReady
                ? isBundled
                  ? "本地内置推理环境已就绪"
                  : "外部推理环境与模型已就绪"
                : "尚未检测到完整的本地 AI 推理环境"}
            </div>
            {!isReady && status?.missing && status.missing.length > 0 && (
              <div style={{ color: "var(--ink-muted)" }}>
                待下载组件：{status.missing.join("、")}
              </div>
            )}
            {isReady && status?.resolvedPaths && (
              <div className="font-mono text-[11px] break-all" style={{ color: "var(--ink-muted)" }}>
                当前目录：{status.resolvedPaths.runtimeDir}
              </div>
            )}
          </div>
        </div>

        {/* Directory Picker */}
        <div className="space-y-1.5">
          <label className="block text-xs font-medium">环境与模型存储目录（推荐非系统盘，需预留 2–6 GB 空间）</label>
          <div className="flex gap-2">
            <input
              type="text"
              data-testid="runtime-dir-input"
              value={runtimeDir}
              disabled={installing}
              onChange={(e) => setRuntimeDir(e.target.value)}
              placeholder="例如 D:\\Piano2Score_Runtime"
              className="flex-1 h-9 px-3 rounded-lg border text-xs font-mono outline-none disabled:opacity-60"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
                color: "var(--ink-primary)",
              }}
            />
            <button
              type="button"
              data-testid="select-runtime-dir-btn"
              disabled={installing || savingDir}
              onClick={handleBrowseDir}
              className="h-9 px-3 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 shrink-0 hover:opacity-85 disabled:opacity-50"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-subtle)",
                color: "var(--ink-primary)",
              }}
            >
              <FolderOpen className="w-3.5 h-3.5" />
              选择目录
            </button>
          </div>
          <p className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
            如之前已在其他目录下载过环境，直接选择该目录即可免重复下载自动识别。
          </p>
        </div>

        {/* Compute Engine Picker */}
        <div className="space-y-1.5">
          <label className="block text-xs font-medium">推理引擎版本</label>
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={installing}
              onClick={() => setComputeMode("cuda")}
              className="rounded-xl p-3 border text-left transition disabled:opacity-60"
              style={{
                backgroundColor:
                  computeMode === "cuda" ? "rgba(44, 94, 79, 0.1)" : "var(--bg-panel)",
                borderColor:
                  computeMode === "cuda" ? "var(--accent-primary)" : "var(--border-subtle)",
              }}
            >
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5" style={{ color: "var(--accent-primary)" }} />
                NVIDIA GPU 加速 (CUDA 12.1)
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--ink-muted)" }}>
                下载约 2.6 GB · 转录提速 5–10 倍，适合独立 N 卡
              </div>
            </button>

            <button
              type="button"
              disabled={installing}
              onClick={() => setComputeMode("cpu")}
              className="rounded-xl p-3 border text-left transition disabled:opacity-60"
              style={{
                backgroundColor:
                  computeMode === "cpu" ? "rgba(44, 94, 79, 0.1)" : "var(--bg-panel)",
                borderColor:
                  computeMode === "cpu" ? "var(--accent-primary)" : "var(--border-subtle)",
              }}
            >
              <div className="text-xs font-semibold flex items-center gap-1.5">
                <Cpu className="w-3.5 h-3.5" style={{ color: "var(--ink-muted)" }} />
                CPU 通用轻量版
              </div>
              <div className="text-[11px] mt-1" style={{ color: "var(--ink-muted)" }}>
                下载约 550 MB · 兼容所有电脑，无需独立显卡
              </div>
            </button>
          </div>
        </div>

        {/* Network Mirror & Proxy */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-0.5">
          <label
            className="flex items-center gap-2 text-xs px-3 py-2 rounded-lg border cursor-pointer"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <input
              type="checkbox"
              disabled={installing}
              checked={useChinaMirror}
              onChange={(e) => setUseChinaMirror(e.target.checked)}
              className="accent-[#2c5e4f]"
            />
            <span>启用国内镜像加速（清华 / 华为云）</span>
          </label>

          <input
            type="text"
            disabled={installing}
            value={proxyUrl}
            onChange={(e) => setProxyUrl(e.target.value)}
            placeholder="可选 HTTP 代理，如 http://127.0.0.1:7879"
            className="h-9 px-3 rounded-lg border text-xs outline-none disabled:opacity-60"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
              color: "var(--ink-primary)",
            }}
          />
        </div>

        {/* Live Progress & Logs */}
        {(installing || progress) && (
          <div
            className="rounded-xl p-3 border space-y-2"
            style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium truncate pr-2">
                {progress?.message || "正在初始化..."}
              </span>
              <span className="mono-num font-semibold shrink-0" style={{ color: "var(--accent-primary)" }}>
                {Math.max(0, Math.min(100, progress?.percent ?? 0))}%
              </span>
            </div>
            <div
              className="w-full h-2 rounded-full overflow-hidden"
              style={{ backgroundColor: "var(--border-subtle)" }}
            >
              <div
                className="h-full transition-all duration-300"
                style={{
                  width: `${Math.max(2, Math.min(100, progress?.percent ?? 0))}%`,
                  backgroundColor: "var(--accent-primary)",
                }}
              />
            </div>
            {logs.length > 0 && (
              <div
                ref={logBoxRef}
                className="h-28 overflow-y-auto rounded-lg p-2 font-mono text-[10px] leading-relaxed bg-black/85 text-zinc-200 select-text"
              >
                {logs.map((line, i) => (
                  <div key={i} className="break-all">
                    {line}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {errorMsg && (
          <div className="p-2.5 rounded-lg border border-red-300 bg-red-50 text-red-700 text-xs break-words">
            {errorMsg}
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-2 pt-1">
          {installing ? (
            <button
              type="button"
              onClick={handleCancelInstall}
              className="h-9 px-4 rounded-lg border text-xs font-medium text-red-600 border-red-300 hover:bg-red-50 transition"
            >
              取消下载
            </button>
          ) : (
            <>
              <button
                type="button"
                disabled={savingDir}
                onClick={handleSaveSettingsOnly}
                className="h-9 px-3.5 rounded-lg border text-xs font-medium hover:opacity-85 disabled:opacity-50 transition"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                  color: "var(--ink-primary)",
                }}
              >
                仅保存目录
              </button>
              <button
                type="button"
                data-testid="start-runtime-install-btn"
                onClick={handleStartInstall}
                className="h-9 px-4 rounded-lg text-xs font-semibold text-white inline-flex items-center gap-1.5 hover:opacity-90 transition"
                style={{ backgroundColor: "var(--accent-primary)" }}
              >
                {installing ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                {isReady ? "重新校验 / 更新环境" : "开始下载并安装"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
