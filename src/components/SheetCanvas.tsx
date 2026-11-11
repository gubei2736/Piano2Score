import React, { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus, Sun, Trash2 } from "lucide-react";
import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import type { NoteMetadata, NotePatch, TimeMapPoint } from "../types/api";
import { secToQl } from "../utils/timeMap";

interface SheetCanvasProps {
  title: string;
  composerSubtitle?: string;
  detectedKey: string;
  detectedTimeSignature: string;
  averageBpm: number;
  musicxmlContent: string;
  notesMetadata: NoteMetadata[];
  timeMap: TimeMapPoint[];
  currentSec: number;
  currentMeasure: number;
  selectedNote: NoteMetadata | null;
  onSelectNote: (note: NoteMetadata | null) => void;
  onApplyPatch: (patch: NotePatch, toastMsg?: string) => void;
  toastMessage: string | null;
  isDark: boolean;
  forceLightPaper: boolean;
  onTogglePaperTheme: () => void;
}

const COMPOUND_METERS = new Set(["6/8", "9/8", "12/8"]);

interface CursorCoords {
  x: number;
  y: number;
  height: number;
}

interface PopoverCoords {
  x: number;
  y: number;
}

export const SheetCanvas: React.FC<SheetCanvasProps> = ({
  title,
  composerSubtitle,
  detectedKey,
  detectedTimeSignature,
  averageBpm,
  musicxmlContent,
  notesMetadata,
  timeMap,
  currentSec,
  currentMeasure,
  selectedNote,
  onSelectNote,
  onApplyPatch,
  toastMessage,
  isDark,
  forceLightPaper,
  onTogglePaperTheme,
}) => {
  const osmdContainerRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);

  const [zoomPct, setZoomPct] = useState<number>(100);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [cursorCoords, setCursorCoords] = useState<CursorCoords | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<PopoverCoords | null>(null);

  // Measure X-bounds cache extracted from OSMD rendered GraphicalMeasures
  const measureGeometryRef = useRef<
    Map<number, { left: number; right: number; top: number; height: number; startQl: number; endQl: number }>
  >(new Map());
  const noteElementMapRef = useRef<Map<string, SVGGElement>>(new Map());

  const barQl = useMemo(() => {
    const parts = detectedTimeSignature.split("/");
    const num = Number(parts[0]) || 4;
    const den = Number(parts[1]) || 4;
    return num * (4.0 / den);
  }, [detectedTimeSignature]);

  // Render MusicXML through OpenSheetMusicDisplay
  useEffect(() => {
    const container = osmdContainerRef.current;
    if (!container || !musicxmlContent) return;

    let cancelled = false;
    setRenderError(null);

    const renderScore = async () => {
      try {
        if (!osmdRef.current) {
          osmdRef.current = new OpenSheetMusicDisplay(container, {
            autoResize: false,
            backend: "svg",
            drawTitle: false,
            drawSubtitle: false,
            drawComposer: false,
            drawPartNames: false,
            drawCredits: false,
            drawingParameters: "default",
          });
        }

        const osmd = osmdRef.current;
        await osmd.load(musicxmlContent);
        if (cancelled) return;

        // Pre-index notes by measure & MIDI pitch (OSMD halfTone = MIDI - 12)
        const reviewQueues = new Map<string, NoteMetadata[]>();
        const sortedNotes = [...notesMetadata]
          .filter((n) => !n.deleted)
          .sort((a, b) => a.onset_sec - b.onset_sec);
        for (const n of sortedNotes) {
          const key = `${n.measure}:${n.midi}`;
          const list = reviewQueues.get(key);
          if (list) {
            list.push(n);
          } else {
            reviewQueues.set(key, [n]);
          }
        }
        const consumedCounts = new Map<string, number>();

        osmd.Zoom = zoomPct / 100;
        osmd.render();
        if (cancelled) return;

        // Walk GraphicalSheet to map measure geometry & attach SVG note interaction
        const sheetEl = sheetRef.current;
        const measureGeo = new Map<
          number,
          { left: number; right: number; top: number; height: number; startQl: number; endQl: number }
        >();
        const noteElMap = new Map<string, SVGGElement>();

        if (sheetEl && osmd.GraphicSheet && osmd.GraphicSheet.MeasureList) {
          const sheetRect = sheetEl.getBoundingClientRect();
          const mList = osmd.GraphicSheet.MeasureList;

          for (let mIdx = 0; mIdx < mList.length; mIdx++) {
            const stavesInMeasure = mList[mIdx];
            if (!stavesInMeasure || stavesInMeasure.length === 0) continue;

            const topStaffMeasure = stavesInMeasure[0];
            const bottomStaffMeasure = stavesInMeasure[stavesInMeasure.length - 1];
            const mNumber = mIdx + 1;

            // Extract bounding boxes from rendered staff entry SVG groups
            let minLeft = Infinity;
            let maxRight = -Infinity;
            let minTop = Infinity;
            let maxBottom = -Infinity;

            for (let sIdx = 0; sIdx < stavesInMeasure.length; sIdx++) {
              const gMeasure = stavesInMeasure[sIdx];
              if (!gMeasure) continue;

              for (const se of gMeasure.staffEntries) {
                for (const gve of se.graphicalVoiceEntries) {
                  for (const gNote of gve.notes) {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const svgEl = (gNote as any).getSVGGElement?.() as SVGGElement | undefined;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const svgId = (gNote as any).getSVGId?.() as string | undefined;
                    const liveEl =
                      (svgId ? (document.getElementById(`vf-${svgId}`) as SVGGElement | null) : null) ||
                      svgEl;
                    if (!liveEl) continue;

                    const r = liveEl.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                      minLeft = Math.min(minLeft, r.left - sheetRect.left);
                      maxRight = Math.max(maxRight, r.right - sheetRect.left);
                      minTop = Math.min(minTop, r.top - sheetRect.top);
                      maxBottom = Math.max(maxBottom, r.bottom - sheetRect.top);
                    }

                    const srcNote = gNote.sourceNote;
                    if (srcNote?.isRest?.()) continue;

                    const halfTone = srcNote?.halfTone;
                    const midi = typeof halfTone === "number" ? Math.round(halfTone) + 12 : null;
                    let matchedMeta: NoteMetadata | undefined;
                    if (midi !== null) {
                      const lookupKey = `${mNumber}:${midi}`;
                      const queue = reviewQueues.get(lookupKey);
                      if (queue && queue.length > 0) {
                        const used = consumedCounts.get(lookupKey) ?? 0;
                        matchedMeta = queue[Math.min(used, queue.length - 1)];
                        consumedCounts.set(lookupKey, used + 1);
                      }
                    }

                    // Color bass staff notes & review notes cleanly
                    const isBass = sIdx === 1;
                    const colorHex = matchedMeta?.needs_review
                      ? "#C87D20"
                      : isBass
                      ? "#3B6E8C"
                      : null;
                    if (colorHex) {
                      liveEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
                        node.setAttribute("fill", colorHex);
                        node.setAttribute("stroke", colorHex);
                      });
                    }

                    if (matchedMeta) {
                      noteElMap.set(matchedMeta.id, liveEl);
                      liveEl.dataset.noteId = matchedMeta.id;
                      liveEl.style.cursor = "pointer";
                      liveEl.onclick = (ev) => {
                        ev.stopPropagation();
                        onSelectNote(matchedMeta);
                      };
                    }
                  }
                }
              }
            }

            // Fallback measure geometry from OSMD internal bounding box if measure has only rests
            if (!Number.isFinite(minLeft) && topStaffMeasure && bottomStaffMeasure) {
              const unitPx = 10.0 * (zoomPct / 100);
              const absX = topStaffMeasure.PositionAndShape.AbsolutePosition.x * unitPx;
              const absW = topStaffMeasure.PositionAndShape.Size.width * unitPx;
              const absY = topStaffMeasure.PositionAndShape.AbsolutePosition.y * unitPx;
              const bottomY =
                (bottomStaffMeasure.PositionAndShape.AbsolutePosition.y +
                  bottomStaffMeasure.PositionAndShape.Size.height) *
                unitPx;
              const containerOffsetLeft = container.offsetLeft;
              const containerOffsetTop = container.offsetTop;
              minLeft = containerOffsetLeft + absX;
              maxRight = minLeft + Math.max(absW, 60);
              minTop = containerOffsetTop + absY;
              maxBottom = containerOffsetTop + Math.max(bottomY, absY + 120);
            }

            if (Number.isFinite(minLeft)) {
              measureGeo.set(mNumber, {
                left: Math.max(12, minLeft - 14),
                right: maxRight + 16,
                top: Math.max(8, minTop - 16),
                height: Math.max(110, maxBottom - minTop + 32),
                startQl: (mNumber - 1) * barQl,
                endQl: mNumber * barQl,
              });
            }
          }
        }
        measureGeometryRef.current = measureGeo;
        noteElementMapRef.current = noteElMap;
      } catch (err) {
        if (!cancelled) {
          setRenderError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    renderScore();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [musicxmlContent, zoomPct, notesMetadata, barQl]);

  // Update playhead cursor smoothly using piecewise linear sec -> ql interpolation
  useEffect(() => {
    const ql = Math.max(0, secToQl(currentSec, timeMap));
    const mNum = Math.max(1, Math.floor(ql / barQl) + 1);
    const geo = measureGeometryRef.current.get(mNum);
    if (!geo) {
      setCursorCoords(null);
      return;
    }
    const frac = Math.min(1, Math.max(0, (ql - geo.startQl) / Math.max(barQl, 0.25)));
    const x = geo.left + frac * (geo.right - geo.left);
    setCursorCoords({ x, y: geo.top, height: geo.height });
  }, [currentSec, timeMap, barQl, musicxmlContent, zoomPct]);

  // Scroll measure into view when user jumps measures
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    const geo = measureGeometryRef.current.get(currentMeasure);
    if (!wrap || !geo) return;
    const viewTop = wrap.scrollTop;
    const viewBottom = viewTop + wrap.clientHeight;
    if (geo.top < viewTop + 40 || geo.top + geo.height > viewBottom - 40) {
      wrap.scrollTo({ top: Math.max(0, geo.top - 90), behavior: "smooth" });
    }
  }, [currentMeasure]);

  // Position floating note action bar above selected note
  useEffect(() => {
    if (!selectedNote || !sheetRef.current) {
      setPopoverCoords(null);
      return;
    }
    const sheetRect = sheetRef.current.getBoundingClientRect();
    const svgEl = noteElementMapRef.current.get(selectedNote.id);
    if (svgEl) {
      const r = svgEl.getBoundingClientRect();
      setPopoverCoords({
        x: Math.min(Math.max(150, r.left - sheetRect.left + r.width / 2), sheetRect.width - 150),
        y: Math.max(16, r.top - sheetRect.top - 52),
      });
      return;
    }
    const geo = measureGeometryRef.current.get(selectedNote.measure);
    if (geo) {
      setPopoverCoords({
        x: Math.min(Math.max(150, (geo.left + geo.right) / 2), sheetRect.width - 150),
        y: Math.max(16, geo.top - 48),
      });
    } else {
      setPopoverCoords({ x: 320, y: 120 });
    }
  }, [selectedNote, musicxmlContent, zoomPct]);

  const tempoUnitSymbol = COMPOUND_METERS.has(detectedTimeSignature) ? "♩." : "♩";

  return (
    <main
      ref={scrollWrapRef}
      onClick={() => onSelectNote(null)}
      className="workbench-canvas flex-1 overflow-auto relative p-6 md:p-8"
    >
      {/* Top-Right Canvas Controls (Toast + Paper Mode + Zoom) */}
      <div
        className="no-print sticky top-0 z-20 flex items-center justify-end gap-2.5 mb-4 pointer-events-none"
      >
        {toastMessage && (
          <div
            className="pointer-events-auto px-3 py-1.5 rounded-full text-xs font-medium border shadow-sm"
            style={{
              backgroundColor: "var(--bg-paper)",
              borderColor: "var(--border-subtle)",
              color: "var(--ink-primary)",
            }}
          >
            {toastMessage}
          </div>
        )}

        {isDark && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onTogglePaperTheme();
            }}
            className="pointer-events-auto h-8 px-2.5 rounded-lg text-xs border inline-flex items-center gap-1.5 shadow-sm"
            style={{
              backgroundColor: "var(--bg-panel)",
              borderColor: "var(--border-subtle)",
              color: "var(--ink-primary)",
            }}
          >
            <Sun className="w-3.5 h-3.5" />
            {forceLightPaper ? "琴谱：暖白纸张" : "琴谱：护眼暗色"}
          </button>
        )}

        <div
          onClick={(e) => e.stopPropagation()}
          className="pointer-events-auto h-8 px-1.5 rounded-lg border flex items-center gap-1 shadow-sm"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
          }}
        >
          <button
            type="button"
            onClick={() => setZoomPct((z) => Math.max(60, z - 10))}
            className="p-1 rounded hover:opacity-75"
            title="缩小乐谱"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <span className="text-xs mono-num px-1.5 min-w-[42px] text-center">{zoomPct}%</span>
          <button
            type="button"
            onClick={() => setZoomPct((z) => Math.min(160, z + 10))}
            className="p-1 rounded hover:opacity-75"
            title="放大乐谱"
          >
            <Plus className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Score Paper Container */}
      <div
        ref={sheetRef}
        onClick={(e) => e.stopPropagation()}
        className={`score-sheet relative max-w-[960px] mx-auto rounded-xl px-8 py-7 min-h-[540px] ${
          isDark && forceLightPaper ? "force-light-paper" : ""
        }`}
      >
        {/* Floating Note Action Bar */}
        {selectedNote && popoverCoords && (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              left: `${popoverCoords.x}px`,
              top: `${popoverCoords.y}px`,
            }}
            className="no-print absolute z-30 -translate-x-1/2 rounded-xl px-2.5 py-1.5 bg-[#1C1B18] text-[#FAF8F5] shadow-xl flex items-center gap-2 text-xs whitespace-nowrap"
          >
            <span className="font-semibold px-1.5 text-[#E59838] mono-num">
              {selectedNote.pitch} ({selectedNote.hand === "left" ? "左手" : "右手"})
            </span>
            <span className="w-px h-4 bg-white/20" />
            <button
              type="button"
              onClick={() => {
                const nextHand = selectedNote.hand === "left" ? "right" : "left";
                onApplyPatch(
                  { id: selectedNote.id, hand: nextHand },
                  `已将 ${selectedNote.pitch} 移入${nextHand === "left" ? "左手" : "右手"}`
                );
              }}
              className="px-2 py-1 rounded hover:bg-white/10 transition"
            >
              换左/右手
            </button>
            <button
              type="button"
              onClick={() =>
                onApplyPatch(
                  { id: selectedNote.id, midi_offset: 1 },
                  "已升高半音 (+1) (谱面已实时更新)"
                )
              }
              className="px-2 py-1 rounded hover:bg-white/10 transition"
            >
              ♯ 升半音
            </button>
            <button
              type="button"
              onClick={() =>
                onApplyPatch(
                  { id: selectedNote.id, midi_offset: -1 },
                  "已降低半音 (-1) (谱面已实时更新)"
                )
              }
              className="px-2 py-1 rounded hover:bg-white/10 transition"
            >
              ♭ 降半音
            </button>
            <button
              type="button"
              onClick={() => {
                onApplyPatch({ id: selectedNote.id, deleted: true }, `已删除音符 ${selectedNote.pitch}`);
                onSelectNote(null);
              }}
              className="px-2 py-1 rounded text-red-400 hover:bg-red-500/20 inline-flex items-center gap-1 transition"
            >
              <Trash2 className="w-3 h-3" />
              删除
            </button>
          </div>
        )}

        {/* Score Sheet Typography Header */}
        <div className="flex items-end justify-between border-b pb-4 mb-5" style={{ borderColor: "rgba(128,125,118,0.2)" }}>
          <div>
            <h1 className="serif-music text-2xl font-bold tracking-tight">{title}</h1>
            <p className="text-xs mt-1.5" style={{ color: "var(--ink-muted)" }}>
              调号：{detectedKey} · 拍号：{detectedTimeSignature} · 速度：{tempoUnitSymbol} ={" "}
              <span className="mono-num">{Math.round(averageBpm)}</span>
            </p>
          </div>
          <div className="text-right">
            <div className="serif-music text-sm font-medium">
              {composerSubtitle || "Piano2Score AI Transcription"}
            </div>
            <div className="text-[11px] mt-1" style={{ color: "var(--ink-muted)" }}>
              右手主色 · 左手蓝色 · 琥珀色为待确认音
            </div>
          </div>
        </div>

        {/* Live Playhead Cursor Line */}
        {cursorCoords && (
          <div
            className="no-print osmd-cursor-overlay absolute w-0.5 pointer-events-none z-10 transition-all duration-75"
            style={{
              left: `${cursorCoords.x}px`,
              top: `${cursorCoords.y}px`,
              height: `${cursorCoords.height}px`,
              backgroundColor: "var(--accent-primary)",
            }}
          />
        )}

        {renderError ? (
          <div className="p-6 rounded-lg border border-red-300 bg-red-50 text-red-700 text-xs">
            五线谱渲染异常：{renderError}
          </div>
        ) : (
          <div ref={osmdContainerRef} className="w-full min-h-[380px]" />
        )}
      </div>
    </main>
  );
};
