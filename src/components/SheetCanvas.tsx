import React, { useEffect, useMemo, useRef, useState } from "react";
import { Minus, Plus, Sun, Trash2 } from "lucide-react";
import { OpenSheetMusicDisplay } from "opensheetmusicdisplay";
import type { NoteMetadata, NotePatch, TimeMapPoint } from "../types/api";
import { secToMeasureBeat } from "../utils/timeMap";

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
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const loadedXmlRef = useRef<string>("");

  const [zoomPct, setZoomPct] = useState<number>(100);
  const [committedZoomPct, setCommittedZoomPct] = useState<number>(100);
  const [baseStageHeight, setBaseStageHeight] = useState<number>(0);
  const [geometryVersion, setGeometryVersion] = useState<number>(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [cursorCoords, setCursorCoords] = useState<CursorCoords | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<PopoverCoords | null>(null);

  // Measure X-anchors & bounds extracted from OSMD rendered GraphicalMeasures / VexFlow Staves
  const measureGeometryRef = useRef<
    Map<
      number,
      {
        left: number;
        right: number;
        top: number;
        height: number;
        anchors: Array<{ relQl: number; x: number }>;
      }
    >
  >(new Map());
  const noteElementMapRef = useRef<Map<string, SVGGElement>>(new Map());
  const onSelectNoteRef = useRef(onSelectNote);
  onSelectNoteRef.current = onSelectNote;

  const barQl = useMemo(() => {
    const parts = detectedTimeSignature.split("/");
    const num = Number(parts[0]) || 4;
    const den = Number(parts[1]) || 4;
    return num * (4.0 / den);
  }, [detectedTimeSignature]);

  // Debounce OSMD SVG re-engraving while allowing instant 60fps CSS zoom preview
  useEffect(() => {
    if (zoomPct === committedZoomPct) return;
    const timer = window.setTimeout(() => {
      setCommittedZoomPct(zoomPct);
    }, 160);
    return () => window.clearTimeout(timer);
  }, [zoomPct, committedZoomPct]);

  // Alt + MouseWheel smooth zoom inside score viewport
  useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (!e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      const dir = e.deltaY < 0 ? 1 : e.deltaY > 0 ? -1 : 0;
      if (dir !== 0) {
        setZoomPct((z) => Math.min(200, Math.max(50, z + dir * 10)));
      }
    };
    el.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", handleWheel);
    };
  }, []);

  // Render MusicXML through OpenSheetMusicDisplay (skips XML reload when only zoom changes)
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
          loadedXmlRef.current = "";
        }

        const osmd = osmdRef.current;
        if (loadedXmlRef.current !== musicxmlContent) {
          await osmd.load(musicxmlContent);
          if (cancelled) return;
          loadedXmlRef.current = musicxmlContent;
        }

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

        osmd.Zoom = committedZoomPct / 100;
        osmd.render();
        if (cancelled) return;

        // Walk GraphicalSheet to map measure geometry & attach SVG note interaction
        const stageEl = stageRef.current;
        const measureGeo = new Map<
          number,
          {
            left: number;
            right: number;
            top: number;
            height: number;
            anchors: Array<{ relQl: number; x: number }>;
          }
        >();
        const noteElMap = new Map<string, SVGGElement>();

        if (stageEl && osmd.GraphicSheet && osmd.GraphicSheet.MeasureList) {
          const stageRect = stageEl.getBoundingClientRect();
          const cssScale = stageEl.offsetWidth > 0 ? stageRect.width / stageEl.offsetWidth : 1;
          const svgEl = container.querySelector("svg");
          let svgOffsetX = container.offsetLeft;
          let svgOffsetY = container.offsetTop;
          let svgScaleX = committedZoomPct / 100;
          let svgScaleY = committedZoomPct / 100;
          if (svgEl) {
            const svgRect = svgEl.getBoundingClientRect();
            svgOffsetX = (svgRect.left - stageRect.left) / cssScale;
            svgOffsetY = (svgRect.top - stageRect.top) / cssScale;
            const vb = svgEl.viewBox?.baseVal;
            if (vb && vb.width > 0 && vb.height > 0) {
              svgScaleX = svgRect.width / cssScale / vb.width;
              svgScaleY = svgRect.height / cssScale / vb.height;
            }
          }

          const mList = osmd.GraphicSheet.MeasureList;

          for (let mIdx = 0; mIdx < mList.length; mIdx++) {
            const stavesInMeasure = mList[mIdx];
            if (!stavesInMeasure || stavesInMeasure.length === 0) continue;

            const topStaffMeasure = stavesInMeasure[0];
            const bottomStaffMeasure = stavesInMeasure[stavesInMeasure.length - 1];
            const mNumber =
              topStaffMeasure?.MeasureNumber > 0 ? topStaffMeasure.MeasureNumber : mIdx + 1;

            const anchorBuckets = new Map<number, number[]>();
            let minTop = Infinity;
            let maxBottom = -Infinity;

            for (let sIdx = 0; sIdx < stavesInMeasure.length; sIdx++) {
              const gMeasure = stavesInMeasure[sIdx];
              if (!gMeasure) continue;

              for (const se of gMeasure.staffEntries) {
                const rawRelQl =
                  se.relInMeasureTimestamp?.RealValue != null
                    ? se.relInMeasureTimestamp.RealValue * 4.0
                    : 0;
                const relKey = Math.round(rawRelQl * 1000) / 1000;

                for (const gve of se.graphicalVoiceEntries) {
                  for (const gNote of gve.notes) {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const svgNoteEl = (gNote as any).getSVGGElement?.() as SVGGElement | undefined;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const svgId = (gNote as any).getSVGId?.() as string | undefined;
                    const liveEl =
                      (svgId ? (document.getElementById(`vf-${svgId}`) as SVGGElement | null) : null) ||
                      svgNoteEl;
                    if (!liveEl) continue;

                    const headEl = (liveEl.querySelector(".vf-notehead") as Element | null) || liveEl;
                    const r = headEl.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                      const xCenter = (r.left + r.width * 0.5 - stageRect.left) / cssScale;
                      const bucket = anchorBuckets.get(relKey);
                      if (bucket) {
                        bucket.push(xCenter);
                      } else {
                        anchorBuckets.set(relKey, [xCenter]);
                      }
                      minTop = Math.min(minTop, (r.top - stageRect.top) / cssScale);
                      maxBottom = Math.max(maxBottom, (r.bottom - stageRect.top) / cssScale);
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
                        onSelectNoteRef.current(matchedMeta!);
                      };
                    }
                  }
                }
              }
            }

            // Compute exact VexFlow stave barline & staff-top/bottom bounds
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const topVfStave = (topStaffMeasure as any)?.getVFStave?.();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const bottomVfStave = (bottomStaffMeasure as any)?.getVFStave?.();

            const unitPx = 10.0 * (committedZoomPct / 100);
            let staveNoteStartX: number;
            let staveEndBarX: number;
            let staveTopY: number;
            let staveBottomY: number;

            if (topVfStave && typeof topVfStave.getX === "function") {
              const rawStart =
                typeof topVfStave.getNoteStartX === "function"
                  ? topVfStave.getNoteStartX()
                  : topVfStave.getX() + 12;
              staveNoteStartX = svgOffsetX + rawStart * svgScaleX;
              staveEndBarX = svgOffsetX + (topVfStave.getX() + topVfStave.getWidth()) * svgScaleX;
              staveTopY =
                typeof topVfStave.getYForLine === "function"
                  ? svgOffsetY + topVfStave.getYForLine(0) * svgScaleY
                  : svgOffsetY + topVfStave.getY() * svgScaleY;
              const botStave =
                bottomVfStave && typeof bottomVfStave.getYForLine === "function"
                  ? bottomVfStave
                  : topVfStave;
              staveBottomY =
                typeof botStave.getYForLine === "function"
                  ? svgOffsetY + botStave.getYForLine(4) * svgScaleY
                  : staveTopY + 110;
            } else {
              const absX = topStaffMeasure.PositionAndShape.AbsolutePosition.x * unitPx;
              const beginW = (topStaffMeasure.beginInstructionsWidth || 0) * unitPx;
              const absW = topStaffMeasure.PositionAndShape.Size.width * unitPx;
              staveNoteStartX = container.offsetLeft + absX + beginW;
              staveEndBarX = container.offsetLeft + absX + Math.max(absW, 60);
              staveTopY = container.offsetTop + topStaffMeasure.PositionAndShape.AbsolutePosition.y * unitPx;
              staveBottomY =
                container.offsetTop +
                (bottomStaffMeasure.PositionAndShape.AbsolutePosition.y +
                  bottomStaffMeasure.PositionAndShape.Size.height) *
                  unitPx;
            }

            const anchors: Array<{ relQl: number; x: number }> = [];
            const sortedRelKeys = Array.from(anchorBuckets.keys()).sort((a, b) => a - b);
            for (const rq of sortedRelKeys) {
              const xs = anchorBuckets.get(rq)!;
              const avgX = xs.reduce((acc, v) => acc + v, 0) / xs.length;
              anchors.push({ relQl: rq, x: avgX });
            }

            if (anchors.length === 0 || anchors[0].relQl > 0.02) {
              anchors.unshift({
                relQl: 0,
                x: Math.min(staveNoteStartX, anchors[0]?.x ?? staveNoteStartX),
              });
            }

            // Guarantee strictly non-decreasing visual X across anchors
            for (let i = 1; i < anchors.length; i++) {
              if (anchors[i].x < anchors[i - 1].x) {
                anchors[i].x = anchors[i - 1].x;
              }
            }

            const lastAnchor = anchors[anchors.length - 1];
            const barEndX = Math.max(staveEndBarX, lastAnchor.x + 12);
            if (lastAnchor.relQl < barQl - 0.01) {
              anchors.push({ relQl: barQl, x: barEndX });
            } else if (barEndX > lastAnchor.x) {
              lastAnchor.x = barEndX;
            }

            const finalTop = Math.max(4, Math.min(staveTopY, minTop) - 12);
            const finalBottom = Math.max(staveBottomY, maxBottom) + 12;

            measureGeo.set(mNumber, {
              left: anchors[0].x,
              right: anchors[anchors.length - 1].x,
              top: finalTop,
              height: Math.max(100, finalBottom - finalTop),
              anchors,
            });
          }
          setBaseStageHeight(container.offsetHeight);
        }
        measureGeometryRef.current = measureGeo;
        noteElementMapRef.current = noteElMap;
        setGeometryVersion((v) => v + 1);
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
  }, [musicxmlContent, committedZoomPct, notesMetadata, barQl]);

  // Update playhead cursor cleanly using identical measure source as sidebar + per-beat OSMD anchors
  useEffect(() => {
    const geoMap = measureGeometryRef.current;
    if (geoMap.size === 0) {
      setCursorCoords(null);
      return;
    }
    const pos = secToMeasureBeat(currentSec, timeMap);
    const maxGeoMeasure = Math.max(...Array.from(geoMap.keys()));
    const mNum = Math.min(maxGeoMeasure, Math.max(1, pos.measure));
    const geo = geoMap.get(mNum);
    if (!geo || geo.anchors.length === 0) {
      setCursorCoords(null);
      return;
    }

    const startQl = (mNum - 1) * barQl;
    const relQl = Math.max(0, Math.min(barQl, pos.ql - startQl));
    const anchors = geo.anchors;

    let x = anchors[0].x;
    if (relQl <= anchors[0].relQl) {
      x = anchors[0].x;
    } else if (relQl >= anchors[anchors.length - 1].relQl) {
      x = anchors[anchors.length - 1].x;
    } else {
      for (let i = 0; i < anchors.length - 1; i++) {
        const a = anchors[i];
        const b = anchors[i + 1];
        if (relQl >= a.relQl && relQl <= b.relQl) {
          const spanQl = b.relQl - a.relQl;
          const t = spanQl > 1e-6 ? (relQl - a.relQl) / spanQl : 0;
          x = a.x + t * (b.x - a.x);
          break;
        }
      }
    }

    setCursorCoords({ x, y: geo.top, height: geo.height });
  }, [currentSec, timeMap, barQl, geometryVersion]);

  // Scroll measure into view when currentMeasure advances across systems or user jumps
  useEffect(() => {
    const wrap = scrollWrapRef.current;
    const stageEl = stageRef.current;
    const geo = measureGeometryRef.current.get(currentMeasure);
    if (!wrap || !stageEl || !geo) return;

    const previewScale = zoomPct / committedZoomPct;
    const stageTopInSheet = stageEl.offsetTop;
    const sheetTopInWrap = sheetRef.current?.offsetTop ?? 0;
    const cursorTopInWrap = sheetTopInWrap + stageTopInSheet + geo.top * previewScale;
    const cursorBottomInWrap = cursorTopInWrap + geo.height * previewScale;

    const viewTop = wrap.scrollTop;
    const viewBottom = viewTop + wrap.clientHeight;
    if (cursorTopInWrap < viewTop + 48 || cursorBottomInWrap > viewBottom - 48) {
      wrap.scrollTo({ top: Math.max(0, cursorTopInWrap - 96), behavior: "smooth" });
    }
  }, [currentMeasure, geometryVersion, zoomPct, committedZoomPct]);

  // Position floating note action bar above selected note inside stageRef coordinate space
  useEffect(() => {
    const stageEl = stageRef.current;
    if (!selectedNote || !stageEl) {
      setPopoverCoords(null);
      return;
    }
    const stageRect = stageEl.getBoundingClientRect();
    const cssScale = stageEl.offsetWidth > 0 ? stageRect.width / stageEl.offsetWidth : 1;
    const stageW = stageEl.offsetWidth || 860;

    const svgEl = noteElementMapRef.current.get(selectedNote.id);
    if (svgEl) {
      const r = svgEl.getBoundingClientRect();
      const rawX = (r.left - stageRect.left + r.width / 2) / cssScale;
      const rawY = (r.top - stageRect.top) / cssScale - 52;
      setPopoverCoords({
        x: Math.min(Math.max(150, rawX), stageW - 150),
        y: Math.max(8, rawY),
      });
      return;
    }
    const geo = measureGeometryRef.current.get(selectedNote.measure);
    if (geo) {
      setPopoverCoords({
        x: Math.min(Math.max(150, (geo.left + geo.right) / 2), stageW - 150),
        y: Math.max(8, geo.top - 48),
      });
    } else {
      setPopoverCoords({ x: 320, y: 80 });
    }
  }, [selectedNote, geometryVersion]);

  const previewScale = zoomPct / committedZoomPct;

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
            onClick={() => setZoomPct((z) => Math.max(50, z - 10))}
            className="p-1 rounded hover:opacity-75"
            title="缩小乐谱 (支持 Alt + 鼠标滚轮)"
          >
            <Minus className="w-3.5 h-3.5" />
          </button>
          <button
            type="button"
            onClick={() => setZoomPct(100)}
            title="重置缩放到 100% (支持 Alt + 鼠标滚轮)"
            className="text-xs mono-num px-1.5 min-w-[44px] text-center hover:opacity-80"
          >
            {zoomPct}%
          </button>
          <button
            type="button"
            onClick={() => setZoomPct((z) => Math.min(200, z + 10))}
            className="p-1 rounded hover:opacity-75"
            title="放大乐谱 (支持 Alt + 鼠标滚轮)"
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

        {/* Zoomable Score Stage Wrapper */}
        <div
          style={{
            minHeight:
              baseStageHeight > 0 && previewScale !== 1
                ? `${Math.round(baseStageHeight * previewScale)}px`
                : undefined,
          }}
        >
          <div
            ref={stageRef}
            className="relative"
            style={{
              transform: previewScale === 1 ? undefined : `scale(${previewScale})`,
              transformOrigin: "top center",
            }}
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
                    onApplyPatch(
                      { id: selectedNote.id, deleted: true },
                      `已删除音符 ${selectedNote.pitch}`
                    );
                    onSelectNote(null);
                  }}
                  className="px-2 py-1 rounded text-red-400 hover:bg-red-500/20 inline-flex items-center gap-1 transition"
                >
                  <Trash2 className="w-3 h-3" />
                  删除
                </button>
              </div>
            )}

            {/* Live Playhead Cursor Line */}
            {cursorCoords && (
              <div
                className="no-print osmd-cursor-overlay absolute w-0.5 pointer-events-none z-10"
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
        </div>
      </div>
    </main>
  );
};
