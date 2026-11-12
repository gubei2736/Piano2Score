import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Eye, EyeOff, Trash2 } from "lucide-react";
import type { NoteMetadata, NotePatch, PedalInterval, TimeMapPoint } from "../types/api";
import { qlToSec, secToQl } from "../utils/timeMap";

interface MidiWaterfallCanvasProps {
  title: string;
  detectedKey: string;
  detectedTimeSignature: string;
  averageBpm: number;
  notesMetadata: NoteMetadata[];
  timeMap: TimeMapPoint[];
  pedalIntervals: PedalInterval[];
  durationSec: number;
  isPlaying: boolean;
  selectedNote: NoteMetadata | null;
  onSelectNote: (note: NoteMetadata | null) => void;
  onApplyPatch: (patch: NotePatch, toastMsg?: string) => void;
  onSeekSec: (sec: number) => void;
  onAuditionMidi: (midi: number, durationSec?: number) => void;
  getLivePlaybackSec: () => number;
  currentSec: number;
  toastMessage: string | null;
  isDark: boolean;
}

interface RenderNoteBlock {
  note: NoteMetadata;
  onsetSec: number;
  endSec: number;
}

interface PianoKeyGeometry {
  midi: number;
  isBlack: boolean;
  x: number;
  w: number;
}

const MIN_MIDI = 21; // A0
const MAX_MIDI = 108; // C8
const WHITE_KEY_COUNT = 52;
const BLACK_PCS = new Set([1, 3, 6, 8, 10]);
const NOTE_NAMES_SHARP = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
const COMPOUND_METERS = new Set(["6/8", "9/8", "12/8"]);

function isBlackKey(midi: number): boolean {
  return BLACK_PCS.has(midi % 12);
}

function buildPianoKeysLayout(totalWidth: number): PianoKeyGeometry[] {
  const keys: PianoKeyGeometry[] = [];
  const whiteW = totalWidth / WHITE_KEY_COUNT;
  const blackW = whiteW * 0.62;
  let whiteIdx = 0;
  let lastWhiteX = 0;

  for (let midi = MIN_MIDI; midi <= MAX_MIDI; midi++) {
    const black = isBlackKey(midi);
    if (!black) {
      const x = whiteIdx * whiteW;
      keys.push({ midi, isBlack: false, x, w: whiteW });
      lastWhiteX = x;
      whiteIdx++;
    } else {
      const pc = midi % 12;
      let shift = 0.5;
      if (pc === 1) shift = 0.34;
      else if (pc === 3) shift = 0.28;
      else if (pc === 6) shift = 0.36;
      else if (pc === 8) shift = 0.31;
      else if (pc === 10) shift = 0.25;
      const centerX = lastWhiteX + whiteW - (0.5 - shift) * blackW * 0.35;
      keys.push({ midi, isBlack: true, x: centerX - blackW * 0.5, w: blackW });
    }
  }
  return keys;
}

function formatMidiLabel(midi: number): string {
  const pc = ((midi % 12) + 12) % 12;
  const oct = Math.floor(midi / 12) - 1;
  return `${NOTE_NAMES_SHARP[pc]}${oct}`;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export const MidiWaterfallCanvas: React.FC<MidiWaterfallCanvasProps> = ({
  title,
  detectedKey,
  detectedTimeSignature,
  averageBpm,
  notesMetadata,
  timeMap,
  pedalIntervals,
  durationSec,
  isPlaying,
  selectedNote,
  onSelectNote,
  onApplyPatch,
  onSeekSec,
  onAuditionMidi,
  getLivePlaybackSec,
  currentSec,
  toastMessage,
  isDark,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pressedAuditionRef = useRef<Map<number, number>>(new Map());
  const visibleBlocksRef = useRef<
    Array<{ note: NoteMetadata; x: number; y: number; w: number; h: number }>
  >([]);

  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 460,
  });
  const [lookaheadSec, setLookaheadSec] = useState<number>(3.5);
  const [showNoteLabels, setShowNoteLabels] = useState<boolean>(true);
  const [popoverCoords, setPopoverCoords] = useState<{ x: number; y: number } | null>(null);
  const [auditionVersion, setAuditionVersion] = useState<number>(0);

  const tempoUnitSymbol = COMPOUND_METERS.has(detectedTimeSignature) ? "♩." : "♩";

  const renderNotes = useMemo<RenderNoteBlock[]>(() => {
    const active = notesMetadata.filter((n) => !n.deleted);
    return active
      .map((n) => {
        const onsetQl = secToQl(n.onset_sec, timeMap);
        const endQl = onsetQl + Math.max(0.125, n.duration_ql);
        const rawEnd = qlToSec(endQl, timeMap);
        const endSec = Math.max(n.onset_sec + 0.08, rawEnd);
        return { note: n, onsetSec: n.onset_sec, endSec };
      })
      .sort((a, b) => a.onsetSec - b.onsetSec || a.note.midi - b.note.midi);
  }, [notesMetadata, timeMap]);

  const measureMarkers = useMemo(() => {
    const markers = timeMap
      .filter((pt) => pt.beat === 1)
      .map((pt) => ({ measure: pt.measure, sec: pt.sec }));
    if (markers.length === 0) {
      markers.push({ measure: 1, sec: 0 });
    }
    return markers;
  }, [timeMap]);

  // Observe responsive canvas bounds
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const updateSize = () => {
      const rect = host.getBoundingClientRect();
      const width = Math.max(320, Math.floor(rect.width));
      const height = Math.max(260, Math.floor(rect.height));
      setCanvasSize((prev) =>
        prev.width === width && prev.height === height ? prev : { width, height }
      );
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(host);
    return () => ro.disconnect();
  }, []);

  // Render single high-DPI waterfall + 88-key piano frame at timestamp `nowSec`
  const drawFrame = useCallback(
    (nowSec: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const { width, height } = canvasSize;
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.save();
      ctx.scale(dpr, dpr);

      const keyHeight = Math.min(134, Math.max(92, Math.round(height * 0.21)));
      const fallHeight = Math.max(120, height - keyHeight);
      const pxPerSec = fallHeight / lookaheadSec;
      const windowEndSec = nowSec + lookaheadSec;

      // 1. Background stage + lane grid
      ctx.fillStyle = isDark ? "#121210" : "#181917";
      ctx.fillRect(0, 0, width, fallHeight);

      const keys = buildPianoKeysLayout(width);
      const keyByMidi = new Map<number, PianoKeyGeometry>();
      for (const k of keys) {
        keyByMidi.set(k.midi, k);
      }

      // Subtle vertical lanes matching piano white keys + black key shading
      for (const k of keys) {
        if (!k.isBlack) {
          const isC = k.midi % 12 === 0;
          ctx.fillStyle = isC ? "rgba(255,255,255,0.032)" : "rgba(255,255,255,0.008)";
          ctx.fillRect(k.x, 0, k.w, fallHeight);
          ctx.strokeStyle = isC ? "rgba(255,255,255,0.11)" : "rgba(255,255,255,0.035)";
          ctx.lineWidth = isC ? 1 : 0.5;
          ctx.beginPath();
          ctx.moveTo(k.x, 0);
          ctx.lineTo(k.x, fallHeight);
          ctx.stroke();
        } else {
          ctx.fillStyle = "rgba(0,0,0,0.22)";
          ctx.fillRect(k.x, 0, k.w, fallHeight);
        }
      }

      // 2. Horizontal measure gridlines scrolling downward
      ctx.font = '600 11px "JetBrains Mono", Consolas, monospace';
      ctx.textBaseline = "bottom";
      for (const m of measureMarkers) {
        if (m.sec < nowSec - 0.1 || m.sec > windowEndSec + 0.1) continue;
        const y = fallHeight - (m.sec - nowSec) * pxPerSec;
        if (y < 0 || y > fallHeight) continue;
        ctx.strokeStyle = "rgba(255,255,255,0.14)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(width, y);
        ctx.stroke();

        ctx.fillStyle = "rgba(236, 233, 226, 0.58)";
        ctx.fillText(`第 ${m.measure} 小节`, 10, Math.max(14, y - 3));
      }

      // 3. Sustain pedal active glow band above keys
      const pedalActive = pedalIntervals.some(
        (p) => nowSec >= p.start_sec && nowSec <= p.end_sec
      );
      if (pedalActive) {
        const grad = ctx.createLinearGradient(0, fallHeight - 28, 0, fallHeight);
        grad.addColorStop(0, "rgba(44, 160, 120, 0)");
        grad.addColorStop(1, "rgba(44, 160, 120, 0.36)");
        ctx.fillStyle = grad;
        ctx.fillRect(0, fallHeight - 28, width, 28);
      }

      // 4. Collect active keys & render falling note blocks
      const activeKeyColors = new Map<number, string>();
      const nowPerf = performance.now();
      pressedAuditionRef.current.forEach((untilMs, midi) => {
        if (untilMs > nowPerf) {
          activeKeyColors.set(midi, "#34A87E");
        } else {
          pressedAuditionRef.current.delete(midi);
        }
      });

      const nextHitBoxes: Array<{
        note: NoteMetadata;
        x: number;
        y: number;
        w: number;
        h: number;
      }> = [];

      for (const block of renderNotes) {
        if (block.endSec < nowSec) continue;
        if (block.onsetSec > windowEndSec) break;

        const keyGeo = keyByMidi.get(block.note.midi);
        if (!keyGeo) continue;

        const rawBottom = fallHeight - (block.onsetSec - nowSec) * pxPerSec;
        const rawTop = fallHeight - (block.endSec - nowSec) * pxPerSec;
        const topY = Math.max(-4, rawTop);
        const bottomY = Math.min(fallHeight, rawBottom);
        const h = Math.max(6, bottomY - topY);
        const padX = keyGeo.isBlack ? 0.5 : 1.0;
        const bx = keyGeo.x + padX;
        const bw = Math.max(4, keyGeo.w - padX * 2);

        const isSounding = nowSec >= block.onsetSec && nowSec <= block.endSec;
        const isSelected = selectedNote?.id === block.note.id;

        let baseColor = "#34A87E";
        let glowColor = "#6EE7B7";
        if (block.note.needs_review) {
          baseColor = "#C87D20";
          glowColor = "#FBBF24";
        } else if (block.note.hand === "left") {
          baseColor = "#3B6E8C";
          glowColor = "#7DD3FC";
        }

        if (isSounding) {
          activeKeyColors.set(block.note.midi, baseColor);
        }

        ctx.save();
        if (isSounding) {
          ctx.shadowColor = glowColor;
          ctx.shadowBlur = 12;
        }
        drawRoundedRect(ctx, bx, topY, bw, h, 4);
        ctx.fillStyle = isSounding ? glowColor : baseColor;
        ctx.fill();

        // Crisp subtle top cap & border
        ctx.strokeStyle = isSelected
          ? "#F43F5E"
          : isSounding
            ? "#FFFFFF"
            : "rgba(255,255,255,0.28)";
        ctx.lineWidth = isSelected ? 2.5 : 1;
        ctx.stroke();

        if (showNoteLabels && h >= 15 && bw >= 12) {
          ctx.fillStyle = isSounding ? "#111110" : "#F8FAFC";
          ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(block.note.pitch, bx + bw / 2, topY + h - 3);
        }
        ctx.restore();

        nextHitBoxes.push({ note: block.note, x: bx, y: topY, w: bw, h });
      }
      visibleBlocksRef.current = nextHitBoxes;

      // Hitline neon bar above keyboard
      ctx.fillStyle = pedalActive ? "rgba(52, 168, 126, 0.9)" : "rgba(255, 255, 255, 0.25)";
      ctx.fillRect(0, fallHeight - 2, width, 2);

      // 5. Bottom 88-Key Interactive Grand Piano Keyboard (White keys first, Black keys on top)
      for (const k of keys) {
        if (k.isBlack) continue;
        const activeCol = activeKeyColors.get(k.midi);
        const kx = k.x;
        const kw = k.w - 0.8;

        ctx.fillStyle = activeCol || "#F8F6F0";
        ctx.fillRect(kx, fallHeight, kw, keyHeight);
        ctx.strokeStyle = "#3A3832";
        ctx.lineWidth = 0.8;
        ctx.strokeRect(kx, fallHeight, kw, keyHeight);

        if (!activeCol) {
          ctx.fillStyle = "rgba(0,0,0,0.06)";
          ctx.fillRect(kx, fallHeight + keyHeight - 7, kw, 7);
        }

        if (k.midi % 12 === 0 && showNoteLabels) {
          ctx.fillStyle = activeCol ? "#FFFFFF" : "#6F6C64";
          ctx.font = '600 9.5px "JetBrains Mono", Consolas, monospace';
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          ctx.fillText(`C${Math.floor(k.midi / 12) - 1}`, kx + kw / 2, fallHeight + keyHeight - 9);
        }
      }

      const blackHeight = Math.round(keyHeight * 0.62);
      for (const k of keys) {
        if (!k.isBlack) continue;
        const activeCol = activeKeyColors.get(k.midi);
        drawRoundedRect(ctx, k.x, fallHeight, k.w, blackHeight, 3);
        ctx.fillStyle = activeCol || "#1C1B18";
        ctx.fill();
        ctx.strokeStyle = activeCol ? "#FFFFFF" : "#000000";
        ctx.lineWidth = 1;
        ctx.stroke();

        if (!activeCol && k.w > 7) {
          ctx.fillStyle = "rgba(255,255,255,0.12)";
          ctx.fillRect(k.x + 1.5, fallHeight + 2, k.w - 3, blackHeight - 8);
        }
      }

      ctx.restore();
    },
    [
      canvasSize,
      lookaheadSec,
      isDark,
      measureMarkers,
      pedalIntervals,
      renderNotes,
      selectedNote?.id,
      showNoteLabels,
    ]
  );

  // Smooth 60fps animation loop while playing or when audition keys are glowing
  useEffect(() => {
    let rafId = 0;
    const renderTick = () => {
      const nowSec = isPlaying ? getLivePlaybackSec() : currentSec;
      drawFrame(nowSec);
      if (isPlaying || pressedAuditionRef.current.size > 0) {
        rafId = requestAnimationFrame(renderTick);
      }
    };
    renderTick();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isPlaying, currentSec, getLivePlaybackSec, drawFrame, auditionVersion]);

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const { width, height } = canvasSize;
    const keyHeight = Math.min(134, Math.max(92, Math.round(height * 0.21)));
    const fallHeight = Math.max(120, height - keyHeight);

    // 1. Check bottom piano keys click -> interactive audition
    if (cy >= fallHeight) {
      const keys = buildPianoKeysLayout(width);
      const blackHeight = Math.round(keyHeight * 0.62);
      let clickedKey = keys.find(
        (k) =>
          k.isBlack &&
          cx >= k.x &&
          cx <= k.x + k.w &&
          cy >= fallHeight &&
          cy <= fallHeight + blackHeight
      );
      if (!clickedKey) {
        clickedKey = keys.find((k) => !k.isBlack && cx >= k.x && cx <= k.x + k.w);
      }
      if (clickedKey) {
        pressedAuditionRef.current.set(clickedKey.midi, performance.now() + 260);
        setAuditionVersion((v) => v + 1);
        onAuditionMidi(clickedKey.midi, 0.55);
      }
      return;
    }

    // 2. Check falling note block click (reverse order = top-most block first)
    const boxes = visibleBlocksRef.current;
    for (let i = boxes.length - 1; i >= 0; i--) {
      const b = boxes[i];
      if (cx >= b.x - 2 && cx <= b.x + b.w + 2 && cy >= b.y - 2 && cy <= b.y + b.h + 2) {
        onSelectNote(b.note);
        onAuditionMidi(b.note.midi, 0.45);
        setPopoverCoords({
          x: Math.min(Math.max(160, cx), Math.max(160, width - 160)),
          y: Math.max(54, Math.min(fallHeight - 48, cy - 16)),
        });
        return;
      }
    }

    onSelectNote(null);
    setPopoverCoords(null);
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const baseSec = isPlaying ? getLivePlaybackSec() : currentSec;
    const nextSec = Math.max(0, Math.min(durationSec, baseSec - e.deltaY * 0.008));
    onSeekSec(nextSec);
  };

  return (
    <main
      data-testid="midi-waterfall-view"
      onClick={() => {
        onSelectNote(null);
        setPopoverCoords(null);
      }}
      className="no-print flex-1 flex flex-col min-h-0 relative overflow-hidden select-none"
      style={{ backgroundColor: isDark ? "#121210" : "#181917" }}
    >
      {/* Top Overlay Strip */}
      <div className="px-4 py-2.5 flex items-center justify-between gap-3 border-b border-white/10 bg-[#1B1B19]/90 text-[#ECE9E2] z-10 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="serif-music text-sm font-semibold truncate">{title}</span>
          <span className="text-[11px] text-[#9E9A90] shrink-0">
            调号：{detectedKey} · 拍号：{detectedTimeSignature} · {tempoUnitSymbol} ={" "}
            <span className="mono-num">{Math.round(averageBpm)}</span>
          </span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {toastMessage && (
            <div className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-[#2C5E4F] text-white">
              {toastMessage}
            </div>
          )}

          {/* Legend */}
          <div className="hidden lg:flex items-center gap-2.5 text-[11px] text-[#9E9A90] mr-1">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm bg-[#34A87E]" />
              右手
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm bg-[#3B6E8C]" />
              左手
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm bg-[#C87D20]" />
              待确认
            </span>
          </div>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setShowNoteLabels((v) => !v);
            }}
            className="h-7 px-2.5 rounded-md border border-white/15 bg-white/5 hover:bg-white/10 text-[11px] inline-flex items-center gap-1 transition"
          >
            {showNoteLabels ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
            音名
          </button>

          <div
            onClick={(e) => e.stopPropagation()}
            className="h-7 p-0.5 rounded-md border border-white/15 bg-black/25 flex items-center gap-0.5 text-[11px]"
          >
            {[
              { sec: 2.5, label: "快速" },
              { sec: 3.5, label: "适中" },
              { sec: 5.0, label: "舒缓" },
            ].map((opt) => (
              <button
                key={opt.sec}
                type="button"
                onClick={() => setLookaheadSec(opt.sec)}
                className="h-5 px-2 rounded transition"
                style={{
                  backgroundColor: lookaheadSec === opt.sec ? "#2C5E4F" : "transparent",
                  color: lookaheadSec === opt.sec ? "#FFFFFF" : "#9E9A90",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Main Waterfall + 88-Key Stage */}
      <div ref={hostRef} className="flex-1 relative min-h-0">
        <canvas
          ref={canvasRef}
          data-testid="midi-waterfall-canvas"
          onClick={(e) => {
            e.stopPropagation();
            handleCanvasClick(e);
          }}
          onWheel={handleWheel}
          className="w-full h-full block cursor-pointer"
        />

        {/* Compact Note Edit Popover */}
        {selectedNote && popoverCoords && (
          <div
            data-note-popover="true"
            onClick={(e) => e.stopPropagation()}
            style={{ left: `${popoverCoords.x}px`, top: `${popoverCoords.y}px` }}
            className="absolute z-30 -translate-x-1/2 -translate-y-full rounded-xl px-2.5 py-1.5 bg-[#1C1B18] border border-white/15 text-[#FAF8F5] shadow-2xl flex items-center gap-2 text-xs whitespace-nowrap"
          >
            <span className="mono-num text-[11px] font-semibold text-emerald-300">
              {selectedNote.pitch || formatMidiLabel(selectedNote.midi)}
            </span>
            <span className="h-3.5 w-px bg-white/20" />
            <button
              type="button"
              onClick={() => {
                const nextHand = selectedNote.hand === "right" ? "left" : "right";
                onApplyPatch(
                  { id: selectedNote.id, hand: nextHand },
                  `已将音符移至${nextHand === "left" ? "左手" : "右手"}声部`
                );
              }}
              className="px-2 py-1 rounded hover:bg-white/15 transition"
            >
              {selectedNote.hand === "right" ? "改分左手" : "改分右手"}
            </button>
            <button
              type="button"
              onClick={() =>
                onApplyPatch(
                  { id: selectedNote.id, midi_offset: 1 },
                  `音高已升半音 (${selectedNote.pitch} -> +1)`
                )
              }
              className="px-2 py-1 rounded hover:bg-white/15 mono-num transition"
            >
              ♯ 升半音
            </button>
            <button
              type="button"
              onClick={() =>
                onApplyPatch(
                  { id: selectedNote.id, midi_offset: -1 },
                  `音高已降半音 (${selectedNote.pitch} -> -1)`
                )
              }
              className="px-2 py-1 rounded hover:bg-white/15 mono-num transition"
            >
              ♭ 降半音
            </button>
            {selectedNote.needs_review && (
              <button
                type="button"
                onClick={() => {
                  onApplyPatch(
                    {
                      id: selectedNote.id,
                      hand: selectedNote.hand,
                      keep_grace: selectedNote.is_grace ? true : undefined,
                      accept_review: true,
                    },
                    `已采用音符 ${selectedNote.pitch}`
                  );
                }}
                className="px-2 py-1 rounded text-emerald-300 hover:bg-emerald-500/20 inline-flex items-center gap-1 transition"
              >
                <Check className="w-3 h-3" />
                采用
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                onApplyPatch(
                  { id: selectedNote.id, deleted: true },
                  `已删除音符 ${selectedNote.pitch}`
                );
                onSelectNote(null);
                setPopoverCoords(null);
              }}
              className="px-2 py-1 rounded text-red-400 hover:bg-red-500/20 inline-flex items-center gap-1 transition"
            >
              <Trash2 className="w-3 h-3" />
              删除
            </button>
          </div>
        )}
      </div>
    </main>
  );
};
