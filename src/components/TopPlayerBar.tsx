import React, { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  Download,
  FileMusic,
  Moon,
  Pause,
  Piano,
  Play,
  Plus,
  SkipBack,
  Sun,
} from "lucide-react";
import type { ListeningChannel, WorkbenchViewMode } from "../types/api";
import type { WorkspaceTrackItem } from "./WorkspaceSidebar";

interface TopPlayerBarProps {
  tracks: WorkspaceTrackItem[];
  activeTrackId: string;
  onSelectTrack: (id: string) => void;
  onOpenImport: () => void;
  isPlaying: boolean;
  onTogglePlay: () => void;
  onRewind: () => void;
  playbackRate: number;
  onChangePlaybackRate: (rate: number) => void;
  currentMeasure: number;
  currentSec: number;
  channel: ListeningChannel;
  onChangeChannel: (ch: ListeningChannel) => void;
  viewMode: WorkbenchViewMode;
  onChangeViewMode: (mode: WorkbenchViewMode) => void;
  isDark: boolean;
  onToggleTheme: () => void;
  onOpenExport: () => void;
  hasScore: boolean;
}

function formatClock(sec: number): string {
  const safe = Math.max(0, sec);
  const mins = Math.floor(safe / 60);
  const secs = safe - mins * 60;
  const whole = Math.floor(secs);
  const tenths = Math.floor((secs - whole) * 10);
  return `${String(mins).padStart(2, "0")}:${String(whole).padStart(2, "0")}.${tenths}`;
}

export const TopPlayerBar: React.FC<TopPlayerBarProps> = ({
  tracks,
  activeTrackId,
  onSelectTrack,
  onOpenImport,
  isPlaying,
  onTogglePlay,
  onRewind,
  playbackRate,
  onChangePlaybackRate,
  currentMeasure,
  currentSec,
  channel,
  onChangeChannel,
  viewMode,
  onChangeViewMode,
  isDark,
  onToggleTheme,
  onOpenExport,
  hasScore,
}) => {
  const [speedOpen, setSpeedOpen] = useState(false);
  const [customRateInput, setCustomRateInput] = useState<string>(String(playbackRate));
  const speedWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setCustomRateInput(String(Number(playbackRate.toFixed(2))));
  }, [playbackRate]);

  useEffect(() => {
    if (!speedOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (speedWrapRef.current && !speedWrapRef.current.contains(e.target as Node)) {
        setSpeedOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setSpeedOpen(false);
    };
    document.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleKey);
    };
  }, [speedOpen]);

  const applyRate = (raw: number) => {
    if (!Number.isFinite(raw)) return;
    const clamped = Math.round(Math.max(0.25, Math.min(2.5, raw)) * 100) / 100;
    onChangePlaybackRate(clamped);
    setCustomRateInput(String(clamped));
  };

  const commitCustomInput = () => {
    const parsed = Number.parseFloat(customRateInput);
    if (Number.isFinite(parsed)) {
      applyRate(parsed);
    } else {
      setCustomRateInput(String(Number(playbackRate.toFixed(2))));
    }
  };

  const speedPresets = [0.5, 0.75, 1.0, 1.25, 1.5];
  const speedLabel = Number.isInteger(playbackRate * 10)
    ? `${playbackRate.toFixed(1)}x`
    : `${Number(playbackRate.toFixed(2))}x`;
  const channelOptions: { id: ListeningChannel; label: string }[] = [
    { id: "audio_only", label: "原曲" },
    { id: "both", label: "原曲 + 五线谱同听" },
    { id: "score_only", label: "五线谱" },
  ];
  const viewModeOptions: { id: WorkbenchViewMode; label: string; icon: React.ReactNode }[] = [
    { id: "sheet", label: "五线谱", icon: <FileMusic className="w-3.5 h-3.5" /> },
    { id: "waterfall", label: "MIDI 瀑布流", icon: <Piano className="w-3.5 h-3.5" /> },
  ];

  return (
    <header
      className="no-print h-14 px-4 border-b flex items-center justify-between gap-3 shrink-0 select-none"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Left: Track Switcher & Import */}
      <div className="flex items-center gap-2.5 min-w-0">

        <select
          value={activeTrackId}
          onChange={(e) => onSelectTrack(e.target.value)}
          className="h-8 px-2.5 rounded-lg text-xs border max-w-[200px] truncate outline-none"
          style={{
            backgroundColor: "var(--bg-paper)",
            borderColor: "var(--border-subtle)",
            color: "var(--ink-primary)",
          }}
        >
          {tracks.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
            </option>
          ))}
        </select>

        <button
          type="button"
          onClick={onOpenImport}
          className="h-8 px-2.5 rounded-lg text-xs font-medium border inline-flex items-center gap-1 shrink-0 hover:opacity-85 transition"
          style={{
            backgroundColor: "var(--bg-paper)",
            borderColor: "var(--border-subtle)",
            color: "var(--ink-primary)",
          }}
        >
          <Plus className="w-3.5 h-3.5" />
          导入新曲
        </button>
      </div>

      {/* Center: Playback Controls, Position & Audio Mode */}
      <div className="flex items-center gap-2.5 shrink-0">
        <div
          className="h-8 px-1.5 rounded-lg border flex items-center gap-1"
          style={{
            backgroundColor: "var(--bg-paper)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <button
            type="button"
            onClick={onRewind}
            disabled={!hasScore}
            title="回到开头"
            className="p-1 rounded hover:opacity-75 disabled:opacity-40 transition"
          >
            <SkipBack className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onTogglePlay}
            disabled={!hasScore}
            className="h-6 px-2.5 rounded-md text-xs font-medium text-white inline-flex items-center gap-1 disabled:opacity-40 transition"
            style={{ backgroundColor: "var(--accent-primary)" }}
          >
            {isPlaying ? <Pause className="w-3 h-3" /> : <Play className="w-3 h-3" />}
            {isPlaying ? "暂停" : "播放"}
          </button>

          <div ref={speedWrapRef} className="relative">
            <button
              type="button"
              onClick={() => setSpeedOpen((v) => !v)}
              disabled={!hasScore}
              title="自定义播放倍速 (0.25x - 2.50x)"
              className="px-1.5 py-0.5 rounded text-[11px] mono-num inline-flex items-center gap-0.5 hover:opacity-80 disabled:opacity-40 transition"
              style={{ color: playbackRate === 1 ? "var(--ink-muted)" : "var(--accent-primary)" }}
            >
              <span>{speedLabel}</span>
              <ChevronDown className="w-3 h-3 opacity-70" />
            </button>

            {speedOpen && hasScore && (
              <div
                className="absolute right-0 top-9 z-50 w-56 rounded-xl border p-3 shadow-lg space-y-2.5"
                style={{
                  backgroundColor: "var(--bg-panel)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between text-[11px]">
                  <span className="font-semibold" style={{ color: "var(--ink-primary)" }}>
                    播放倍速
                  </span>
                  <span className="mono-num" style={{ color: "var(--ink-muted)" }}>
                    0.25x – 2.50x
                  </span>
                </div>

                <div className="grid grid-cols-5 gap-1">
                  {speedPresets.map((preset) => {
                    const active = Math.abs(playbackRate - preset) < 0.005;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => applyRate(preset)}
                        className="h-6 rounded text-[10px] font-medium mono-num border transition"
                        style={{
                          backgroundColor: active ? "var(--accent-primary)" : "var(--bg-paper)",
                          borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                          color: active ? "#FFFFFF" : "var(--ink-primary)",
                        }}
                      >
                        {preset}x
                      </button>
                    );
                  })}
                </div>

                <input
                  type="range"
                  min={0.25}
                  max={2.5}
                  step={0.05}
                  value={Math.max(0.25, Math.min(2.5, playbackRate))}
                  onChange={(e) => applyRate(Number.parseFloat(e.target.value))}
                  className="w-full accent-[#2C5E4F] cursor-pointer"
                />

                <div className="flex items-center gap-1.5">
                  <div
                    className="flex-1 h-7 px-2 rounded-md border flex items-center gap-1"
                    style={{
                      backgroundColor: "var(--bg-paper)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <input
                      type="number"
                      min={0.25}
                      max={2.5}
                      step={0.05}
                      value={customRateInput}
                      onChange={(e) => setCustomRateInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          commitCustomInput();
                          setSpeedOpen(false);
                        }
                      }}
                      className="w-full bg-transparent text-xs mono-num outline-none"
                      style={{ color: "var(--ink-primary)" }}
                    />
                    <span className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                      x
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      commitCustomInput();
                      setSpeedOpen(false);
                    }}
                    className="h-7 px-2.5 rounded-md text-[11px] font-medium text-white shrink-0"
                    style={{ backgroundColor: "var(--accent-primary)" }}
                  >
                    应用
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <div
          className="h-8 px-3 rounded-lg border flex items-center gap-2 text-xs"
          style={{
            backgroundColor: "var(--bg-paper)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <span className="font-medium">第 {currentMeasure} 小节</span>
          <span style={{ color: "var(--border-subtle)" }}>|</span>
          <span className="mono-num" style={{ color: "var(--ink-muted)" }}>
            {formatClock(currentSec)}
          </span>
        </div>

        <div
          className="h-8 p-0.5 rounded-lg border hidden md:flex items-center gap-0.5"
          style={{
            backgroundColor: "var(--bg-workbench)",
            borderColor: "var(--border-subtle)",
          }}
        >
          {channelOptions.map((opt) => {
            const active = channel === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => onChangeChannel(opt.id)}
                className="h-6 px-2.5 rounded-md text-[11px] font-medium transition"
                style={{
                  backgroundColor: active ? "var(--bg-paper)" : "transparent",
                  color: active ? "var(--ink-primary)" : "var(--ink-muted)",
                  boxShadow: active ? "0 1px 2px rgba(0,0,0,0.06)" : "none",
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Right: View Mode, Theme & Export */}
      <div className="flex items-center gap-2 shrink-0">
        {hasScore && (
          <div
            data-testid="view-mode-switcher"
            className="h-8 p-0.5 rounded-lg border flex items-center gap-0.5"
            style={{
              backgroundColor: "var(--bg-workbench)",
              borderColor: "var(--border-subtle)",
            }}
          >
            {viewModeOptions.map((opt) => {
              const active = viewMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`view-mode-${opt.id}`}
                  onClick={() => onChangeViewMode(opt.id)}
                  className="h-6 px-2.5 rounded-md text-[11px] font-medium inline-flex items-center gap-1 transition"
                  style={{
                    backgroundColor: active ? "var(--bg-paper)" : "transparent",
                    color: active ? "var(--ink-primary)" : "var(--ink-muted)",
                    boxShadow: active ? "0 1px 2px rgba(0,0,0,0.06)" : "none",
                  }}
                >
                  {opt.icon}
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          className="h-8 px-2.5 rounded-lg text-xs font-medium border inline-flex items-center gap-1.5 hover:opacity-85 transition"
          style={{
            backgroundColor: "var(--bg-paper)",
            borderColor: "var(--border-subtle)",
            color: "var(--ink-primary)",
          }}
        >
          {isDark ? <Sun className="w-3.5 h-3.5" /> : <Moon className="w-3.5 h-3.5" />}
          {isDark ? "浅色工作台" : "深色工作台"}
        </button>

        <button
          type="button"
          onClick={onOpenExport}
          disabled={!hasScore}
          className="h-8 px-3 rounded-lg text-xs font-semibold text-white inline-flex items-center gap-1.5 disabled:opacity-40 transition"
          style={{ backgroundColor: "var(--accent-primary)" }}
        >
          <Download className="w-3.5 h-3.5" />
          导出 PDF 琴谱
        </button>
      </div>
    </header>
  );
};
