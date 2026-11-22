import React, { useEffect, useState } from "react";
import { Bot, CheckCircle2, Copy, Minus, Play, Plus, Redo2, RotateCcw, Sparkles, Undo2 } from "lucide-react";
import type { NoteMetadata, NotePatch, SimplicityMode } from "../types/api";

interface QuickFixSidebarProps {
  detectedKey: string;
  keyIsHeuristic: boolean;
  detectedTimeSignature: string;
  timeSignatureIsHeuristic: boolean;
  averageBpm: number;
  baseBpm?: number;
  downbeatOffset?: number;
  canUndo?: boolean;
  canRedo?: boolean;
  simplicityMode: SimplicityMode;
  accConfidenceEstimate: number;
  notesMetadata: NoteMetadata[];
  selectedNoteId?: string | null;
  isRequantizing: boolean;
  hasAgentApi?: boolean;
  agentInfoSummary?: { baseUrl: string; token: string; jobId: string; isDemo?: boolean } | null;
  onChangeKey: (newKey: string) => void;
  onChangeTimeSignature: (newTs: string) => void;
  onChangeBpm: (newBpm: number) => void;
  onResetBpm?: () => void;
  onChangeDownbeatOffset?: (nextOffset: number) => void;
  onUndo?: () => void;
  onRedo?: () => void;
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
  "E Major",
  "B Major",
  "F# Major",
  "F Major",
  "Bb Major",
  "Eb Major",
  "Ab Major",
  "Db Major",
  "A Minor",
  "E Minor",
  "B Minor",
  "F# Minor",
  "C# Minor",
  "G# Minor",
  "D Minor",
  "G Minor",
  "C Minor",
  "F Minor",
  "Bb Minor",
  "Eb Minor",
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
  averageBpm,
  baseBpm,
  downbeatOffset = 0,
  canUndo = false,
  canRedo = false,
  simplicityMode,
  accConfidenceEstimate,
  notesMetadata,
  selectedNoteId,
  isRequantizing,
  hasAgentApi,
  agentInfoSummary,
  onChangeKey,
  onChangeTimeSignature,
  onChangeBpm,
  onResetBpm,
  onChangeDownbeatOffset,
  onUndo,
  onRedo,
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

  const roundedAvgBpm = Math.max(30, Math.min(240, Math.round(averageBpm || 80)));
  const [draftBpm, setDraftBpm] = useState<number>(roundedAvgBpm);
  const [draftBpmText, setDraftBpmText] = useState<string>(String(roundedAvgBpm));
  const [showAgentApi, setShowAgentApi] = useState<boolean>(false);
  const [copiedAgent, setCopiedAgent] = useState<boolean>(false);
  const [copiedPrompt, setCopiedPrompt] = useState<boolean>(false);

  useEffect(() => {
    const synced = Math.max(30, Math.min(240, Math.round(averageBpm || 80)));
    setDraftBpm(synced);
    setDraftBpmText(String(synced));
  }, [averageBpm]);

  const isCompoundMeter = ["6/8", "9/8", "12/8"].includes(detectedTimeSignature);
  const tempoBeatSymbol = isCompoundMeter ? "♩." : "♩";
  const isBpmModified =
    typeof baseBpm === "number" &&
    baseBpm > 1 &&
    Math.abs((averageBpm || baseBpm) - baseBpm) >= 0.5;

  const commitBpm = (rawVal: number) => {
    const clamped = Math.max(30, Math.min(240, Math.round(Number.isFinite(rawVal) ? rawVal : roundedAvgBpm)));
    setDraftBpm(clamped);
    setDraftBpmText(String(clamped));
    if (Math.abs(clamped - Math.round(averageBpm || 80)) >= 1) {
      onChangeBpm(clamped);
    }
  };

  const buildAgentConfigJson = () => {
    if (!agentInfoSummary) return "";
    return JSON.stringify(
      {
        baseUrl: agentInfoSummary.baseUrl,
        token: agentInfoSummary.token,
        jobId: agentInfoSummary.jobId,
        endpoints: {
          listJobs: "GET /api/v1/jobs",
          getReviews: `GET /api/v1/jobs/${agentInfoSummary.jobId}/reviews?context_measures=0`,
          verifyNotesAudio: `POST /api/v1/jobs/${agentInfoSummary.jobId}/notes/verify`,
          getReference: `GET /api/v1/jobs/${agentInfoSummary.jobId}/reference`,
          getNotes: `GET /api/v1/jobs/${agentInfoSummary.jobId}/notes`,
          validateReviews: `POST /api/v1/jobs/${agentInfoSummary.jobId}/reviews/validate`,
          resolveReviews: `POST /api/v1/jobs/${agentInfoSummary.jobId}/reviews/resolve?include_result=false`,
          undo: `POST /api/v1/jobs/${agentInfoSummary.jobId}/undo`,
          redo: `POST /api/v1/jobs/${agentInfoSummary.jobId}/redo`,
          pollEvents: `GET /api/v1/jobs/${agentInfoSummary.jobId}/events?since=0`,
        },
      },
      null,
      2
    );
  };

  const copyTextToClipboard = async (text: string): Promise<boolean> => {
    try {
      if (window.piano2score?.writeClipboardText) {
        await window.piano2score.writeClipboardText(text);
        return true;
      }
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below for restricted clipboard contexts
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "true");
      ta.style.position = "fixed";
      ta.style.left = "-9999px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  };

  const handleCopyAgentConfig = async () => {
    const payload = buildAgentConfigJson();
    if (!payload) return;
    if (await copyTextToClipboard(payload)) {
      setCopiedAgent(true);
      window.setTimeout(() => setCopiedAgent(false), 1800);
    }
  };

  const handleCopyAgentPrompt = async () => {
    const configJson = buildAgentConfigJson();
    if (!configJson || !agentInfoSummary) return;
    const promptText = `请接管以下 Piano2Score 本地乐谱校对任务。所有 /api/v1/ 请求均需携带请求头 X-P2S-Token: ${agentInfoSummary.token}。

请严格按以下 3~4 步高效流程执行（禁止下载 /result 整谱，禁止手工批量拉 /audio/slice 自行算 FFT，禁止轮询阻塞 SSE）：
1. 拉取待确认队列与服务端提案：
   - 调用 GET /api/v1/jobs/${agentInfoSummary.jobId}/reviews?context_measures=0（仅少数疑难声部需要更多相邻小节时再拉一次 ?context_measures=1 并复用）。
   - 每条待确认音已附带 suggestion {action, confidence, audio_check_recommended, evidence, alternative}；其中 hand_ambiguous 属于单声道无法听音辨别的声部分配问题，直接结合 evidence 与上下文判定，严禁为此拉取音频。
   - 如需同源历史参考，可调用 GET /api/v1/jobs/${agentInfoSummary.jobId}/reference（务必留意 trust_level 与 warning，仅作参考）。
2. 批量获取服务端频谱证据（如需要声学核验）：
   - 对 audio_check_recommended=true 的音（如低置信度/倚音候选），仅需调用 1 次 POST /api/v1/jobs/${agentInfoSummary.jobId}/notes/verify（传入 {"ids": [...]} 或省略 ids 一次校验全部待确认音），直接读取 F0/泛音 SNR、起音跃迁 dB 与 verdict，无需自行下载切片做 FFT。
3. 预检与幂等批量提交：
   - 先用本地脚本整合所有判断（按 OpenAPI oneOf 严格格式构造 decisions：accept | delete | set_hand(+hand) | transpose(+midi_offset) | keep_grace | patch）。
   - 可先调用 POST /api/v1/jobs/${agentInfoSummary.jobId}/reviews/validate 零成本校验 unknown_ids 与 expected_revision。
   - 携带请求头 Idempotency-Key 一次性调用 POST /api/v1/jobs/${agentInfoSummary.jobId}/reviews/resolve?include_result=false（expected_revision 填当前 revision，include_result 填 false）。

连接配置：
${configJson}`;
    if (await copyTextToClipboard(promptText)) {
      setCopiedPrompt(true);
      window.setTimeout(() => setCopiedPrompt(false), 1800);
    }
  };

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
          <div className="flex items-center gap-1.5">
            {isRequantizing && (
              <span className="text-[11px]" style={{ color: "var(--accent-primary)" }}>
                重排中...
              </span>
            )}
            {onUndo && (
              <button
                type="button"
                data-testid="undo-btn"
                disabled={!canUndo || isRequantizing}
                onClick={onUndo}
                className="w-6 h-6 rounded border inline-flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
                title="撤销上一步修改 (Ctrl+Z)"
                aria-label="撤销"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
            )}
            {onRedo && (
              <button
                type="button"
                data-testid="redo-btn"
                disabled={!canRedo || isRequantizing}
                onClick={onRedo}
                className="w-6 h-6 rounded border inline-flex items-center justify-center hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-35"
                style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
                title="重做修改 (Ctrl+Y)"
                aria-label="重做"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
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

        {/* Tempo / BPM Control */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label
              htmlFor="score-bpm-input"
              className="text-[11px] flex items-center gap-1"
              style={{ color: "var(--ink-muted)" }}
            >
              <span>乐谱速度</span>
              <span className="mono-num font-medium" style={{ color: "var(--ink-primary)" }}>
                ({tempoBeatSymbol} = {draftBpm})
              </span>
            </label>
            {isBpmModified && onResetBpm && (
              <button
                type="button"
                data-testid="score-bpm-reset"
                disabled={isRequantizing}
                onClick={onResetBpm}
                className="text-[11px] inline-flex items-center gap-1 hover:underline disabled:opacity-40"
                style={{ color: "var(--accent-primary)" }}
                title={`恢复原曲检测速度 ${Math.round(baseBpm || 80)} BPM`}
              >
                <RotateCcw className="w-3 h-3" />
                原速 {Math.round(baseBpm || 80)}
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              data-testid="score-bpm-decrease"
              disabled={isRequantizing || draftBpm <= 30}
              onClick={() => commitBpm(draftBpm - 5)}
              className="w-7 h-7 rounded-md border flex items-center justify-center shrink-0 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40"
              style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
              title="降速 5 BPM"
              aria-label="降速 5 BPM"
            >
              <Minus className="w-3.5 h-3.5" />
            </button>

            <input
              type="range"
              data-testid="score-bpm-slider"
              min={30}
              max={240}
              step={1}
              value={draftBpm}
              disabled={isRequantizing}
              onChange={(e) => {
                const v = Number(e.target.value);
                setDraftBpm(v);
                setDraftBpmText(String(v));
              }}
              onPointerUp={(e) => commitBpm(Number(e.currentTarget.value))}
              onKeyUp={(e) => commitBpm(Number(e.currentTarget.value))}
              onBlur={(e) => commitBpm(Number(e.currentTarget.value))}
              className="flex-1 min-w-0 accent-[#2c5e4f] cursor-pointer"
              aria-label="乐谱速度滑块"
            />

            <button
              type="button"
              data-testid="score-bpm-increase"
              disabled={isRequantizing || draftBpm >= 240}
              onClick={() => commitBpm(draftBpm + 5)}
              className="w-7 h-7 rounded-md border flex items-center justify-center shrink-0 hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40"
              style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
              title="提速 5 BPM"
              aria-label="提速 5 BPM"
            >
              <Plus className="w-3.5 h-3.5" />
            </button>

            <input
              id="score-bpm-input"
              data-testid="score-bpm-input"
              type="number"
              min={30}
              max={240}
              step={1}
              value={draftBpmText}
              disabled={isRequantizing}
              onChange={(e) => {
                const txt = e.target.value;
                setDraftBpmText(txt);
                const parsed = Number(txt);
                if (txt.trim() !== "" && Number.isFinite(parsed) && parsed >= 30 && parsed <= 240) {
                  setDraftBpm(Math.round(parsed));
                }
              }}
              onBlur={(e) => {
                const txt = e.currentTarget.value;
                const parsed = Number(txt);
                commitBpm(txt.trim() === "" || !Number.isFinite(parsed) ? roundedAvgBpm : parsed);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  const txt = e.currentTarget.value;
                  const parsed = Number(txt);
                  commitBpm(txt.trim() === "" || !Number.isFinite(parsed) ? roundedAvgBpm : parsed);
                }
              }}
              className="w-14 h-7 px-1.5 rounded-md text-xs mono-num text-center border outline-none"
              style={{
                backgroundColor: "var(--bg-paper)",
                borderColor: "var(--border-subtle)",
                color: "var(--ink-primary)",
              }}
              aria-label="乐谱速度数值"
            />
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

        {onChangeDownbeatOffset && (
          <div className="flex items-center justify-between pt-0.5">
            <span className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
              强拍小节线对齐 {downbeatOffset ? `(偏移 ${downbeatOffset > 0 ? `+${downbeatOffset}` : downbeatOffset} 拍)` : "(默认)"}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                data-testid="downbeat-shift-left"
                disabled={isRequantizing}
                onClick={() => onChangeDownbeatOffset(downbeatOffset - 1)}
                className="h-6 px-2 rounded border text-[11px] hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40"
                style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
                title="小节第一拍向左偏移 1 拍"
              >
                -1 拍
              </button>
              <button
                type="button"
                data-testid="downbeat-shift-right"
                disabled={isRequantizing}
                onClick={() => onChangeDownbeatOffset(downbeatOffset + 1)}
                className="h-6 px-2 rounded border text-[11px] hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-40"
                style={{ borderColor: "var(--border-subtle)", color: "var(--ink-primary)" }}
                title="小节第一拍向右偏移 1 拍 (弱起对齐)"
              >
                +1 拍
              </button>
              {downbeatOffset !== 0 && (
                <button
                  type="button"
                  disabled={isRequantizing}
                  onClick={() => onChangeDownbeatOffset(0)}
                  className="h-6 px-1.5 rounded text-[11px] hover:underline disabled:opacity-40"
                  style={{ color: "var(--accent-primary)" }}
                >
                  重置
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Middle: AI Proofreading Queue */}
      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{
                backgroundColor:
                  reviewNotes.length > 0 ? "var(--accent-amber)" : "var(--accent-primary)",
              }}
            />
            <h3 className="text-xs font-semibold truncate">
              AI 待确认音符 ( <span className="mono-num">{reviewNotes.length}</span> )
            </h3>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {hasAgentApi && (
              <button
                type="button"
                data-testid="toggle-agent-api-btn"
                onClick={() => setShowAgentApi((v) => !v)}
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded border text-[11px] hover:bg-black/5 dark:hover:bg-white/10 transition-colors"
                style={{
                  borderColor: showAgentApi ? "var(--accent-primary)" : "var(--border-subtle)",
                  color: showAgentApi ? "var(--accent-primary)" : "var(--ink-muted)",
                }}
                title="查看本地 Agent 自动校对 API 端点"
              >
                <Bot className="w-3 h-3" />
                Agent
              </button>
            )}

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
        </div>

        {showAgentApi && (
          <div
            className="rounded-lg p-2.5 border text-[11px] space-y-1.5"
            style={{
              backgroundColor: "var(--bg-paper)",
              borderColor: "var(--border-subtle)",
              color: "var(--ink-muted)",
            }}
          >
            <div className="flex items-center justify-between">
              <span className="font-medium" style={{ color: "var(--ink-primary)" }}>
                Agent 控制接口 (SSE 实时同步)
              </span>
              {agentInfoSummary && !agentInfoSummary.isDemo && (
                <div className="flex flex-col items-end gap-1">
                  <button
                    type="button"
                    onClick={handleCopyAgentConfig}
                    className="inline-flex items-center gap-1 hover:underline"
                    style={{ color: "var(--accent-primary)" }}
                  >
                    <Copy className="w-3 h-3" />
                    {copiedAgent ? "已复制配置" : "复制配置"}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyAgentPrompt}
                    className="inline-flex items-center gap-1 hover:underline"
                    style={{ color: "var(--accent-primary)" }}
                  >
                    <Copy className="w-3 h-3" />
                    {copiedPrompt ? "已复制提示词" : "复制提示词"}
                  </button>
                </div>
              )}
            </div>
            {!agentInfoSummary || agentInfoSummary.isDemo ? (
              <p className="leading-relaxed">
                当前为静态示例曲目。导入真实钢琴音频完成转录后，外部 Agent 可通过本地 HTTP API 拉取待确认上下文及音频切片并回写校对。
              </p>
            ) : (
              <div className="space-y-1 font-mono text-[10px] break-all">
                <div>Endpoint: {agentInfoSummary.baseUrl}</div>
                <div>Job ID: {agentInfoSummary.jobId}</div>
                <div className="opacity-80">
                  GET /api/v1/jobs/{agentInfoSummary.jobId}/reviews
                </div>
                <div className="opacity-80">
                  POST /api/v1/jobs/{agentInfoSummary.jobId}/reviews/resolve
                </div>
              </div>
            )}
          </div>
        )}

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
