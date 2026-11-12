import React from "react";
import { CheckCircle2, Play, Sparkles } from "lucide-react";
import type { NoteMetadata, NotePatch, SimplicityMode } from "../types/api";

interface QuickFixSidebarProps {
  detectedKey: string;
  keyIsHeuristic: boolean;
  detectedTimeSignature: string;
  timeSignatureIsHeuristic: boolean;
  simplicityMode: SimplicityMode;
  accConfidenceEstimate: number;
  notesMetadata: NoteMetadata[];
  selectedNoteId?: string | null;
  isRequantizing: boolean;
  onChangeKey: (newKey: string) => void;
  onChangeTimeSignature: (newTs: string) => void;
  onChangeSimplicity: (mode: SimplicityMode) => void;
  onApplyPatch: (patch: NotePatch, resolvedMessage?: string) => void;
  onAcceptAllReviews: () => void;
  onFocusNote: (note: NoteMetadata) => void;
  onPlayMeasure: (measure: number) => void;
}

const KEY_OPTIONS = [
  "C Major",
  "G Major",
  "D Major",
  "A Major",
  "F Major",
  "Bb Major",
  "Eb Major",
  "Ab Major",
  "A Minor",
  "E Minor",
  "D Minor",
  "C Minor",
  "F# Minor",
];

const TIME_SIG_OPTIONS = [
  { value: "12/8", label: "12/8 (复合拍)" },
  { value: "6/8", label: "6/8 (复合拍)" },
  { value: "4/4", label: "4/4 (四四拍)" },
  { value: "3/4", label: "3/4 (三四拍)" },
  { value: "2/4", label: "2/4 (二四拍)" },
];

export const QuickFixSidebar: React.FC<QuickFixSidebarProps> = ({
  detectedKey,
  keyIsHeuristic,
  detectedTimeSignature,
  timeSignatureIsHeuristic,
  simplicityMode,
  accConfidenceEstimate,
  notesMetadata,
  selectedNoteId,
  isRequantizing,
  onChangeKey,
  onChangeTimeSignature,
  onChangeSimplicity,
  onApplyPatch,
  onAcceptAllReviews,
  onFocusNote,
  onPlayMeasure,
}) => {
  const reviewNotes = notesMetadata.filter((n) => !n.deleted && n.needs_review);
  const accPct = Math.round(accConfidenceEstimate * 100);
  const keyList = KEY_OPTIONS.includes(detectedKey)
    ? KEY_OPTIONS
    : [detectedKey, ...KEY_OPTIONS];

  return (
    <aside
      className="no-print w-80 shrink-0 border-l flex flex-col overflow-hidden select-none"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Top: Global Score Settings */}
      <div className="p-4 border-b space-y-3" style={{ borderColor: "var(--border-subtle)" }}>
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold">乐谱全局设定</h2>
          {isRequantizing && (
            <span className="text-[11px]" style={{ color: "var(--accent-primary)" }}>
              重排中...
            </span>
          )}
        </div>

        <div className="grid grid-cols-2 gap-2.5">
          <div>
            <label
              className="block text-[11px] mb-1"
              style={{ color: "var(--ink-muted)" }}
            >
              调号 {keyIsHeuristic ? "(推测)" : ""}
            </label>
            <select
              value={detectedKey}
              disabled={isRequantizing}
              onChange={(e) => onChangeKey(e.target.value)}
              className="w-full h-8 px-2 rounded-lg text-xs border outline-none"
              style={{
                backgroundColor: "var(--bg-paper)",
                borderColor: "var(--border-subtle)",
                color: "var(--ink-primary)",
              }}
            >
              {keyList.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              className="block text-[11px] mb-1"
              style={{ color: "var(--ink-muted)" }}
            >
              拍号 {timeSignatureIsHeuristic ? "(启发式)" : ""}
            </label>
            <select
              value={detectedTimeSignature}
              disabled={isRequantizing}
              onChange={(e) => onChangeTimeSignature(e.target.value)}
              className="w-full h-8 px-2 rounded-lg text-xs border outline-none"
              style={{
                backgroundColor: "var(--bg-paper)",
                borderColor: "var(--border-subtle)",
                color: "var(--ink-primary)",
              }}
            >
              {TIME_SIG_OPTIONS.map((ts) => (
                <option key={ts.value} value={ts.value}>
                  {ts.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div>
          <label className="block text-[11px] mb-1" style={{ color: "var(--ink-muted)" }}>
            谱面繁简度
          </label>
          <select
            value={simplicityMode}
            disabled={isRequantizing}
            onChange={(e) => onChangeSimplicity(e.target.value as SimplicityMode)}
            className="w-full h-8 px-2 rounded-lg text-xs border outline-none"
            style={{
              backgroundColor: "var(--bg-paper)",
              borderColor: "var(--border-subtle)",
              color: "var(--ink-primary)",
            }}
          >
            <option value="standard">标准原版 (保留倚音与十六分音符)</option>
            <option value="simplified">初学者简化版 (自动过滤装饰音)</option>
          </select>
        </div>
      </div>

      {/* Middle: AI Proofreading Queue */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <span
              className="w-2 h-2 rounded-full"
              style={{
                backgroundColor:
                  reviewNotes.length > 0 ? "var(--accent-amber)" : "var(--accent-primary)",
              }}
            />
            <h3 className="text-xs font-semibold">
              AI 待确认音符 ( <span className="mono-num">{reviewNotes.length}</span> )
            </h3>
          </div>

          <button
            type="button"
            disabled={reviewNotes.length === 0 || isRequantizing}
            onClick={onAcceptAllReviews}
            className="text-xs font-medium disabled:opacity-40 hover:underline"
            style={{ color: "var(--accent-primary)" }}
          >
            全部采用
          </button>
        </div>

        <p className="text-[11px] leading-relaxed" style={{ color: "var(--ink-muted)" }}>
          全曲 <span className="font-semibold mono-num">{accPct}%</span> 音符已自动对齐，仅剩以下{" "}
          <span className="font-semibold mono-num" style={{ color: "var(--accent-amber)" }}>
            {reviewNotes.length} 处
          </span>{" "}
          建议您听音确认：
        </p>

        {reviewNotes.length === 0 ? (
          <div
            className="rounded-xl p-5 border text-center space-y-2"
            style={{
              backgroundColor: "rgba(44, 94, 79, 0.08)",
              borderColor: "rgba(44, 94, 79, 0.35)",
            }}
          >
            <CheckCircle2
              className="w-7 h-7 mx-auto"
              style={{ color: "var(--accent-primary)" }}
            />
            <div className="text-xs font-semibold" style={{ color: "var(--accent-primary)" }}>
              全曲已 100% 校对完成
            </div>
            <p className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
              您可以直接点击右上角导出高清 PDF 琴谱
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {reviewNotes.map((note, idx) => {
              const isGrace = note.review_reason === "grace_candidate" || note.is_grace;
              const categoryLabel = isGrace
                ? `${note.hand === "left" ? "左手" : "右手"}倚音候选`
                : note.review_reason === "hand_ambiguous"
                ? "左右手交界区"
                : "低置信度音符";

              const isSelected = selectedNoteId === note.id;

              return (
                <div
                  key={note.id}
                  data-review-note-id={note.id}
                  onClick={() => onFocusNote(note)}
                  className="rounded-xl p-3 border cursor-pointer transition hover:shadow-sm space-y-2"
                  style={{
                    backgroundColor: "var(--bg-paper)",
                    borderColor: isSelected ? "#E11D48" : "var(--border-subtle)",
                    boxShadow: isSelected ? "0 0 0 2px rgba(225, 29, 72, 0.2)" : undefined,
                  }}
                >
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-semibold" style={{ color: "var(--accent-amber)" }}>
                      #{idx + 1} · 第 {note.measure} 小节 · {categoryLabel}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onPlayMeasure(note.measure);
                      }}
                      className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded hover:opacity-80"
                      style={{ color: "var(--accent-primary)" }}
                    >
                      <Play className="w-2.5 h-2.5" />
                      试听
                    </button>
                  </div>

                  <div className="flex items-baseline justify-between">
                    <span className="text-sm font-semibold mono-num">
                      {note.pitch} {isGrace ? "(倚音)" : ""}
                    </span>
                    <span className="text-[10px] mono-num" style={{ color: "var(--ink-muted)" }}>
                      置信度 {(note.confidence * 100).toFixed(0)}%
                    </span>
                  </div>

                  {note.review_detail && (
                    <p className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                      {note.review_detail}
                    </p>
                  )}

                  {isGrace ? (
                    <div className="grid grid-cols-3 gap-1.5 pt-1">
                      <button
                        type="button"
                        data-testid={`accept-review-${note.id}`}
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, keep_grace: true, accept_review: true },
                            `已采用 ${note.pitch} 倚音建议`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium text-white disabled:opacity-40"
                        style={{ backgroundColor: "var(--accent-primary)" }}
                      >
                        采用
                      </button>
                      <button
                        type="button"
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, keep_grace: true },
                            `已保留 ${note.pitch} 倚音`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium border disabled:opacity-40"
                        style={{
                          borderColor: "var(--border-subtle)",
                          color: "var(--ink-primary)",
                        }}
                      >
                        保留倚音
                      </button>
                      <button
                        type="button"
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, deleted: true },
                            `已删除 ${note.pitch} 倚音`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium border disabled:opacity-40"
                        style={{
                          borderColor: "var(--border-subtle)",
                          color: "var(--ink-primary)",
                        }}
                      >
                        删除倚音
                      </button>
                    </div>
                  ) : (
                    <div className="grid grid-cols-3 gap-1.5 pt-1">
                      <button
                        type="button"
                        data-testid={`accept-review-${note.id}`}
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, hand: note.hand, accept_review: true },
                            `已采用 ${note.pitch} (${note.hand === "left" ? "左手" : "右手"})`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium text-white disabled:opacity-40"
                        style={{ backgroundColor: "var(--accent-primary)" }}
                      >
                        采用
                      </button>
                      <button
                        type="button"
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, hand: "right" },
                            `已将 ${note.pitch} 归入右手`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium disabled:opacity-40"
                        style={{
                          backgroundColor:
                            note.hand === "right"
                              ? "rgba(44, 94, 79, 0.14)"
                              : "transparent",
                          color: "var(--ink-primary)",
                          border: `1px solid ${
                            note.hand === "right" ? "var(--accent-primary)" : "var(--border-subtle)"
                          }`,
                        }}
                      >
                        归右手
                      </button>
                      <button
                        type="button"
                        disabled={isRequantizing}
                        onClick={(e) => {
                          e.stopPropagation();
                          onApplyPatch(
                            { id: note.id, hand: "left" },
                            `已将 ${note.pitch} 移入左手`
                          );
                        }}
                        className="h-7 rounded-lg text-[11px] font-medium disabled:opacity-40"
                        style={{
                          backgroundColor:
                            note.hand === "left" ? "var(--accent-lh)" : "transparent",
                          color: note.hand === "left" ? "#ffffff" : "var(--ink-primary)",
                          border: "1px solid var(--border-subtle)",
                        }}
                      >
                        移入左手
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Footer Status */}
      <div
        className="px-4 py-2.5 border-t flex items-center justify-between text-[11px]"
        style={{ borderColor: "var(--border-subtle)", color: "var(--ink-muted)" }}
      >
        <span className="inline-flex items-center gap-1.5">
          <span
            className="w-2 h-2 rounded-full"
            style={{ backgroundColor: "var(--accent-primary)" }}
          />
          AI 准确率预估:{" "}
          <span className="font-semibold mono-num">
            {(accConfidenceEstimate * 100).toFixed(1)}%
          </span>
        </span>
        <span className="inline-flex items-center gap-1 mono-num">
          <Sparkles className="w-3 h-3" />
          Transkun V2
        </span>
      </div>
    </aside>
  );
};
