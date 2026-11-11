import React, { useEffect, useMemo, useRef } from "react";
import WaveSurfer from "wavesurfer.js";
import type { NoteMetadata, PedalInterval, TimeMapPoint } from "../types/api";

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

  // Manage real Wavesurfer v7 instance when an audio blob is loaded
  useEffect(() => {
    const el = wsContainerRef.current;
    if (!el || !audioBlobUrl) {
      if (wsRef.current) {
        wsRef.current.destroy();
        wsRef.current = null;
      }
      onWavesurferReady(null);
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
      onWavesurferReady(ws);
    });
    ws.on("timeupdate", (t: number) => {
      onAudioTimeUpdate(t);
    });
    ws.on("finish", () => {
      onAudioFinish();
    });
    ws.on("interaction", (newTime: number) => {
      onSeekSec(newTime);
    });

    wsRef.current = ws;
    return () => {
      ws.destroy();
      wsRef.current = null;
      onWavesurferReady(null);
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

  // Compute measure markers & review badges along timeline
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

    const markers: { measure: number; leftPct: number; badge?: number }[] = [];
    const maxM = Math.min(Math.max(1, totalMeasures), 32);
    for (let m = 1; m <= maxM; m++) {
      const sec = firstSecByMeasure.get(m) ?? ((m - 1) / maxM) * effectiveDuration;
      const leftPct = Math.min(96, Math.max(0, (sec / effectiveDuration) * 100));
      markers.push({
        measure: m,
        leftPct,
        badge: reviewIdxByMeasure.get(m),
      });
    }
    return markers;
  }, [timeMap, notesMetadata, totalMeasures, effectiveDuration]);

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

      {/* Measure Marker Row */}
      <div className="relative h-4 text-[10px] mono-num">
        {measureMarkers.map((mk) => (
          <button
            key={mk.measure}
            type="button"
            onClick={() => onJumpMeasure(mk.measure)}
            style={{
              left: `${mk.leftPct}%`,
              color: mk.badge ? "var(--accent-amber)" : "var(--ink-muted)",
            }}
            className="absolute top-0 -translate-x-1/2 hover:underline whitespace-nowrap font-medium"
          >
            m.{mk.measure}
            {mk.badge ? ` (#${mk.badge})` : ""}
          </button>
        ))}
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
