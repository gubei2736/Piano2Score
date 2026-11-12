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
  onSeekSec: (sec: number) => void;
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
  onSeekSec,
  onWavesurferReady,
  onAudioTimeUpdate,
  onAudioFinish,
}) => {
  const wsContainerRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<WaveSurfer | null>(null);
  const trackStripRef = useRef<HTMLDivElement | null>(null);

  const isPlayingRef = useRef<boolean>(isPlaying);
  const playbackRateRef = useRef<number>(playbackRate);
  const audioMutedRef = useRef<boolean>(audioMuted);
  const currentSecRef = useRef<number>(currentSec);
  isPlayingRef.current = isPlaying;
  playbackRateRef.current = playbackRate;
  audioMutedRef.current = audioMuted;
  currentSecRef.current = currentSec;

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
      interact: false,
      normalize: true,
    });

    ws.on("ready", () => {
      ws.setPlaybackRate(playbackRateRef.current);
      ws.setMuted(audioMutedRef.current);
      const wsDur = ws.getDuration();
      if (currentSecRef.current > 0 && Number.isFinite(wsDur) && wsDur > 0.1) {
        ws.setTime(Math.min(currentSecRef.current, Math.max(0, wsDur - 0.05)));
      }
      callbacksRef.current.onWavesurferReady(ws);
      if (isPlayingRef.current && !ws.isPlaying()) {
        ws.play().catch(() => {});
      }
    });
    ws.on("timeupdate", (t: number) => {
      callbacksRef.current.onAudioTimeUpdate(t);
    });
    ws.on("finish", () => {
      callbacksRef.current.onAudioFinish();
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
    if (isPlaying) {
      if (!ws.isPlaying()) {
        ws.play().catch(() => {});
      }
    } else {
      ws.pause();
      const media = ws.getMediaElement?.();
      if (media && !media.paused) {
        media.pause();
      }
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
    const ws = wsRef.current;
    const wsDur = ws?.getDuration();
    const seekDur =
      ws && typeof wsDur === "number" && Number.isFinite(wsDur) && wsDur > 0.1
        ? wsDur
        : effectiveDuration;
    const maxPlayable = Math.max(0, seekDur - 0.05);
    const targetSec = Math.min(ratio * seekDur, maxPlayable);
    callbacksRef.current.onSeekSec(targetSec);
    if (ws && isPlayingRef.current && !ws.isPlaying()) {
      ws.play().catch(() => {});
    }
  };

  return (
    <section
      className="no-print h-24 px-5 py-2.5 border-t flex flex-col justify-between shrink-0 select-none"
      style={{
        backgroundColor: "var(--bg-panel)",
        borderColor: "var(--border-subtle)",
      }}
    >
      {/* Top Caption Row */}
      <div className="flex items-center justify-between text-[11px]">
        <span style={{ color: "var(--ink-muted)" }}>
          原曲声波与踏板对照轨 (点击波纹可定位播放进度)
        </span>
        <span style={{ color: "var(--ink-muted)" }}>
          底部翡翠绿条 = 延音踏板区间（已自动切齐粘连音尾）
        </span>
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
