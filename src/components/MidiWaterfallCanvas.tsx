import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Edit3,
  Eye,
  EyeOff,
  RotateCcw,
  Save,
  Trash2,
  Usb,
} from "lucide-react";
import type {
  AddedNotePayload,
  HandType,
  NoteMetadata,
  NotePatch,
  PedalInterval,
  TimeMapPoint,
} from "../types/api";
import { qlToSec, secToQl } from "../utils/timeMap";
import { useWebMidi } from "../utils/useWebMidi";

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
  onAuditionNoteStart?: (midi: number, velocity?: number) => void;
  onAuditionNoteStop?: (midi: number) => void;
  getLivePlaybackSec: () => number;
  currentSec: number;
  toastMessage: string | null;
  isDark: boolean;
  onSaveAddedNotes?: (addedNotes: AddedNotePayload[]) => Promise<void> | void;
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
  onAuditionNoteStart,
  onAuditionNoteStop,
  getLivePlaybackSec,
  currentSec,
  toastMessage,
  isDark,
  onSaveAddedNotes,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pressedAuditionRef = useRef<Map<number, number>>(new Map());
  const heldAuditionKeysRef = useRef<Set<number>>(new Set());
  const mouseHeldMidiRef = useRef<number | null>(null);
  const mousePointerIdRef = useRef<number | null>(null);
  const suppressNextClickRef = useRef<boolean>(false);
  const recordingActiveKeysRef = useRef<Map<number, { onsetSec: number; velocity: number }>>(
    new Map()
  );
  const visibleBlocksRef = useRef<
    Array<{ note: NoteMetadata; x: number; y: number; w: number; h: number }>
  >([]);

  // Editing state
  const [isEditMode, setIsEditMode] = useState<boolean>(false);
  const [editHand, setEditHand] = useState<HandType>("right");
  const [draftNotes, setDraftNotes] = useState<NoteMetadata[]>([]);
  const [isSaving, setIsSaving] = useState<boolean>(false);

  const [canvasSize, setCanvasSize] = useState<{ width: number; height: number }>({
    width: 800,
    height: 460,
  });
  const [lookaheadSec, setLookaheadSec] = useState<number>(3.5);
  const [showNoteLabels, setShowNoteLabels] = useState<boolean>(true);
  const [popoverCoords, setPopoverCoords] = useState<{ x: number; y: number } | null>(null);
  const [auditionVersion, setAuditionVersion] = useState<number>(0);

  const tempoUnitSymbol = COMPOUND_METERS.has(detectedTimeSignature) ? "♩." : "♩";

  // Helper to insert a note (only accessible in edit mode)
  const insertNoteAt = useCallback(
    (midi: number, onsetSec: number, durationSec = 0.35, _velocity = 85) => {
      const startSec = Math.max(0, onsetSec);
      const dur = Math.max(0.08, durationSec);
      const onsetQl = secToQl(startSec, timeMap);
      const endQl = secToQl(startSec + dur, timeMap);
      const durationQl = Math.max(0.125, endQl - onsetQl);

      const pt =
        timeMap
          .slice()
          .reverse()
          .find((p) => p.sec <= startSec) ||
        timeMap[0] || { measure: 1, beat: 1, sec: 0, ql: 0 };
      const beatInM = pt.beat + Math.max(0, (startSec - pt.sec) / 0.5);

      const newNote: NoteMetadata = {
        id: `user_note_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        pitch: formatMidiLabel(midi),
        midi,
        measure: pt.measure,
        beat: Math.round(beatInM * 100) / 100,
        onset_sec: Math.round(startSec * 1000) / 1000,
        duration_ql: Math.round(durationQl * 100) / 100,
        hand: editHand,
        confidence: 1.0,
        needs_review: false,
        is_user_added: true,
        deleted: false,
      };

      setDraftNotes((prev) => [...prev, newNote]);
    },
    [timeMap, editHand]
  );

  const startHeldKey = useCallback(
    (midi: number, velocity = 0.8) => {
      if (heldAuditionKeysRef.current.has(midi)) return;
      heldAuditionKeysRef.current.add(midi);
      setAuditionVersion((v) => v + 1);
      if (onAuditionNoteStart) {
        onAuditionNoteStart(midi, velocity);
      } else {
        onAuditionMidi(midi, 1.8);
      }
    },
    [onAuditionNoteStart, onAuditionMidi]
  );

  const stopHeldKey = useCallback(
    (midi: number) => {
      if (!heldAuditionKeysRef.current.has(midi)) return;
      heldAuditionKeysRef.current.delete(midi);
      setAuditionVersion((v) => v + 1);
      onAuditionNoteStop?.(midi);
    },
    [onAuditionNoteStop]
  );

  // Release any held mouse/MIDI keys on window blur or unmount to prevent stuck notes
  useEffect(() => {
    const releaseAllHeld = () => {
      if (mouseHeldMidiRef.current !== null) {
        const m = mouseHeldMidiRef.current;
        mouseHeldMidiRef.current = null;
        mousePointerIdRef.current = null;
        stopHeldKey(m);
      }
      if (heldAuditionKeysRef.current.size > 0) {
        const active = Array.from(heldAuditionKeysRef.current);
        heldAuditionKeysRef.current.clear();
        for (const m of active) {
          onAuditionNoteStop?.(m);
        }
        setAuditionVersion((v) => v + 1);
      }
    };
    window.addEventListener("blur", releaseAllHeld);
    return () => {
      window.removeEventListener("blur", releaseAllHeld);
      releaseAllHeld();
    };
  }, [stopHeldKey, onAuditionNoteStop]);

  // Web MIDI API integration
  const { activeDevice } = useWebMidi({
    onNoteOn: ({ midi, velocity }) => {
      // 试听与琴键持续发光（任何模式下均响应，松键后释放）
      startHeldKey(midi, Math.max(0.25, Math.min(1, velocity / 127)));

      // 规则 1：只有进入编辑模式才能用 MIDI 键盘插入音符！
      if (!isEditMode) return;

      const nowSec = isPlaying ? getLivePlaybackSec() : currentSec;
      if (isPlaying) {
        recordingActiveKeysRef.current.set(midi, { onsetSec: nowSec, velocity });
      } else {
        insertNoteAt(midi, nowSec, 0.35, velocity);
      }
    },
    onNoteOff: ({ midi }) => {
      stopHeldKey(midi);
      // 规则 1：只有进入编辑模式才处理录入结束
      if (!isEditMode) return;
      if (isPlaying && recordingActiveKeysRef.current.has(midi)) {
        const rec = recordingActiveKeysRef.current.get(midi)!;
        recordingActiveKeysRef.current.delete(midi);
        const endSec = getLivePlaybackSec();
        const durationSec = Math.max(0.08, endSec - rec.onsetSec);
        insertNoteAt(midi, rec.onsetSec, durationSec, rec.velocity);
      }
    },
  });

  // Combine original notes with in-memory draft notes
  const renderNotes = useMemo<RenderNoteBlock[]>(() => {
    const combined = [...notesMetadata, ...draftNotes];
    const active = combined.filter((n) => !n.deleted);
    return active
      .map((n) => {
        const onsetQl = secToQl(n.onset_sec, timeMap);
        const endQl = onsetQl + Math.max(0.125, n.duration_ql);
        const rawEnd = qlToSec(endQl, timeMap);
        const endSec = Math.max(n.onset_sec + 0.08, rawEnd);
        return { note: n, onsetSec: n.onset_sec, endSec };
      })
      .sort((a, b) => a.onsetSec - b.onsetSec || a.note.midi - b.note.midi);
  }, [notesMetadata, draftNotes, timeMap]);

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

      // Subtle edit mode backdrop tint
      if (isEditMode) {
        ctx.fillStyle = "rgba(139, 92, 246, 0.025)";
        ctx.fillRect(0, 0, width, fallHeight);
      }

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
          activeKeyColors.set(midi, isEditMode ? "#8B5CF6" : "#34A87E");
        } else {
          pressedAuditionRef.current.delete(midi);
        }
      });
      heldAuditionKeysRef.current.forEach((midi) => {
        activeKeyColors.set(midi, isEditMode ? "#8B5CF6" : "#34A87E");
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
        const isUserAdded = Boolean(block.note.is_user_added);

        // 规则 2：插入的音符用不同的颜色显示（专属霓虹电光紫）
        let baseColor = "#34A87E";
        let glowColor = "#6EE7B7";

        if (isUserAdded) {
          baseColor = "#8B5CF6"; // 亮紫
          glowColor = "#C084FC"; // 浅紫荧光
        } else if (block.note.needs_review) {
          baseColor = "#C87D20";
          glowColor = "#FBBF24";
        } else if (block.note.hand === "left") {
          baseColor = "#3B6E8C";
          glowColor = "#7DD3FC";
        }

        if (isSounding) {
          activeKeyColors.set(block.note.midi, isUserAdded ? "#8B5CF6" : baseColor);
        }

        ctx.save();
        if (isSounding) {
          ctx.shadowColor = glowColor;
          ctx.shadowBlur = 14;
        } else if (isUserAdded) {
          ctx.shadowColor = "rgba(139, 92, 246, 0.45)";
          ctx.shadowBlur = 8;
        }
        drawRoundedRect(ctx, bx, topY, bw, h, 4);
        ctx.fillStyle = isSounding ? glowColor : baseColor;
        ctx.fill();

        // 描边与高亮层
        ctx.strokeStyle = isSelected
          ? "#F43F5E"
          : isUserAdded
            ? "#DDD6FE"
            : isSounding
              ? "#FFFFFF"
              : "rgba(255,255,255,0.28)";
        ctx.lineWidth = isSelected ? 2.5 : isUserAdded ? 1.8 : 1;
        ctx.stroke();

        if (showNoteLabels && h >= 15 && bw >= 12) {
          ctx.fillStyle = isSounding ? "#111110" : "#F8FAFC";
          ctx.font = '600 10px "JetBrains Mono", Consolas, monospace';
          ctx.textAlign = "center";
          ctx.textBaseline = "bottom";
          const labelText = isUserAdded ? `${block.note.pitch}*` : block.note.pitch;
          ctx.fillText(labelText, bx + bw / 2, topY + h - 3);
        }
        ctx.restore();

        nextHitBoxes.push({ note: block.note, x: bx, y: topY, w: bw, h });
      }
      visibleBlocksRef.current = nextHitBoxes;

      // Hitline neon bar above keyboard
      ctx.fillStyle = isEditMode
        ? "rgba(139, 92, 246, 0.9)"
        : pedalActive
          ? "rgba(52, 168, 126, 0.9)"
          : "rgba(255, 255, 255, 0.25)";
      ctx.fillRect(0, fallHeight - 2, width, 2);

      // 5. Bottom 88-Key Interactive Grand Piano Keyboard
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
      isEditMode,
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
      if (isPlaying || pressedAuditionRef.current.size > 0 || heldAuditionKeysRef.current.size > 0) {
        rafId = requestAnimationFrame(renderTick);
      }
    };
    renderTick();
    return () => {
      if (rafId) cancelAnimationFrame(rafId);
    };
  }, [isPlaying, currentSec, getLivePlaybackSec, drawFrame, auditionVersion]);

  const hitTestBottomPianoKey = (cx: number, cy: number) => {
    const { width, height } = canvasSize;
    const keyHeight = Math.min(134, Math.max(92, Math.round(height * 0.21)));
    const fallHeight = Math.max(120, height - keyHeight);
    if (cy < fallHeight) return null;
    const keys = buildPianoKeysLayout(width);
    const blackHeight = Math.round(keyHeight * 0.62);
    const blackHit = keys.find(
      (k) =>
        k.isBlack &&
        cx >= k.x &&
        cx <= k.x + k.w &&
        cy >= fallHeight &&
        cy <= fallHeight + blackHeight
    );
    if (blackHit) return blackHit;
    return keys.find((k) => !k.isBlack && cx >= k.x && cx <= k.x + k.w) || null;
  };

  const releaseMouseHeldKey = useCallback(() => {
    const prevMidi = mouseHeldMidiRef.current;
    if (prevMidi === null) return;
    mouseHeldMidiRef.current = null;
    mousePointerIdRef.current = null;
    stopHeldKey(prevMidi);
    if (isEditMode && isPlaying && recordingActiveKeysRef.current.has(prevMidi)) {
      const rec = recordingActiveKeysRef.current.get(prevMidi)!;
      recordingActiveKeysRef.current.delete(prevMidi);
      const endSec = getLivePlaybackSec();
      const durationSec = Math.max(0.08, endSec - rec.onsetSec);
      insertNoteAt(prevMidi, rec.onsetSec, durationSec, rec.velocity);
    }
  }, [stopHeldKey, isEditMode, isPlaying, getLivePlaybackSec, insertNoteAt]);

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const hitKey = hitTestBottomPianoKey(cx, cy);
    if (!hitKey) return;

    e.stopPropagation();
    suppressNextClickRef.current = true;
    mousePointerIdRef.current = e.pointerId;
    mouseHeldMidiRef.current = hitKey.midi;
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer events without active pointerId
    }
    startHeldKey(hitKey.midi, 0.82);

    if (isEditMode && isPlaying) {
      const nowSec = getLivePlaybackSec();
      recordingActiveKeysRef.current.set(hitKey.midi, { onsetSec: nowSec, velocity: 85 });
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mouseHeldMidiRef.current === null) return;
    if (mousePointerIdRef.current !== null && e.pointerId !== mousePointerIdRef.current) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const hitKey = hitTestBottomPianoKey(cx, cy);
    if (!hitKey) {
      releaseMouseHeldKey();
      return;
    }
    if (hitKey.midi !== mouseHeldMidiRef.current) {
      const prevMidi = mouseHeldMidiRef.current;
      stopHeldKey(prevMidi);
      if (isEditMode && isPlaying && recordingActiveKeysRef.current.has(prevMidi)) {
        const rec = recordingActiveKeysRef.current.get(prevMidi)!;
        recordingActiveKeysRef.current.delete(prevMidi);
        const endSec = getLivePlaybackSec();
        insertNoteAt(prevMidi, rec.onsetSec, Math.max(0.08, endSec - rec.onsetSec), rec.velocity);
      }
      mouseHeldMidiRef.current = hitKey.midi;
      startHeldKey(hitKey.midi, 0.82);
      if (isEditMode && isPlaying) {
        recordingActiveKeysRef.current.set(hitKey.midi, {
          onsetSec: getLivePlaybackSec(),
          velocity: 85,
        });
      }
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (mouseHeldMidiRef.current === null) return;
    const canvas = canvasRef.current;
    if (canvas && mousePointerIdRef.current !== null) {
      try {
        if (canvas.hasPointerCapture(e.pointerId)) {
          canvas.releasePointerCapture(e.pointerId);
        }
      } catch {
        // ignore
      }
    }
    releaseMouseHeldKey();
  };

  // Handle canvas click with Mode Guard
  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    const { width, height } = canvasSize;
    const keyHeight = Math.min(134, Math.max(92, Math.round(height * 0.21)));
    const fallHeight = Math.max(120, height - keyHeight);

    // 1. Bottom piano keys are handled via press-and-hold pointer events
    if (cy >= fallHeight) {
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

    // 3. Clicked on empty waterfall grid area:
    if (isEditMode) {
      // 规则 1：进入编辑模式后，鼠标点击网格空白处插入音符！
      const keys = buildPianoKeysLayout(width);
      const blackKey = keys.find((k) => k.isBlack && cx >= k.x && cx <= k.x + k.w);
      const hitKey = blackKey || keys.find((k) => !k.isBlack && cx >= k.x && cx <= k.x + k.w);
      if (hitKey) {
        const pxPerSec = fallHeight / lookaheadSec;
        const nowSec = isPlaying ? getLivePlaybackSec() : currentSec;
        const targetSec = Math.max(0, nowSec + (fallHeight - cy) / pxPerSec);
        insertNoteAt(hitKey.midi, targetSec, 0.35, 85);
        onAuditionMidi(hitKey.midi);
        pressedAuditionRef.current.set(hitKey.midi, performance.now() + 260);
        setAuditionVersion((v) => v + 1);
      }
    } else {
      // 非编辑模式：点击仅做时间定位 Seek
      const pxPerSec = fallHeight / lookaheadSec;
      const targetSec = Math.max(0, currentSec + (fallHeight - cy) / pxPerSec);
      onSeekSec(targetSec);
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

  const handleUndoDraft = () => {
    setDraftNotes((prev) => prev.slice(0, -1));
  };

  const handleClearDrafts = () => {
    setDraftNotes([]);
    onSelectNote(null);
    setPopoverCoords(null);
  };

  const handleSaveToScore = async () => {
    if (draftNotes.length === 0 || !onSaveAddedNotes) return;
    try {
      setIsSaving(true);
      const payloads: AddedNotePayload[] = draftNotes
        .filter((n) => !n.deleted)
        .map((n) => ({
          id: n.id,
          pitch: n.pitch,
          midi: n.midi,
          onset_sec: n.onset_sec,
          duration_ql: n.duration_ql,
          hand: n.hand,
          velocity: 85,
        }));
      await onSaveAddedNotes(payloads);
      setDraftNotes([]);
      onSelectNote(null);
      setPopoverCoords(null);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <main
      data-testid="midi-waterfall-view"
      onClick={() => {
        onSelectNote(null);
        setPopoverCoords(null);
      }}
      className={`no-print flex-1 flex flex-col min-h-0 relative overflow-hidden select-none transition-colors duration-200 ${
        isEditMode ? "ring-1 ring-inset ring-purple-500/30" : ""
      }`}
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
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-sm bg-[#8B5CF6] shadow-sm shadow-purple-500/50" />
              自添音符
            </span>
          </div>

          {/* Edit Mode Toggle */}
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setIsEditMode((v) => !v);
            }}
            className={`h-7 px-2.5 rounded-md text-[11px] font-medium inline-flex items-center gap-1.5 transition ${
              isEditMode
                ? "bg-purple-600 text-white shadow-md shadow-purple-500/30 border border-purple-400/50"
                : "border border-white/15 bg-white/5 hover:bg-white/10 text-white/90"
            }`}
          >
            <Edit3 className="w-3.5 h-3.5" />
            {isEditMode ? "正在编辑" : "编辑模式"}
          </button>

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

      {/* Edit Mode Sub-Bar (Active only in edit mode) */}
      {isEditMode && (
        <div className="px-4 py-2 flex items-center justify-between gap-3 border-b border-purple-500/20 bg-purple-950/30 text-purple-200 z-10 shrink-0 text-xs">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1.5 font-medium text-purple-300">
              <Usb className="w-3.5 h-3.5" />
              {activeDevice ? (
                <span className="text-emerald-400 flex items-center gap-1">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  MIDI键盘: {activeDevice}
                </span>
              ) : (
                <span className="text-purple-300/60">外部MIDI键盘: 未检测到设备</span>
              )}
            </span>
            <span className="text-purple-400/40">|</span>
            <span className="text-purple-300/80">
              录入手部:
              <button
                type="button"
                onClick={() => setEditHand("right")}
                className={`ml-1.5 px-2 py-0.5 rounded ${
                  editHand === "right"
                    ? "bg-purple-600 text-white font-semibold"
                    : "bg-white/5 hover:bg-white/10"
                }`}
              >
                右手
              </button>
              <button
                type="button"
                onClick={() => setEditHand("left")}
                className={`ml-1 px-2 py-0.5 rounded ${
                  editHand === "left"
                    ? "bg-purple-600 text-white font-semibold"
                    : "bg-white/5 hover:bg-white/10"
                }`}
              >
                左手
              </button>
            </span>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-purple-300/70 text-[11px]">
              提示：弹奏MIDI键盘或在网格空白处点击即可插入音符
            </span>
            {draftNotes.length > 0 && (
              <>
                <button
                  type="button"
                  onClick={handleUndoDraft}
                  className="px-2 py-1 rounded bg-white/10 hover:bg-white/15 text-white inline-flex items-center gap-1 transition"
                  title="撤销最近添加的一个音符"
                >
                  <RotateCcw className="w-3 h-3" />
                  撤销
                </button>
                <button
                  type="button"
                  onClick={handleClearDrafts}
                  className="px-2 py-1 rounded bg-red-500/20 hover:bg-red-500/30 text-red-300 inline-flex items-center gap-1 transition"
                  title="清空当前所有未保存的新增音符"
                >
                  <Trash2 className="w-3 h-3" />
                  清空草稿 ({draftNotes.length})
                </button>
                <button
                  type="button"
                  onClick={handleSaveToScore}
                  disabled={isSaving}
                  className="px-3 py-1 rounded bg-emerald-600 hover:bg-emerald-500 text-white font-medium inline-flex items-center gap-1.5 shadow-sm transition disabled:opacity-50"
                  title="将新增音符提交并同步重新排版五线谱"
                >
                  <Save className="w-3.5 h-3.5" />
                  {isSaving ? "同步中..." : `保存到五线谱 (${draftNotes.length})`}
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* Main Waterfall + 88-Key Stage */}
      <div ref={hostRef} className="flex-1 relative min-h-0">
        <canvas
          ref={canvasRef}
          data-testid="midi-waterfall-canvas"
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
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
            <span
              className={`mono-num text-[11px] font-semibold ${
                selectedNote.is_user_added ? "text-purple-300" : "text-emerald-300"
              }`}
            >
              {selectedNote.pitch || formatMidiLabel(selectedNote.midi)}
              {selectedNote.is_user_added && " (自添)"}
            </span>
            <span className="h-3.5 w-px bg-white/20" />
            <button
              type="button"
              onClick={() => {
                const nextHand = selectedNote.hand === "right" ? "left" : "right";
                if (selectedNote.is_user_added) {
                  setDraftNotes((prev) =>
                    prev.map((n) => (n.id === selectedNote.id ? { ...n, hand: nextHand } : n))
                  );
                  onSelectNote({ ...selectedNote, hand: nextHand });
                } else {
                  onApplyPatch(
                    { id: selectedNote.id, hand: nextHand },
                    `已将音符移至${nextHand === "left" ? "左手" : "右手"}声部`
                  );
                }
              }}
              className="px-2 py-1 rounded hover:bg-white/15 transition"
            >
              {selectedNote.hand === "right" ? "改分左手" : "改分右手"}
            </button>
            <button
              type="button"
              onClick={() => {
                if (selectedNote.is_user_added) {
                  const nextMidi = Math.min(108, selectedNote.midi + 1);
                  const nextPitch = formatMidiLabel(nextMidi);
                  setDraftNotes((prev) =>
                    prev.map((n) =>
                      n.id === selectedNote.id ? { ...n, midi: nextMidi, pitch: nextPitch } : n
                    )
                  );
                  onSelectNote({ ...selectedNote, midi: nextMidi, pitch: nextPitch });
                } else {
                  onApplyPatch(
                    { id: selectedNote.id, midi_offset: 1 },
                    `音高已升半音 (${selectedNote.pitch} -> +1)`
                  );
                }
              }}
              className="px-2 py-1 rounded hover:bg-white/15 mono-num transition"
            >
              ♯ 升半音
            </button>
            <button
              type="button"
              onClick={() => {
                if (selectedNote.is_user_added) {
                  const nextMidi = Math.max(21, selectedNote.midi - 1);
                  const nextPitch = formatMidiLabel(nextMidi);
                  setDraftNotes((prev) =>
                    prev.map((n) =>
                      n.id === selectedNote.id ? { ...n, midi: nextMidi, pitch: nextPitch } : n
                    )
                  );
                  onSelectNote({ ...selectedNote, midi: nextMidi, pitch: nextPitch });
                } else {
                  onApplyPatch(
                    { id: selectedNote.id, midi_offset: -1 },
                    `音高已降半音 (${selectedNote.pitch} -> -1)`
                  );
                }
              }}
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
                if (selectedNote.is_user_added) {
                  setDraftNotes((prev) => prev.filter((n) => n.id !== selectedNote.id));
                } else {
                  onApplyPatch(
                    { id: selectedNote.id, deleted: true },
                    `已删除音符 ${selectedNote.pitch}`
                  );
                }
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
