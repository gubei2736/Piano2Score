import React, { useMemo } from "react";
import { BookmarkPlus, Check, Plus, RotateCcw, Trash2 } from "lucide-react";
import type { NoteMetadata } from "../types/api";

export interface WorkspaceTrackItem {
  id: string;
  title: string;
  subtitle?: string;
  isDemo?: boolean;
  isStaged?: boolean;
}

export interface StagedDraftItem {
  id: string;
  title: string;
  detectedKey: string;
  detectedTimeSignature: string;
  updatedAt: number;
}

interface WorkspaceSidebarProps {
  tracks: WorkspaceTrackItem[];
  activeTrackId: string;
  onSelectTrack: (id: string) => void;
  onStageTrack: (id: string) => void;
  onDeleteTrack: (id: string) => void;
  stagedDrafts: StagedDraftItem[];
  onResumeDraft: (id: string) => void;
  onDeleteDraft: (id: string) => void;
  onOpenImport: () => void;
  notesMetadata: NoteMetadata[];
  totalMeasures: number;
  currentMeasure: number;
  onJumpMeasure: (measure: number) => void;
}

interface MeasureRow {
  kind: "single" | "range";
  startMeasure: number;
  endMeasure: number;
  pendingCount: number;
  firstBadgeIndex?: number;
}

export const WorkspaceSidebar: React.FC<WorkspaceSidebarProps> = ({
  tracks,
  activeTrackId,
  onSelectTrack,
  onStageTrack,
  onDeleteTrack,
  stagedDrafts,
  onResumeDraft,
  onDeleteDraft,
  onOpenImport,
  notesMetadata,
  totalMeasures,
  currentMeasure,
  onJumpMeasure,
}) => {
  const activeTrackItem = tracks.find((t) => t.id === activeTrackId) || null;
  const openTrackIds = useMemo(() => new Set(tracks.map((t) => t.id)), [tracks]);
  const closedStagedDrafts = useMemo(
    () => stagedDrafts.filter((d) => !openTrackIds.has(d.id)),
    [stagedDrafts, openTrackIds]
  );
  const measureRows = useMemo<MeasureRow[]>(() => {
    const count = Math.max(1, totalMeasures);
    const pendingByMeasure = new Map<number, number>();
    const firstIdxByMeasure = new Map<number, number>();
    let badgeSeq = 0;

    for (const note of notesMetadata) {
      if (!note.deleted && note.needs_review) {
        badgeSeq += 1;
        pendingByMeasure.set(note.measure, (pendingByMeasure.get(note.measure) || 0) + 1);
        if (!firstIdxByMeasure.has(note.measure)) {
          firstIdxByMeasure.set(note.measure, badgeSeq);
        }
      }
    }

    const rows: MeasureRow[] = [];
    let m = 1;
    while (m <= count) {
      const pending = pendingByMeasure.get(m) || 0;
      if (pending > 0 || m <= 4) {
        rows.push({
          kind: "single",
          startMeasure: m,
          endMeasure: m,
          pendingCount: pending,
          firstBadgeIndex: firstIdxByMeasure.get(m),
        });
        m += 1;
      } else {
        const start = m;
        while (m <= count && (pendingByMeasure.get(m) || 0) === 0 && m - start < 3) {
          m += 1;
        }
        const end = m - 1;
        rows.push({
          kind: start === end ? "single" : "range",
          startMeasure: start,
          endMeasure: end,
          pendingCount: 0,
        });
      }
    }
    return rows;
  }, [notesMetadata, totalMeasures]);

  return (
    <aside
      className="no-print w-56 shrink-0 flex flex-col border-r select-none overflow-hidden"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Top: Workspace Tracks */}
      <div className="p-3.5 border-b" style={{ borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center justify-between mb-2.5">
          <span className="text-xs font-semibold tracking-wide" style={{ color: "var(--ink-muted)" }}>
            工作台曲目
          </span>
          <button
            type="button"
            onClick={onOpenImport}
            className="inline-flex items-center gap-1 text-xs font-medium px-2 py-0.5 rounded hover:opacity-80 transition"
            style={{ color: "var(--accent-primary)" }}
          >
            <Plus className="w-3.5 h-3.5" />
            导入
          </button>
        </div>

        <div className="space-y-1 max-h-36 overflow-y-auto pr-0.5">
          {tracks.map((track) => {
            const isActive = track.id === activeTrackId;
            return (
              <div
                key={track.id}
                className="group rounded-lg text-xs flex items-center justify-between transition"
                style={{
                  backgroundColor: isActive ? "var(--bg-paper)" : "transparent",
                  border: isActive ? "1px solid var(--border-subtle)" : "1px solid transparent",
                }}
              >
                <button
                  type="button"
                  onClick={() => onSelectTrack(track.id)}
                  className="flex-1 min-w-0 text-left px-2.5 py-2 flex items-center gap-1.5"
                  style={{
                    color: isActive ? "var(--ink-primary)" : "var(--ink-muted)",
                    fontWeight: isActive ? 600 : 400,
                  }}
                >
                  {isActive && (
                    <span
                      className="w-2 h-2 rounded-full shrink-0"
                      style={{ backgroundColor: "var(--accent-primary)" }}
                    />
                  )}
                  <span className="truncate">{track.title}</span>
                </button>
                <div className="flex items-center gap-1 pr-1.5 shrink-0">
                  {track.isStaged && (
                    <span
                      className="px-1.5 py-0.5 rounded text-[10px]"
                      style={{
                        backgroundColor: "rgba(44, 94, 79, 0.14)",
                        color: "var(--accent-primary)",
                      }}
                    >
                      已暂存
                    </span>
                  )}
                  <button
                    type="button"
                    data-testid={`delete-track-${track.id}`}
                    title={`删除曲目 ${track.title}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onDeleteTrack(track.id);
                    }}
                    className="p-1 rounded opacity-55 group-hover:opacity-100 hover:bg-red-500/15 hover:text-red-500 transition"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {activeTrackItem && (
          <div className="mt-2.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="stage-active-track"
              onClick={() => onStageTrack(activeTrackItem.id)}
              title="保存当前校对进度以便以后继续编辑"
              className="h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center justify-center gap-1 hover:opacity-85 transition"
              style={{
                backgroundColor: activeTrackItem.isStaged ? "rgba(44, 94, 79, 0.12)" : "var(--bg-paper)",
                borderColor: activeTrackItem.isStaged ? "var(--accent-primary)" : "var(--border-subtle)",
                color: activeTrackItem.isStaged ? "var(--accent-primary)" : "var(--ink-primary)",
              }}
            >
              <BookmarkPlus className="w-3 h-3 shrink-0" />
              {activeTrackItem.isStaged ? "更新暂存" : "暂存曲目"}
            </button>
            <button
              type="button"
              data-testid="delete-active-track"
              onClick={() => onDeleteTrack(activeTrackItem.id)}
              title="删除当前曲目及关联缓存"
              className="h-7 px-2 rounded-md border text-[11px] font-medium inline-flex items-center justify-center gap-1 text-red-600 dark:text-red-400 hover:bg-red-500/10 transition"
              style={{
                backgroundColor: "var(--bg-paper)",
                borderColor: "var(--border-subtle)",
              }}
            >
              <Trash2 className="w-3 h-3 shrink-0" />
              删除当前
            </button>
          </div>
        )}

        {closedStagedDrafts.length > 0 && (
          <div className="mt-3 pt-2.5 border-t" style={{ borderColor: "var(--border-subtle)" }}>
            <div className="text-[11px] font-medium mb-1.5" style={{ color: "var(--ink-muted)" }}>
              暂存待续 ({closedStagedDrafts.length})
            </div>
            <div className="space-y-1 max-h-28 overflow-y-auto pr-0.5">
              {closedStagedDrafts.map((draft) => (
                <div
                  key={draft.id}
                  className="px-2 py-1.5 rounded-md border flex items-center justify-between gap-1 text-[11px]"
                  style={{
                    backgroundColor: "var(--bg-paper)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <button
                    type="button"
                    onClick={() => onResumeDraft(draft.id)}
                    className="flex-1 min-w-0 text-left inline-flex items-center gap-1 hover:underline"
                    style={{ color: "var(--ink-primary)" }}
                  >
                    <RotateCcw className="w-3 h-3 shrink-0" style={{ color: "var(--accent-primary)" }} />
                    <span className="truncate">{draft.title}</span>
                  </button>
                  <button
                    type="button"
                    title="移除该暂存"
                    onClick={() => onDeleteDraft(draft.id)}
                    className="p-0.5 rounded opacity-60 hover:opacity-100 hover:text-red-500"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Middle: Measure Quick Jump */}
      <div className="flex-1 overflow-y-auto p-3.5">
        <div className="text-xs font-semibold tracking-wide mb-2.5" style={{ color: "var(--ink-muted)" }}>
          小节快速跳转
        </div>
        <div className="space-y-1.5">
          {measureRows.map((row) => {
            const isCurrent =
              currentMeasure >= row.startMeasure && currentMeasure <= row.endMeasure;
            const label =
              row.kind === "single"
                ? `第 ${row.startMeasure} 小节 (m.${row.startMeasure})`
                : `第 ${row.startMeasure} - ${row.endMeasure} 小节`;

            return (
              <button
                key={`${row.startMeasure}-${row.endMeasure}`}
                type="button"
                onClick={() => onJumpMeasure(row.startMeasure)}
                className="w-full px-2.5 py-2 rounded-lg text-xs flex items-center justify-between transition"
                style={{
                  backgroundColor: isCurrent ? "var(--bg-paper)" : "transparent",
                  border: isCurrent
                    ? "1px solid var(--accent-primary)"
                    : "1px solid transparent",
                  color: "var(--ink-primary)",
                }}
              >
                <span className="truncate font-medium">{label}</span>
                {row.pendingCount > 0 ? (
                  <span
                    className="shrink-0 ml-1.5 px-1.5 py-0.5 rounded text-[10px] font-semibold"
                    style={{
                      backgroundColor: "rgba(200, 125, 32, 0.14)",
                      color: "var(--accent-amber)",
                    }}
                  >
                    #{row.firstBadgeIndex ?? row.pendingCount} 待确认
                  </span>
                ) : (
                  <span
                    className="shrink-0 ml-1.5 inline-flex items-center gap-0.5 text-[10px]"
                    style={{ color: "var(--accent-primary)" }}
                  >
                    <Check className="w-3 h-3" />
                    已对齐
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Bottom: Voice Legend */}
      <div
        className="p-3.5 border-t space-y-2 text-[11px]"
        style={{ borderColor: "var(--border-subtle)", color: "var(--ink-muted)" }}
      >
        <div className="flex items-center gap-2">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: "var(--ink-primary)" }}
          />
          <span>高音谱表 (右手声部)</span>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: "var(--accent-lh)" }}
          />
          <span>低音谱表 (左手声部)</span>
        </div>
        <div className="flex items-center gap-2">
          <span
            className="w-2 h-2 rounded-full shrink-0"
            style={{ backgroundColor: "var(--accent-amber)" }}
          />
          <span>AI 待确认音符 (点击即改)</span>
        </div>
      </div>
    </aside>
  );
};
