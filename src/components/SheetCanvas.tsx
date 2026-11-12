import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  onRegisterPrintPrepare?: (fn: (() => Promise<() => void>) | null) => void;
}

const COMPOUND_METERS = new Set(["6/8", "9/8", "12/8"]);

function buildMeasurePitchQueues(notesMetadata: NoteMetadata[]): Map<string, NoteMetadata[]> {
  const queues = new Map<string, NoteMetadata[]>();
  const sorted = [...notesMetadata]
    .filter((n) => !n.deleted)
    .sort((a, b) => a.onset_sec - b.onset_sec);
  for (const n of sorted) {
    const key = `${n.measure}:${n.midi}`;
    const list = queues.get(key);
    if (list) list.push(n);
    else queues.set(key, [n]);
  }
  return queues;
}

function resolveGraphicalNoteElements(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gNote: any,
  scopeRoot: ParentNode
): { liveEl: SVGGElement; headEl: SVGGElement } | null {
  const svgNoteEl = gNote.getSVGGElement?.() as SVGGElement | undefined;
  const svgId = gNote.getSVGId?.() as string | undefined;
  const liveEl =
    (svgId ? (scopeRoot.querySelector(`#vf-${svgId}`) as SVGGElement | null) : null) || svgNoteEl;
  if (!liveEl) return null;

  const noteGroup = Array.from(liveEl.children).find((c) => c.classList.contains("vf-note"));
  const noteHeads = (
    noteGroup
      ? Array.from(noteGroup.children).filter((c) => c.classList.contains("vf-notehead"))
      : Array.from(liveEl.querySelectorAll(".vf-notehead"))
  ) as SVGGElement[];
  const vfIdxRaw = gNote.vfnoteIndex ?? gNote.vfnote?.[1];
  const vfIdx = typeof vfIdxRaw === "number" ? vfIdxRaw : null;
  const headEl =
    (vfIdx !== null && vfIdx >= 0 && vfIdx < noteHeads.length ? noteHeads[vfIdx] : null) ||
    (noteHeads.length === 1 ? noteHeads[0] : null) ||
    liveEl;
  return { liveEl, headEl };
}

function matchAndColorGraphicalNote(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  gNote: any,
  liveEl: SVGGElement,
  headEl: SVGGElement,
  mNumber: number,
  isBass: boolean,
  reviewQueues: Map<string, NoteMetadata[]>,
  consumedCounts: Map<string, number>
): { matchedMeta: NoteMetadata | undefined; colorHex: string | null } {
  const srcNote = gNote.sourceNote;
  if (srcNote?.isRest?.()) return { matchedMeta: undefined, colorHex: null };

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

  if (isBass && !liveEl.dataset.bassStyled) {
    liveEl.dataset.bassStyled = "1";
    liveEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
      node.setAttribute("fill", "#3B6E8C");
      node.setAttribute("stroke", "#3B6E8C");
    });
  }
  const colorHex = matchedMeta?.needs_review ? "#C87D20" : isBass ? "#3B6E8C" : null;
  if (colorHex && (headEl !== liveEl || matchedMeta?.needs_review)) {
    headEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
      node.setAttribute("fill", colorHex);
      node.setAttribute("stroke", colorHex);
    });
  }
  return { matchedMeta, colorHex };
}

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
  onRegisterPrintPrepare,
}) => {
  const osmdContainerRef = useRef<HTMLDivElement | null>(null);
  const printRootRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const osmdRef = useRef<OpenSheetMusicDisplay | null>(null);
  const loadedXmlRef = useRef<string>("");
  const svgElRef = useRef<SVGSVGElement | null>(null);

  const [zoomPct, setZoomPct] = useState<number>(100);
  const [baseSvgSize, setBaseSvgSize] = useState<{ width: number; height: number } | null>(null);
  const [geometryVersion, setGeometryVersion] = useState<number>(0);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [cursorCoords, setCursorCoords] = useState<CursorCoords | null>(null);
  const [popoverCoords, setPopoverCoords] = useState<PopoverCoords | null>(null);
  const [selectedNoteHighlightBox, setSelectedNoteHighlightBox] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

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

  useEffect(() => {
    if (!selectedNote) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onSelectNoteRef.current(null);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [selectedNote]);

  const barQl = useMemo(() => {
    const parts = detectedTimeSignature.split("/");
    const num = Number(parts[0]) || 4;
    const den = Number(parts[1]) || 4;
    return num * (4.0 / den);
  }, [detectedTimeSignature]);

  // Apply crisp vector SVG zoom synchronously in < 0.5 ms without re-engraving OSMD
  useLayoutEffect(() => {
    const svgEl = svgElRef.current;
    if (!svgEl || !baseSvgSize) return;
    const scale = zoomPct / 100;
    const scaledW = Math.round(baseSvgSize.width * scale);
    const scaledH = Math.round(baseSvgSize.height * scale);
    svgEl.style.width = `${scaledW}px`;
    svgEl.style.height = `${scaledH}px`;
    svgEl.style.maxWidth = "none";
    svgEl.style.display = "block";
    const pageDiv = svgEl.parentElement;
    if (pageDiv) {
      pageDiv.style.width = `${scaledW}px`;
      pageDiv.style.height = `${scaledH}px`;
      pageDiv.style.margin = "0";
    }
  }, [zoomPct, baseSvgSize, geometryVersion]);

  // Alt + MouseWheel instant vector zoom inside score viewport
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

  // Render MusicXML once at 100% scale; zooming purely scales the resulting SVG viewBox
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
        const reviewQueues = buildMeasurePitchQueues(notesMetadata);
        const consumedCounts = new Map<string, number>();

        // Lock 100% engraving width so patches never reflow differently when zoomed
        container.style.width = "896px";
        const prevSvg = container.querySelector("svg") as SVGSVGElement | null;
        if (prevSvg) {
          prevSvg.style.width = "";
          prevSvg.style.height = "";
        }
        const prevPage = container.querySelector("div[id^='osmdCanvasPage']") as HTMLElement | null;
        if (prevPage) {
          prevPage.style.width = "";
          prevPage.style.height = "";
        }

        osmd.Zoom = 1.0;
        osmd.render();
        container.style.width = "";
        if (cancelled) return;

        // Walk GraphicalSheet at 100% scale to map measure geometry & attach SVG note interaction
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
        const noteMetaById = new Map<string, NoteMetadata>();
        const svgEl = container.querySelector("svg") as SVGSVGElement | null;

        const pickBestNoteAtPointer = (
          ev: MouseEvent,
          scopeRoot: ParentNode,
          fallback: NoteMetadata
        ): NoteMetadata => {
          const candidates = Array.from(scopeRoot.querySelectorAll("[data-note-id]"));
          let bestMeta: NoteMetadata | null = null;
          let bestScore = Infinity;
          for (const candidate of candidates) {
            const noteId = (candidate as HTMLElement).dataset.noteId;
            if (!noteId) continue;
            const meta = noteMetaById.get(noteId);
            if (!meta) continue;
            const rect = candidate.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const dxOutside = Math.max(0, rect.left - ev.clientX, ev.clientX - rect.right);
            const dyOutside = Math.max(0, rect.top - ev.clientY, ev.clientY - rect.bottom);
            if (dxOutside > 10 || dyOutside > 14) continue;
            const cx = rect.left + rect.width * 0.5;
            const cy = rect.top + rect.height * 0.5;
            const score =
              Math.abs(ev.clientY - cy) +
              Math.abs(ev.clientX - cx) * 0.35 +
              dyOutside * 2 +
              dxOutside * 2;
            if (score < bestScore) {
              bestScore = score;
              bestMeta = meta;
            }
          }
          return bestMeta || fallback;
        };

        if (svgEl && osmd.GraphicSheet && osmd.GraphicSheet.MeasureList) {
          svgEl.style.width = "";
          svgEl.style.height = "";
          svgEl.style.maxWidth = "none";
          svgEl.style.display = "block";

          const vb = svgEl.viewBox?.baseVal;
          const attrW = Number.parseFloat(svgEl.getAttribute("width") || "0");
          const attrH = Number.parseFloat(svgEl.getAttribute("height") || "0");
          const fallbackRect = svgEl.getBoundingClientRect();
          const baseW = (vb && vb.width > 0 ? vb.width : attrW) || fallbackRect.width || 896;
          const baseH = (vb && vb.height > 0 ? vb.height : attrH) || fallbackRect.height || 420;
          svgEl.setAttribute("viewBox", `0 0 ${baseW} ${baseH}`);
          svgEl.style.width = `${baseW}px`;
          svgEl.style.height = `${baseH}px`;

          const pageDiv = svgEl.parentElement;
          if (pageDiv) {
            pageDiv.style.width = `${baseW}px`;
            pageDiv.style.height = `${baseH}px`;
            pageDiv.style.margin = "0";
          }

          svgElRef.current = svgEl;
          setBaseSvgSize({ width: baseW, height: baseH });

          const svgRect = svgEl.getBoundingClientRect();
          const svgScaleX = vb && vb.width > 0 ? baseW / vb.width : 1;
          const svgScaleY = vb && vb.height > 0 ? baseH / vb.height : 1;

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
                  const isBass = sIdx === 1;
                  for (const gNote of gve.notes) {
                    const resolved = resolveGraphicalNoteElements(gNote, document);
                    if (!resolved) continue;
                    const { liveEl, headEl } = resolved;

                    const r = headEl.getBoundingClientRect();
                    if (r.width > 0 && r.height > 0) {
                      const xCenter = r.left + r.width * 0.5 - svgRect.left;
                      const bucket = anchorBuckets.get(relKey);
                      if (bucket) {
                        bucket.push(xCenter);
                      } else {
                        anchorBuckets.set(relKey, [xCenter]);
                      }
                      minTop = Math.min(minTop, r.top - svgRect.top);
                      maxBottom = Math.max(maxBottom, r.bottom - svgRect.top);
                    }

                    const { matchedMeta, colorHex } = matchAndColorGraphicalNote(
                      gNote,
                      liveEl,
                      headEl,
                      mNumber,
                      isBass,
                      reviewQueues,
                      consumedCounts
                    );

                    if (matchedMeta) {
                      const noteMeta = matchedMeta;
                      noteElMap.set(noteMeta.id, headEl);
                      noteMetaById.set(noteMeta.id, noteMeta);
                      headEl.dataset.noteId = noteMeta.id;
                      headEl.dataset.baseColor = colorHex || "";
                      headEl.style.cursor = "pointer";
                      headEl.onclick = (ev) => {
                        ev.stopPropagation();
                        onSelectNoteRef.current(
                          pickBestNoteAtPointer(ev, svgEl, noteMeta)
                        );
                      };
                      if (!liveEl.dataset.chordClickBound) {
                        liveEl.dataset.chordClickBound = "1";
                        liveEl.style.cursor = "pointer";
                        liveEl.onclick = (ev) => {
                          ev.stopPropagation();
                          onSelectNoteRef.current(pickBestNoteAtPointer(ev, svgEl, noteMeta));
                        };
                      }
                    }
                  }
                }
              }
            }

            // Compute exact VexFlow stave barline & staff-top/bottom bounds at 100%
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const topVfStave = (topStaffMeasure as any)?.getVFStave?.();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const bottomVfStave = (bottomStaffMeasure as any)?.getVFStave?.();

            const unitPx = 10.0;
            let staveNoteStartX: number;
            let staveEndBarX: number;
            let staveTopY: number;
            let staveBottomY: number;

            if (topVfStave && typeof topVfStave.getX === "function") {
              const rawStart =
                typeof topVfStave.getNoteStartX === "function"
                  ? topVfStave.getNoteStartX()
                  : topVfStave.getX() + 12;
              staveNoteStartX = rawStart * svgScaleX;
              staveEndBarX = (topVfStave.getX() + topVfStave.getWidth()) * svgScaleX;
              staveTopY =
                typeof topVfStave.getYForLine === "function"
                  ? topVfStave.getYForLine(0) * svgScaleY
                  : topVfStave.getY() * svgScaleY;
              const botStave =
                bottomVfStave && typeof bottomVfStave.getYForLine === "function"
                  ? bottomVfStave
                  : topVfStave;
              staveBottomY =
                typeof botStave.getYForLine === "function"
                  ? botStave.getYForLine(4) * svgScaleY
                  : staveTopY + 110;
            } else {
              const absX = topStaffMeasure.PositionAndShape.AbsolutePosition.x * unitPx;
              const beginW = (topStaffMeasure.beginInstructionsWidth || 0) * unitPx;
              const absW = topStaffMeasure.PositionAndShape.Size.width * unitPx;
              staveNoteStartX = absX + beginW;
              staveEndBarX = absX + Math.max(absW, 60);
              staveTopY = topStaffMeasure.PositionAndShape.AbsolutePosition.y * unitPx;
              staveBottomY =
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
  }, [musicxmlContent, notesMetadata, barQl]);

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

    const scale = zoomPct / 100;
    const stageTopInSheet = stageEl.offsetTop;
    const sheetTopInWrap = sheetRef.current?.offsetTop ?? 0;
    const cursorTopInWrap = sheetTopInWrap + stageTopInSheet + geo.top * scale;
    const cursorBottomInWrap = cursorTopInWrap + geo.height * scale;

    const viewTop = wrap.scrollTop;
    const viewBottom = viewTop + wrap.clientHeight;
    if (cursorTopInWrap < viewTop + 48 || cursorBottomInWrap > viewBottom - 48) {
      wrap.scrollTo({ top: Math.max(0, cursorTopInWrap - 96), behavior: "smooth" });
    }
  }, [currentMeasure, geometryVersion, zoomPct]);

  // Highlight selected SVG notehead, draw halo ring, scroll into view, and position popover
  useEffect(() => {
    const container = osmdContainerRef.current;
    if (container) {
      container.querySelectorAll("[data-note-selected='true']").forEach((el) => {
        const gEl = el as SVGGElement;
        delete gEl.dataset.noteSelected;
        const baseColor = gEl.dataset.baseColor || "";
        gEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
          if (baseColor) {
            node.setAttribute("fill", baseColor);
            node.setAttribute("stroke", baseColor);
          } else {
            node.removeAttribute("fill");
            node.removeAttribute("stroke");
          }
        });
      });
    }

    const stageEl = stageRef.current;
    if (!selectedNote || !stageEl) {
      setPopoverCoords(null);
      setSelectedNoteHighlightBox(null);
      return;
    }
    const stageRect = stageEl.getBoundingClientRect();
    const scale = zoomPct / 100;
    const stageW = stageEl.offsetWidth || (baseSvgSize ? baseSvgSize.width * scale : 860);

    const svgEl = noteElementMapRef.current.get(selectedNote.id);
    if (svgEl) {
      svgEl.dataset.noteSelected = "true";
      svgEl.querySelectorAll("path, ellipse, rect").forEach((node) => {
        node.setAttribute("fill", "#E11D48");
        node.setAttribute("stroke", "#E11D48");
      });

      const headEl = svgEl.classList.contains("vf-notehead")
        ? svgEl
        : (svgEl.querySelector(".vf-notehead") as Element | null) || svgEl;
      const headRect = headEl.getBoundingClientRect();
      const pad = 7;
      if (headRect.width > 0 && headRect.height > 0) {
        setSelectedNoteHighlightBox({
          left: headRect.left - stageRect.left - pad,
          top: headRect.top - stageRect.top - pad,
          width: headRect.width + pad * 2,
          height: headRect.height + pad * 2,
        });
      } else {
        setSelectedNoteHighlightBox(null);
      }

      const r = svgEl.getBoundingClientRect();
      const rawX = r.left - stageRect.left + r.width / 2;
      const rawY = r.top - stageRect.top - 52;
      setPopoverCoords({
        x: Math.min(Math.max(150, rawX), Math.max(150, stageW - 150)),
        y: Math.max(8, rawY),
      });

      const wrap = scrollWrapRef.current;
      if (wrap) {
        const wrapRect = wrap.getBoundingClientRect();
        const targetRect = headRect.height > 0 ? headRect : r;
        const noteTopInWrap = wrap.scrollTop + (targetRect.top - wrapRect.top);
        const noteBottomInWrap = wrap.scrollTop + (targetRect.bottom - wrapRect.top);
        const viewTop = wrap.scrollTop;
        const viewBottom = viewTop + wrap.clientHeight;
        if (noteTopInWrap < viewTop + 56 || noteBottomInWrap > viewBottom - 56) {
          wrap.scrollTo({
            top: Math.max(0, noteTopInWrap - wrap.clientHeight * 0.35),
            behavior: "smooth",
          });
        }
      }
      return;
    }

    setSelectedNoteHighlightBox(null);
    const geo = measureGeometryRef.current.get(selectedNote.measure);
    if (geo) {
      setPopoverCoords({
        x: Math.min(
          Math.max(150, ((geo.left + geo.right) / 2) * scale),
          Math.max(150, stageW - 150)
        ),
        y: Math.max(8, geo.top * scale - 48),
      });
    } else {
      setPopoverCoords({ x: 320, y: 80 });
    }
  }, [selectedNote, geometryVersion, zoomPct, baseSvgSize]);

  const scale = zoomPct / 100;

  const tempoUnitSymbol = COMPOUND_METERS.has(detectedTimeSignature) ? "♩." : "♩";

  // Build paginated A4-Portrait vector SVG sheets inside #p2s-print-root before printing / PDF export
  useEffect(() => {
    const preparePrintPages = async (): Promise<() => void> => {
      const printRoot = printRootRef.current;
      if (!printRoot || !musicxmlContent) {
        return () => {};
      }

      const cleanup = () => {
        document.documentElement.classList.remove("p2s-has-print-pages");
        printRoot.innerHTML = "";
      };
      cleanup();

      const tempHost = document.createElement("div");
      tempHost.style.position = "fixed";
      tempHost.style.left = "-10000px";
      tempHost.style.top = "0";
      tempHost.style.width = "718px";
      tempHost.style.background = "#ffffff";
      tempHost.style.color = "#000000";
      tempHost.style.opacity = "0";
      tempHost.style.pointerEvents = "none";
      document.body.appendChild(tempHost);

      try {
        const printOsmd = new OpenSheetMusicDisplay(tempHost, {
          autoResize: false,
          backend: "svg",
          drawTitle: false,
          drawSubtitle: false,
          drawComposer: false,
          drawPartNames: false,
          drawCredits: false,
          drawingParameters: "default",
          pageFormat: "190x228",
        });
        await printOsmd.load(musicxmlContent);
        printOsmd.Zoom = 1.0;
        printOsmd.render();

        // Color bass notes & review notes cleanly on paginated SVGs
        const reviewQueues = buildMeasurePitchQueues(notesMetadata);
        const consumedCounts = new Map<string, number>();

        const mList = printOsmd.GraphicSheet?.MeasureList || [];
        for (let mIdx = 0; mIdx < mList.length; mIdx++) {
          const staves = mList[mIdx];
          if (!staves || staves.length === 0) continue;
          const mNumber = staves[0]?.MeasureNumber > 0 ? staves[0].MeasureNumber : mIdx + 1;
          for (let sIdx = 0; sIdx < staves.length; sIdx++) {
            const gMeasure = staves[sIdx];
            if (!gMeasure) continue;
            const isBass = sIdx === 1;
            for (const se of gMeasure.staffEntries) {
              for (const gve of se.graphicalVoiceEntries) {
                for (const gNote of gve.notes) {
                  const resolved = resolveGraphicalNoteElements(gNote, tempHost);
                  if (!resolved) continue;
                  matchAndColorGraphicalNote(
                    gNote,
                    resolved.liveEl,
                    resolved.headEl,
                    mNumber,
                    isBass,
                    reviewQueues,
                    consumedCounts
                  );
                }
              }
            }
          }
        }

        const pageDivs = Array.from(
          tempHost.querySelectorAll("div[id^='osmdCanvasPage']")
        ) as HTMLElement[];
        const pages = pageDivs.length > 0 ? pageDivs : [tempHost];

        pages.forEach((pageEl, pageIdx) => {
          const pageWrapper = document.createElement("section");
          pageWrapper.className = "print-page-sheet";

          if (pageIdx === 0) {
            const headerDiv = document.createElement("div");
            headerDiv.style.display = "flex";
            headerDiv.style.alignItems = "flex-end";
            headerDiv.style.justifyContent = "space-between";
            headerDiv.style.borderBottom = "1px solid rgba(128, 125, 118, 0.35)";
            headerDiv.style.paddingBottom = "10px";
            headerDiv.style.marginBottom = "12px";

            const leftDiv = document.createElement("div");
            const h1 = document.createElement("h1");
            h1.className = "serif-music text-2xl font-bold tracking-tight";
            h1.style.color = "#1C1B18";
            h1.textContent = title;
            const metaP = document.createElement("p");
            metaP.className = "text-xs mt-1";
            metaP.style.color = "#5A574F";
            metaP.textContent = `调号：${detectedKey} · 拍号：${detectedTimeSignature} · 速度：${tempoUnitSymbol} = ${Math.round(
              averageBpm
            )}`;
            leftDiv.appendChild(h1);
            leftDiv.appendChild(metaP);
            headerDiv.appendChild(leftDiv);

            if (composerSubtitle) {
              const rightDiv = document.createElement("div");
              rightDiv.className = "serif-music text-sm font-medium";
              rightDiv.style.color = "#1C1B18";
              rightDiv.textContent = composerSubtitle;
              headerDiv.appendChild(rightDiv);
            }
            pageWrapper.appendChild(headerDiv);
          }

          pageEl.querySelectorAll("svg").forEach((svg) => {
            const vb = svg.viewBox?.baseVal;
            const attrW = Number.parseFloat(svg.getAttribute("width") || "0");
            const attrH = Number.parseFloat(svg.getAttribute("height") || "0");
            const baseW = (vb && vb.width > 0 ? vb.width : attrW) || 718;
            const baseH = (vb && vb.height > 0 ? vb.height : attrH) || 862;
            svg.setAttribute("viewBox", `0 0 ${baseW} ${baseH}`);
            svg.removeAttribute("width");
            svg.removeAttribute("height");
            svg.style.width = "100%";
            svg.style.height = "auto";
            svg.style.maxWidth = "100%";
            svg.style.display = "block";
          });

          pageEl.style.width = "100%";
          pageEl.style.height = "auto";
          pageEl.style.margin = "0";
          pageWrapper.appendChild(pageEl);
          printRoot.appendChild(pageWrapper);
        });

        document.documentElement.classList.add("p2s-has-print-pages");
      } catch (err) {
        console.error("Failed to prepare paginated print sheets:", err);
        cleanup();
      } finally {
        tempHost.remove();
      }

      return cleanup;
    };

    onRegisterPrintPrepare?.(preparePrintPages);
    const handleAfterPrint = () => {
      document.documentElement.classList.remove("p2s-has-print-pages");
      if (printRootRef.current) {
        printRootRef.current.innerHTML = "";
      }
    };
    window.addEventListener("afterprint", handleAfterPrint);
    return () => {
      onRegisterPrintPrepare?.(null);
      window.removeEventListener("afterprint", handleAfterPrint);
    };
  }, [
    musicxmlContent,
    notesMetadata,
    title,
    composerSubtitle,
    detectedKey,
    detectedTimeSignature,
    averageBpm,
    tempoUnitSymbol,
    onRegisterPrintPrepare,
  ]);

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

      {/* Dedicated paginated A4 print container populated right before PDF export */}
      <div id="p2s-print-root" ref={printRootRef} className="hidden" aria-hidden="true" />

      {/* Score Paper Container */}
      <div
        ref={sheetRef}
        style={{
          width: baseSvgSize ? `${Math.max(520, Math.round(baseSvgSize.width * scale + 64))}px` : undefined,
          maxWidth: baseSvgSize ? "none" : "960px",
        }}
        className={`screen-score-sheet score-sheet relative mx-auto rounded-xl px-8 py-7 min-h-[540px] ${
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
          {composerSubtitle && (
            <div className="text-right">
              <div className="serif-music text-sm font-medium">{composerSubtitle}</div>
            </div>
          )}
        </div>

        {/* Zoomable Vector SVG Stage */}
        <div className="print-score-stage">
          <div
            ref={stageRef}
            className="relative"
            style={{
              width: baseSvgSize ? `${Math.round(baseSvgSize.width * scale)}px` : undefined,
              height: baseSvgSize ? `${Math.round(baseSvgSize.height * scale)}px` : undefined,
            }}
          >
            {/* Floating Note Action Bar */}
            {selectedNote && popoverCoords && (
              <div
                data-note-popover="true"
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

            {/* Selected Note Halo Ring */}
            {selectedNote && selectedNoteHighlightBox && (
              <div
                data-testid="selected-note-highlight"
                style={{
                  left: `${selectedNoteHighlightBox.left}px`,
                  top: `${selectedNoteHighlightBox.top}px`,
                  width: `${selectedNoteHighlightBox.width}px`,
                  height: `${selectedNoteHighlightBox.height}px`,
                  border: "2px solid #E11D48",
                  backgroundColor: "rgba(225, 29, 72, 0.16)",
                  boxShadow: "0 0 0 4px rgba(225, 29, 72, 0.18)",
                }}
                className="no-print absolute rounded-full pointer-events-none z-20 transition-all duration-150"
              />
            )}

            {/* Live Playhead Cursor Line */}
            {cursorCoords && (
              <div
                className="no-print osmd-cursor-overlay absolute w-0.5 pointer-events-none z-10"
                style={{
                  left: `${cursorCoords.x * scale}px`,
                  top: `${cursorCoords.y * scale}px`,
                  height: `${cursorCoords.height * scale}px`,
                  backgroundColor: "var(--accent-primary)",
                }}
              />
            )}

            {renderError ? (
              <div className="p-6 rounded-lg border border-red-300 bg-red-50 text-red-700 text-xs">
                五线谱渲染异常：{renderError}
              </div>
            ) : (
              <div ref={osmdContainerRef} className="min-h-[240px]" />
            )}
          </div>
        </div>
      </div>
    </main>
  );
};
