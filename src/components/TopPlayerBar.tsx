import React from "react";
import {
  Download,
  Moon,
  Music,
  Pause,
  Play,
  Plus,
  SkipBack,
  Sun,
} from "lucide-react";
import type { ListeningChannel } from "../types/api";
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
  onToggleRate: () => void;
  currentMeasure: number;
  currentSec: number;
  channel: ListeningChannel;
  onChangeChannel: (ch: ListeningChannel) => void;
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
  onToggleRate,
  currentMeasure,
  currentSec,
  channel,
  onChangeChannel,
  isDark,
  onToggleTheme,
  onOpenExport,
  hasScore,
}) => {
  const channelOptions: { id: ListeningChannel; label: string }[] = [
    { id: "audio_only", label: "只听原曲" },
    { id: "both", label: "原曲 + 五线谱同听" },
    { id: "score_only", label: "只听五线谱" },
  ];

  return (
    <header
      className="no-print h-14 px-4 border-b flex items-center justify-between gap-3 shrink-0 select-none"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Left: Brand, Track Switcher & Import */}
      <div className="flex items-center gap-2.5 min-w-0">
        <div className="flex items-center gap-2 shrink-0">
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center text-white"
            style={{ backgroundColor: "var(--accent-primary)" }}
          >
            <Music className="w-4 h-4" />
          </div>
          <span className="font-semibold text-sm tracking-tight">Piano2Score</span>
        </div>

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

          <button
            type="button"
            onClick={onToggleRate}
            disabled={!hasScore}
            title="切换播放倍速 (1.0x / 0.75x)"
            className="px-1.5 py-0.5 rounded text-[11px] mono-num hover:opacity-75 disabled:opacity-40 transition"
            style={{ color: "var(--ink-muted)" }}
          >
            {playbackRate.toFixed(playbackRate === 1 ? 1 : 2)}x
          </button>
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
          className="h-8 p-0.5 rounded-lg border hidden xl:flex items-center gap-0.5"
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

      {/* Right: Theme & Export */}
      <div className="flex items-center gap-2 shrink-0">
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
