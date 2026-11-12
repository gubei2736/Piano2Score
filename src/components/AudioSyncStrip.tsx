import React, { useEffect, useMemo, useRef, useState } from "react";
import WaveSurfer from "wavesurfer.js";
import type { NoteMetadata, PedalInterval, TimeMapPoint } from "../types/api";
import { qlToSec } from "../utils/timeMap";

interface AudioSyncStripProps {
  audioBlobUrl: string | null;
  durationSec: number;
  currentSec: number;
  isPlaying: boolean;
  playbackRate: number;
  audioMuted: boolean;
  timeMap: TimeMapPoint[];
  pedalIntervals: PedalInterval[];
  notesMetadata: NoteMetadata[];
  totalMeasures: number;
  onSeekSec: (sec: number) => void;
  onJumpMeasure: (measure: number) => void;
  onWavesurferReady: (ws: WaveSurfer | null) => void;
  onAudioTimeUpdate: (sec: number) => void;
  onAudioFinish: () => void;
}

export const AudioSyncStrip: React.FC<AudioSyncStripProps> = ({
  audioBlobUrl,
  durationSec,
  currentSec,
  isPlaying,
  playbackRate,
  audioMuted,
  timeMap,
  pedalIntervals,
  notesMetadata,
  totalMeasures,
  onSeekSec,
  onJumpMeasure,
  onWavesurferReady,
  onAudioTimeUpdate,
  onAudioFinish,
}) => {
  const wsContainerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const trackStripRef = useRef<HTMLDivElement | null>(null);
  const measureRowRef = useRef<HTMLDivElement | null>(null);
  const [stripWidth, setStripWidth] = useState<number>(800);

  // Always point WaveSurfer event handlers to latest callbacks (prevents stale isPlaying/channel closures)
  const callbacksRef = useRef({
    onWavesurferReady,
    onAudioTimeUpdate,
    onAudioFinish,
    onSeekSec,
  });
  callbacksRef.current = {
    onWavesurferReady,
    onAudioTimeUpdate,
    onAudioFinish,
    onSeekSec,
  };

  useEffect(() => {
    const el = measureRowRef.current;
    if (!el) return;
    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 120) setStripWidth(w);
    };
    updateWidth();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateWidth);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Manage real Wavesurfer v7 instance when an audio blob is loaded
  useEffect(() => {
    const el = wsContainerRef.current;
    if (!el || !audioBlobUrl) {
      if (wsRef.current) {
        wsRef.current.destroy();
        wsRef.current = null;
      }
      callbacksRef.current.onWavesurferReady(null);
      return;
    }

    const ws = WaveSurfer.create({
      container: el,
      url: audioBlobUrl,
      height: 38,
      barWidth: 3,
      barGap: 2,
      barRadius: 3,
      waveColor: "#b8b4aa",
      progressColor: "#2c5e4f",
      cursorColor: "#2c5e4f",
      cursorWidth: 2,
      interact: true,
      normalize: true,
    });

    ws.on("ready", () => {
      ws.setPlaybackRate(playbackRate);
      ws.setMuted(audioMuted);
      callbacksRef.current.onWavesurferReady(ws);
    });
    ws.on("timeupdate", (t: number) => {
      callbacksRef.current.onAudioTimeUpdate(t);
    });
    ws.on("finish", () => {
      callbacksRef.current.onAudioFinish();
    });
    ws.on("interaction", (newTime: number) => {
      callbacksRef.current.onSeekSec(newTime);
    });

    wsRef.current = ws;
    return () => {
      ws.destroy();
      wsRef.current = null;
      callbacksRef.current.onWavesurferReady(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioBlobUrl]);

  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    ws.setMuted(audioMuted);
  }, [audioMuted]);

  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    ws.setPlaybackRate(playbackRate);
  }, [playbackRate]);

  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    if (isPlaying && !ws.isPlaying()) {
      ws.play().catch(() => {});
    } else if (!isPlaying && ws.isPlaying()) {
      ws.pause();
    }
  }, [isPlaying]);

  const effectiveDuration = useMemo(() => {
    if (durationSec > 0.1) return durationSec;
    if (timeMap.length > 0) {
      const last = timeMap[timeMap.length - 1];
      return Math.max(4.0, last.sec + 1.0);
    }
    return 32.0;
  }, [durationSec, timeMap]);

  // Compute non-overlapping measure markers & review badges along full timeline
  const measureMarkers = useMemo(() => {
    const firstSecByMeasure = new Map<number, number>();
    for (const pt of timeMap) {
      if (!firstSecByMeasure.has(pt.measure)) {
        firstSecByMeasure.set(pt.measure, pt.sec);
      }
    }

    const reviewIdxByMeasure = new Map<number, number>();
    let seq = 0;
    for (const n of notesMetadata) {
      if (!n.deleted && n.needs_review) {
        seq += 1;
        if (!reviewIdxByMeasure.has(n.measure)) {
          reviewIdxByMeasure.set(n.measure, seq);
        }
      }
    }

    const count = Math.max(1, totalMeasures);
    // Estimate bar_ql from first two measure anchors in timeMap (defaults to 4.0)
    let estBarQl = 4.0;
    for (let i = 1; i < timeMap.length; i++) {
      if (timeMap[i].measure > timeMap[0].measure) {
        const diff = timeMap[i].ql - timeMap[0].ql;
        if (diff > 0.5) estBarQl = diff / (timeMap[i].measure - timeMap[0].measure);
        break;
      }
    }

    interface MarkerItem {
      measure: number;
      leftPct: number;
      xPx: number;
      badge?: number;
      align: "left" | "center" | "right";
      showLabel: boolean;
    }

    const all: MarkerItem[] = [];
    for (let m = 1; m <= count; m++) {
      const mappedSec = firstSecByMeasure.get(m);
      const sec =
        mappedSec !== undefined
          ? mappedSec
          : timeMap.length > 0
          ? Math.max(0, qlToSec((m - 1) * estBarQl, timeMap))
          : ((m - 1) / count) * effectiveDuration;
      const leftPct = Math.min(99.2, Math.max(0.5, (sec / effectiveDuration) * 100));
      const align: "left" | "center" | "right" =
        leftPct < 3.5 ? "left" : leftPct > 95.5 ? "right" : "center";
      all.push({
        measure: m,
        leftPct,
        xPx: (leftPct / 100) * stripWidth,
        badge: reviewIdxByMeasure.get(m),
        align,
        showLabel: false,
      });
    }

    // Priority order: review-badged measures first, then m.1 & last measure, then evenly spaced measures
    const orderedCandidates: MarkerItem[] = [
      ...all.filter((it) => Boolean(it.badge)),
      ...all.filter((it) => !it.badge && (it.measure === 1 || it.measure === count)),
      ...all.filter((it) => !it.badge && it.measure !== 1 && it.measure !== count),
    ];

    const occupied: Array<{ left: number; right: number }> = [];
    const safeGap = 12;

    for (const item of orderedCandidates) {
      const labelStr = `m.${item.measure}${item.badge ? ` (#${item.badge})` : ""}`;
      const estW = Math.max(28, labelStr.length * 6.5) + safeGap;
      let spanLeft: number;
      let spanRight: number;
      if (item.align === "left") {
        spanLeft = item.xPx;
        spanRight = item.xPx + estW;
      } else if (item.align === "right") {
        spanLeft = item.xPx - estW;
        spanRight = item.xPx;
      } else {
        spanLeft = item.xPx - estW / 2;
        spanRight = item.xPx + estW / 2;
      }

      const collides = occupied.some((box) => !(spanRight <= box.left || spanLeft >= box.right));
      if (!collides) {
        item.showLabel = true;
        occupied.push({ left: spanLeft, right: spanRight });
      }
    }

    return all;
  }, [timeMap, notesMetadata, totalMeasures, effectiveDuration, stripWidth]);

  // Synthetic pill bars when no Wavesurfer audio blob is loaded (e.g., initial showcase)
  const fallbackBars = useMemo(() => {
    const barCount = 72;
    const bars: { heightPct: number; sec: number; isReview: boolean }[] = [];
    const reviewMeasureSet = new Set(
      notesMetadata.filter((n) => !n.deleted && n.needs_review).map((n) => n.measure)
    );
    const barStep = effectiveDuration / barCount;

    for (let i = 0; i < barCount; i++) {
      const barSec = (i + 0.5) * barStep;
      let energy = 0.18;
      let hasReview = false;
      for (const n of notesMetadata) {
        if (n.deleted) continue;
        const dist = Math.abs(n.onset_sec - barSec);
        if (dist < barStep * 1.6) {
          energy += (1 - dist / (barStep * 1.6)) * 0.45;
          if (reviewMeasureSet.has(n.measure) && n.needs_review) {
            hasReview = true;
          }
        }
      }
      bars.push({
        heightPct: Math.min(96, Math.max(18, Math.round(energy * 100))),
        sec: barSec,
        isReview: hasReview,
      });
    }
    return bars;
  }, [notesMetadata, effectiveDuration]);

  const playheadPct = Math.min(100, Math.max(0, (currentSec / effectiveDuration) * 100));

  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const targetSec = ratio * effectiveDuration;
    onSeekSec(targetSec);
    if (wsRef.current) {
      wsRef.current.seekTo(ratio);
    }
  };

  return (
    <section
      className="no-print h-28 px-5 py-2.5 border-t flex flex-col justify-between shrink-0 select-none"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Top Caption Row */}
      <div className="flex items-center justify-between text-[11px]">
        <span style={{ color: "var(--ink-muted)" }}>
          原曲声波与踏板对照轨 (点击任意小节可直接跳转试听)
        </span>
        <span style={{ color: "var(--ink-muted)" }}>
          底部翡翠绿条 = 延音踏板区间（已自动切齐粘连音尾）
        </span>
      </div>

      {/* Measure Marker Row (collision-filtered labels + clickable measure ticks) */}
      <div ref={measureRowRef} className="relative h-5 text-[10px] mono-num overflow-hidden">
        {measureMarkers.map((mk) => {
          const translateX =
            mk.align === "left" ? "0%" : mk.align === "right" ? "-100%" : "-50%";
          if (!mk.showLabel) {
            return (
              <button
                key={mk.measure}
                type="button"
                title={`第 ${mk.measure} 小节${mk.badge ? ` (#${mk.badge} 待确认)` : ""}`}
                onClick={() => onJumpMeasure(mk.measure)}
                style={{
                  left: `${mk.leftPct}%`,
                  transform: "translateX(-50%)",
                }}
                className="absolute bottom-0 px-1 py-0.5 hover:opacity-100 opacity-75"
              >
                <span
                  className="block w-0.5 rounded-full"
                  style={{
                    height: mk.badge ? "10px" : "6px",
                    backgroundColor: mk.badge ? "var(--accent-amber)" : "var(--ink-muted)",
                  }}
                />
              </button>
            );
          }
          return (
            <button
              key={mk.measure}
              type="button"
              title={`点击跳转到第 ${mk.measure} 小节`}
              onClick={() => onJumpMeasure(mk.measure)}
              style={{
                left: `${mk.leftPct}%`,
                transform: `translateX(${translateX})`,
                color: mk.badge ? "var(--accent-amber)" : "var(--ink-muted)",
              }}
              className="absolute top-0 hover:underline whitespace-nowrap font-medium leading-4"
            >
              m.{mk.measure}
              {mk.badge ? ` (#${mk.badge})` : ""}
            </button>
          );
        })}
      </div>

      {/* Waveform + Pedal Strip */}
      <div
        ref={trackStripRef}
        onClick={handleTrackClick}
        className="relative flex-1 flex flex-col justify-center cursor-pointer"
      >
        {audioBlobUrl ? (
          <div ref={wsContainerRef} className="w-full" />
        ) : (
          <div className="h-9 flex items-center justify-between gap-[3px] px-1">
            {fallbackBars.map((bar, idx) => {
              const isPassed = bar.sec <= currentSec;
              const color = bar.isReview
                ? "var(--accent-amber)"
                : isPassed
                ? "var(--accent-primary)"
                : "var(--border-subtle)";
              return (
                <div
                  key={idx}
                  className="flex-1 rounded-full transition-colors"
                  style={{
                    height: `${bar.heightPct}%`,
                    backgroundColor: color,
                  }}
                />
              );
            })}
          </div>
        )}

        {/* Emerald Sustain Pedal Intervals Bar */}
        <div className="relative h-2 mt-1 w-full rounded-full overflow-hidden">
          {pedalIntervals.map((ped, idx) => {
            const leftPct = Math.max(0, (ped.start_sec / effectiveDuration) * 100);
            const widthPct = Math.max(
              1.2,
              ((ped.end_sec - ped.start_sec) / effectiveDuration) * 100
            );
            return (
              <div
                key={idx}
                title={`延音踏板 ${ped.start_sec.toFixed(2)}s - ${ped.end_sec.toFixed(2)}s`}
                className="absolute top-0 bottom-0 rounded-full"
                style={{
                  left: `${leftPct}%`,
                  width: `${Math.min(100 - leftPct, widthPct)}%`,
                  backgroundColor: "rgba(44, 94, 79, 0.38)",
                  border: "1px solid rgba(44, 94, 79, 0.65)",
                }}
              />
            );
          })}
        </div>

        {/* Playhead Vertical Line */}
        <div
          className="absolute top-0 bottom-0 w-0.5 pointer-events-none"
          style={{
            left: `${playheadPct}%`,
            backgroundColor: "var(--accent-primary)",
          }}
        />
      </div>
    </section>
  );
};
