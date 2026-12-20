import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Midi } from "@tonejs/midi";
import { Check, Download, FileAudio, FileMusic, FileText, Loader2, RotateCcw, Settings2, Trash2, Upload, X } from "lucide-react";
import * as Tone from "tone";
import type WaveSurfer from "wavesurfer.js";
import { AudioSyncStrip } from "./components/AudioSyncStrip";
import { MidiWaterfallCanvas } from "./components/MidiWaterfallCanvas";
import { QuickFixSidebar } from "./components/QuickFixSidebar";
import { RuntimeSetupModal } from "./components/RuntimeSetupModal";
import { SheetCanvas } from "./components/SheetCanvas";
import { TopPlayerBar } from "./components/TopPlayerBar";
import {
  WorkspaceSidebar,
  type StagedDraftItem,
  type WorkspaceTrackItem,
} from "./components/WorkspaceSidebar";
import { DEMO_JOB_RESULT, DEMO_MUSICXML, DEMO_SIMPLIFIED_MUSICXML } from "./demo/sampleScore";
import type { RuntimeStatus } from "./types/global";
import type {
  BackendConfig,
  ExportFormat,
  JobCreateResponse,
  JobProgressEvent,
  JobResultResponse,
  ListeningChannel,
  NoteMetadata,
  NotePatch,
  QuantizeGrid,
  RequantizeRequest,
  RequantizeResponse,
  SimplicityMode,
  WorkbenchViewMode,
} from "./types/api";
import { preparePaginatedPrintRoot } from "./utils/musicXmlPagination";
import { computeSustainedAudioDurations, getMeasureSecRange, secToMeasureBeat } from "./utils/timeMap";

type ViewStage = "import" | "transcribing" | "workbench";

interface TrackState {
  id: string;
  title: string;
  result: JobResultResponse;
  audioBlobUrl: string | null;
  isDemo: boolean;
  patchesById: Record<string, NotePatch>;
}

interface StagedDraftRecord {
  id: string;
  title: string;
  updatedAt: number;
  isDemo: boolean;
  result: JobResultResponse;
  patchesById: Record<string, NotePatch>;
}

const STAGED_STORAGE_KEY = "p2s_staged_drafts_v1";

// Sparse acoustic Salamander Grand Piano V3 sample map bundled under public/piano/
const PIANO_SAMPLE_URLS: Record<string, string> = {
  A0: "A0.mp3",
  C1: "C1.mp3",
  "D#1": "Ds1.mp3",
  "F#1": "Fs1.mp3",
  A1: "A1.mp3",
  C2: "C2.mp3",
  "D#2": "Ds2.mp3",
  "F#2": "Fs2.mp3",
  A2: "A2.mp3",
  C3: "C3.mp3",
  "D#3": "Ds3.mp3",
  "F#3": "Fs3.mp3",
  A3: "A3.mp3",
  C4: "C4.mp3",
  "D#4": "Ds4.mp3",
  "F#4": "Fs4.mp3",
  A4: "A4.mp3",
  C5: "C5.mp3",
  "D#5": "Ds5.mp3",
  "F#5": "Fs5.mp3",
  A5: "A5.mp3",
  C6: "C6.mp3",
  "D#6": "Ds6.mp3",
  "F#6": "Fs6.mp3",
  A6: "A6.mp3",
  C7: "C7.mp3",
  "D#7": "Ds7.mp3",
  "F#7": "Fs7.mp3",
  A7: "A7.mp3",
  C8: "C8.mp3",
};

function loadLocalStagedDrafts(): Record<string, StagedDraftRecord> {
  try {
    const raw = window.localStorage.getItem(STAGED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, StagedDraftRecord>;
    }
  } catch {
    // ignore corrupt local draft cache
  }
  return {};
}

function persistLocalStagedDrafts(drafts: Record<string, StagedDraftRecord>): void {
  try {
    window.localStorage.setItem(STAGED_STORAGE_KEY, JSON.stringify(drafts));
  } catch {
    // ignore storage quota errors
  }
}

export function App(): React.ReactElement {
  const [backendConfig, setBackendConfig] = useState<BackendConfig | null>(null);
  const [viewStage, setViewStage] = useState<ViewStage>("import");
  const [tracks, setTracks] = useState<Record<string, TrackState>>({});
  const [trackOrder, setTrackOrder] = useState<string[]>([]);
  const [activeTrackId, setActiveTrackId] = useState<string>("");
  const [stagedDraftsMap, setStagedDraftsMap] = useState<Record<string, StagedDraftRecord>>(() =>
    loadLocalStagedDrafts()
  );

  // SSE transcription state
  const [progressInfo, setProgressInfo] = useState<JobProgressEvent>({
    stage: "queued",
    percent: 0,
    message: "正在初始化转录任务...",
  });
  const [importError, setImportError] = useState<string | null>(null);
  const [quantizeGrid, setQuantizeGrid] = useState<QuantizeGrid>("1/16");
  const [importSimplicity, setImportSimplicity] = useState<SimplicityMode>("standard");
  const [enablePedalClean, setEnablePedalClean] = useState<boolean>(true);
  const [manualAudioPath, setManualAudioPath] = useState<string>("");

  // Modals & theme
  const [showImportModal, setShowImportModal] = useState<boolean>(false);
  const [showExportModal, setShowExportModal] = useState<boolean>(false);
  const [showRuntimeSetupModal, setShowRuntimeSetupModal] = useState<boolean>(false);
  const [runtimeStatus, setRuntimeStatus] = useState<RuntimeStatus | null>(null);
  const [exportFormat, setExportFormat] = useState<ExportFormat>("pdf");
  const [isDark, setIsDark] = useState<boolean>(false);
  const [forceLightPaper, setForceLightPaper] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isRequantizing, setIsRequantizing] = useState<boolean>(false);

  // Playback state
  const [viewMode, setViewMode] = useState<WorkbenchViewMode>("sheet");
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  const [currentSec, setCurrentSec] = useState<number>(0);
  const [channel, setChannel] = useState<ListeningChannel>("both");
  const [selectedNote, setSelectedNote] = useState<NoteMetadata | null>(null);

  const wsRef = useRef<WaveSurfer | null>(null);
  const samplerRef = useRef<Tone.Sampler | null>(null);
  const samplerLoadedRef = useRef<boolean>(false);
  const samplerInitPromiseRef = useRef<Promise<Tone.Sampler> | null>(null);
  const fallbackSynthRef = useRef<Tone.PolySynth | null>(null);
  const scoreAudioBusRef = useRef<Tone.ToneAudioNode | null>(null);
  const playheadSecRef = useRef<number>(0);
  const lastSynthSecRef = useRef<number>(-0.02);
  const playedNotesRef = useRef<Set<string>>(new Set());
  const heldAuditionMidiRef = useRef<Set<number>>(new Set());
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);
  const isPlayingRef = useRef<boolean>(false);
  isPlayingRef.current = isPlaying;
  const tracksRef = useRef<Record<string, TrackState>>(tracks);
  tracksRef.current = tracks;
  const activeTrackIdRef = useRef<string>(activeTrackId);
  activeTrackIdRef.current = activeTrackId;
  const lastHandledRevisionRef = useRef<Record<string, number>>({});

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 3200);
  }, []);

  // Obtain runtime status & dynamic sidecar port + token via Electron preload & hydrate staged drafts
  useEffect(() => {
    let mounted = true;
    const initDesktopBackend = async () => {
      if (!window.piano2score) return;
      if (window.piano2score.getRuntimeStatus) {
        try {
          const st = await window.piano2score.getRuntimeStatus();
          if (!mounted) return;
          setRuntimeStatus(st);
          if (!st.ready) {
            return;
          }
        } catch {
          // fall through to getBackendConfig
        }
      }
      try {
        const cfg = await window.piano2score.getBackendConfig();
        if (!mounted) return;
        setBackendConfig(cfg);
        try {
          const resp = await fetch(`${cfg.baseUrl}/api/v1/staged`, {
            headers: { "X-P2S-Token": cfg.token },
          });
          if (!resp.ok || !mounted) return;
          const payload = (await resp.json()) as {
            items?: Array<{
              job_id?: string;
              title?: string;
              staged_at?: number;
              result?: JobResultResponse;
              patches_by_id?: Record<string, NotePatch>;
            }>;
          };
          const list = Array.isArray(payload?.items) ? payload.items : [];
          if (list.length > 0) {
            setStagedDraftsMap((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const item of list) {
                if (item?.job_id && item?.result && !next[item.job_id]) {
                  next[item.job_id] = {
                    id: item.job_id,
                    title: item.title || item.result.audio_filename || item.job_id,
                    updatedAt:
                      typeof item.staged_at === "number" ? Math.round(item.staged_at * 1000) : Date.now(),
                    isDemo: false,
                    result: item.result,
                    patchesById: item.patches_by_id || {},
                  };
                  changed = true;
                }
              }
              if (changed) persistLocalStagedDrafts(next);
              return changed ? next : prev;
            });
          }
        } catch {
          // ignore transient sidecar sync error
        }
      } catch (err) {
        console.error("Failed to fetch backend config:", err);
      }
    };
    void initDesktopBackend();
    return () => {
      mounted = false;
    };
  }, []);

  // Apply dark mode class on root container and sync Electron window chrome
  useEffect(() => {
    document.documentElement.classList.toggle("theme-dark", isDark);
    window.piano2score?.setTheme?.(isDark).catch(() => {});
  }, [isDark]);

  // Live SSE sync when external Agents or tools modify persisted job reviews/settings
  useEffect(() => {
    if (!backendConfig) return;
    const url = `${backendConfig.baseUrl}/api/v1/agent/events?token=${encodeURIComponent(backendConfig.token)}`;
    const es = new EventSource(url);

    const onJobUpdated = async (rawEv: Event) => {
      const ev = rawEv as MessageEvent;
      try {
        const info = JSON.parse(ev.data) as {
          job_id?: string;
          revision?: number;
          source?: string;
          resolved_count?: number;
        };
        const jobId = info.job_id;
        if (!jobId) return;
        const rev = typeof info.revision === "number" ? info.revision : 0;
        const seenRev = lastHandledRevisionRef.current[jobId] ?? 0;
        if (rev > 0 && rev <= seenRev) return;

        const resp = await fetch(`${backendConfig.baseUrl}/api/v1/jobs/${jobId}/result`, {
          headers: { "X-P2S-Token": backendConfig.token },
        });
        if (!resp.ok) return;
        const freshResult = (await resp.json()) as JobResultResponse;
        lastHandledRevisionRef.current[jobId] = freshResult.revision ?? rev;

        const hadInTracks = Boolean(tracksRef.current[jobId]);
        if (hadInTracks) {
          setTracks((prev) => {
            const existing = prev[jobId];
            if (!existing) return prev;
            return {
              ...prev,
              [jobId]: {
                ...existing,
                result: freshResult,
                patchesById: freshResult.patches_by_id || existing.patchesById,
              },
            };
          });
        }

        setStagedDraftsMap((prev) => {
          const draft = prev[jobId];
          if (!draft) return prev;
          const next = {
            ...prev,
            [jobId]: {
              ...draft,
              updatedAt: Date.now(),
              result: freshResult,
              patchesById: freshResult.patches_by_id || draft.patchesById,
            },
          };
          persistLocalStagedDrafts(next);
          return next;
        });

        if (activeTrackIdRef.current === jobId) {
          setSelectedNote((prevNote) => {
            if (!prevNote) return prevNote;
            const refreshed = freshResult.notes_metadata.find((n) => n.id === prevNote.id) || null;
            return refreshed && !refreshed.deleted ? refreshed : null;
          });
        }

        if (hadInTracks && info.source === "agent_resolve") {
          const countTxt =
            typeof info.resolved_count === "number" ? `（已处理 ${info.resolved_count} 个音符）` : "";
          showToast(`外部 Agent 已完成校对${countTxt}，谱面已实时同步`);
        }
      } catch {
        // ignore transient SSE refresh failures
      }
    };

    es.addEventListener("job_updated", onJobUpdated);
    return () => {
      es.removeEventListener("job_updated", onJobUpdated);
      es.close();
    };
  }, [backendConfig, showToast]);

  const activeTrack = activeTrackId ? tracks[activeTrackId] : undefined;
  const activeResult = activeTrack?.result;

  const tempoMultiplier = useMemo(() => {
    if (!activeResult) return 1.0;
    const base = activeResult.base_bpm || activeResult.average_bpm || 0;
    const target = activeResult.average_bpm || 0;
    if (base <= 1 || target <= 1) return 1.0;
    return Math.max(0.25, Math.min(4.0, target / base));
  }, [activeResult?.average_bpm, activeResult?.base_bpm]);

  const effectivePlaybackRate = useMemo(
    () => Math.max(0.25, Math.min(4.0, playbackRate * tempoMultiplier)),
    [playbackRate, tempoMultiplier]
  );

  const sidebarTracks: WorkspaceTrackItem[] = useMemo(
    () =>
      trackOrder
        .map((id) => tracks[id])
        .filter(Boolean)
        .map((t) => ({
          id: t.id,
          title: t.result.audio_filename || t.title,
          isDemo: t.isDemo,
          isStaged: Boolean(stagedDraftsMap[t.id]),
        })),
    [trackOrder, tracks, stagedDraftsMap]
  );

  const stagedDraftItems: StagedDraftItem[] = useMemo(
    () =>
      Object.values(stagedDraftsMap)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((d) => ({
          id: d.id,
          title: d.title,
          detectedKey: d.result.detected_key,
          detectedTimeSignature: d.result.detected_time_signature,
          updatedAt: d.updatedAt,
        })),
    [stagedDraftsMap]
  );

  const totalMeasures = useMemo(() => {
    if (!activeResult) return 1;
    let maxM = 1;
    for (const pt of activeResult.time_map) {
      if (pt.measure > maxM) maxM = pt.measure;
    }
    for (const n of activeResult.notes_metadata) {
      if (!n.deleted && n.measure > maxM) maxM = n.measure;
    }
    return maxM;
  }, [activeResult]);

  const activePosition = useMemo(() => {
    if (!activeResult) return { measure: 1, beat: 1, ql: 0 };
    return secToMeasureBeat(currentSec, activeResult.time_map);
  }, [activeResult, currentSec]);

  const activeBarQl = useMemo(() => {
    const ts = activeResult?.detected_time_signature || "4/4";
    const parts = ts.split("/");
    const num = Number(parts[0]) || 4;
    const den = Number(parts[1]) || 4;
    return num * (4.0 / den);
  }, [activeResult?.detected_time_signature]);

  const effectiveDurationSec = useMemo(() => {
    if (!activeResult) return 16.0;
    if (activeResult.duration_sec && activeResult.duration_sec > 0.1) {
      return activeResult.duration_sec;
    }
    const lastMap = activeResult.time_map[activeResult.time_map.length - 1];
    return Math.max(4.0, (lastMap?.sec ?? 15.0) + 1.5);
  }, [activeResult]);

  const releaseAllScoreAudio = useCallback(() => {
    samplerRef.current?.releaseAll?.();
    fallbackSynthRef.current?.releaseAll?.();
  }, []);

  const sustainedAudioDurationMap = useMemo(() => {
    if (!activeResult) return new Map<string, number>();
    return computeSustainedAudioDurations(
      activeResult.notes_metadata,
      activeResult.pedal_intervals || [],
      activeResult.average_bpm || 80
    );
  }, [activeResult]);

  const ensureScoreAudioBus = useCallback((): Tone.ToneAudioNode => {
    if (scoreAudioBusRef.current) {
      return scoreAudioBusRef.current;
    }
    const compressor = new Tone.Compressor({
      threshold: -14,
      ratio: 2.8,
      attack: 0.005,
      release: 0.2,
    }).toDestination();
    const reverb = new Tone.Reverb({
      decay: 2.2,
      preDelay: 0.015,
      wet: 0.26,
    }).connect(compressor);
    scoreAudioBusRef.current = reverb;
    return reverb;
  }, []);

  const ensureSamplerInstance = useCallback((): Promise<Tone.Sampler> => {
    if (samplerRef.current && samplerLoadedRef.current) {
      return Promise.resolve(samplerRef.current);
    }
    if (samplerInitPromiseRef.current) {
      return samplerInitPromiseRef.current;
    }

    const promise = new Promise<Tone.Sampler>((resolve) => {
      let settled = false;
      const done = (instance: Tone.Sampler, markLoaded: boolean) => {
        if (markLoaded) {
          samplerLoadedRef.current = true;
        }
        if (settled) return;
        settled = true;
        resolve(instance);
      };

      const bus = ensureScoreAudioBus();
      const sampler = new Tone.Sampler({
        urls: PIANO_SAMPLE_URLS,
        baseUrl: "./piano/",
        release: 0.68,
        attack: 0,
        onload: () => done(sampler, true),
        onerror: (err) => {
          console.warn("Salamander piano sample decode warning:", err);
          done(sampler, false);
        },
      }).connect(bus);
      sampler.volume.value = -2;
      samplerRef.current = sampler;

      // Failsafe so slow decode never permanently hangs awaiting UI (without falsely claiming buffers are loaded)
      window.setTimeout(() => done(sampler, Boolean(sampler.loaded)), 4000);
    });

    samplerInitPromiseRef.current = promise;
    return promise;
  }, [ensureScoreAudioBus]);

  // Pre-warm Salamander piano samples when entering the workbench
  useEffect(() => {
    if (viewStage === "workbench" && !samplerInitPromiseRef.current) {
      void ensureSamplerInstance();
    }
  }, [viewStage, ensureSamplerInstance]);

  const ensureToneReady = useCallback(async () => {
    if (Tone.getContext().state !== "running") {
      await Tone.start().catch(() => {});
    }
    await ensureSamplerInstance();
  }, [ensureSamplerInstance]);

  const getLivePlaybackSec = useCallback(() => {
    if (activeTrack?.audioBlobUrl && wsRef.current) {
      return wsRef.current.getCurrentTime();
    }
    return playheadSecRef.current;
  }, [activeTrack?.audioBlobUrl]);

  const ensureFallbackSynth = useCallback((): Tone.PolySynth => {
    if (fallbackSynthRef.current) {
      return fallbackSynthRef.current;
    }
    const bus = ensureScoreAudioBus();
    const synth = new Tone.PolySynth({
      voice: Tone.Synth,
      maxPolyphony: 48,
      options: {
        oscillator: { type: "triangle" },
        envelope: { attack: 0.008, decay: 0.35, sustain: 0.25, release: 0.65 },
      },
    }).connect(bus);
    synth.volume.value = -7;
    fallbackSynthRef.current = synth;
    return synth;
  }, [ensureScoreAudioBus]);

  const handleAuditionMidi = useCallback(
    (midi: number, durSec = 0.5) => {
      void ensureToneReady().then(() => {
        const noteName = Tone.Frequency(midi, "midi").toNote();
        const samplerReady = Boolean(samplerRef.current && samplerRef.current.loaded);
        try {
          if (samplerReady && samplerRef.current) {
            samplerRef.current.triggerAttackRelease(noteName, durSec, Tone.now(), 0.78);
          } else {
            const synth = ensureFallbackSynth();
            synth.triggerAttackRelease(Tone.Frequency(midi, "midi").toFrequency(), durSec, Tone.now(), 0.78);
          }
        } catch {
          // ignore transient voice limits
        }
      });
    },
    [ensureToneReady, ensureFallbackSynth]
  );

  const handleAuditionNoteStart = useCallback(
    (midi: number, velocity = 0.8) => {
      heldAuditionMidiRef.current.add(midi);
      const fireAttack = () => {
        if (!heldAuditionMidiRef.current.has(midi)) return;
        const noteName = Tone.Frequency(midi, "midi").toNote();
        const samplerReady = Boolean(samplerRef.current && samplerRef.current.loaded);
        try {
          if (samplerReady && samplerRef.current) {
            samplerRef.current.triggerAttack(noteName, Tone.now(), velocity);
          } else {
            const synth = ensureFallbackSynth();
            synth.triggerAttack(Tone.Frequency(midi, "midi").toFrequency(), Tone.now(), velocity);
          }
        } catch {
          // ignore transient voice limits
        }
      };

      if (Tone.getContext().state === "running" && (samplerRef.current?.loaded || fallbackSynthRef.current)) {
        fireAttack();
      } else {
        void ensureToneReady().then(fireAttack);
      }
    },
    [ensureToneReady, ensureFallbackSynth]
  );

  const handleAuditionNoteStop = useCallback((midi: number) => {
    heldAuditionMidiRef.current.delete(midi);
    const noteName = Tone.Frequency(midi, "midi").toNote();
    const freq = Tone.Frequency(midi, "midi").toFrequency();
    try {
      if (samplerRef.current && samplerRef.current.loaded) {
        samplerRef.current.triggerRelease(noteName, Tone.now());
      }
      fallbackSynthRef.current?.triggerRelease(freq, Tone.now());
    } catch {
      // ignore release race
    }
  }, []);

  // Trigger open-source Salamander Grand Piano samples between [prevSec, nextSec]
  const triggerScoreAudioWindow = useCallback(
    (prevSec: number, nextSec: number) => {
      if (!activeResult || channel === "audio_only") return;
      if (nextSec <= prevSec || nextSec - prevSec > 1.5) return;

      if (!samplerRef.current) {
        void ensureSamplerInstance();
      }
      if (Tone.getContext().state !== "running") {
        void Tone.start().catch(() => {});
      }

      const samplerReady = Boolean(samplerRef.current && samplerRef.current.loaded);
      const fallbackSynth = samplerReady ? fallbackSynthRef.current : ensureFallbackSynth();

      const baseBpm = Math.max(20, activeResult.base_bpm || activeResult.average_bpm || 80);
      const secPerQl = 60.0 / (baseBpm * effectivePlaybackRate);

      for (const n of activeResult.notes_metadata) {
        if (n.deleted || playedNotesRef.current.has(n.id)) continue;
        if (n.onset_sec >= prevSec - 0.002 && n.onset_sec <= nextSec) {
          playedNotesRef.current.add(n.id);
          const sustainedAudioSec = sustainedAudioDurationMap.get(n.id);
          const durSec = sustainedAudioSec !== undefined
            ? Math.max(0.12, Math.min(10.0, sustainedAudioSec / effectivePlaybackRate))
            : Math.max(0.12, Math.min(3.2, (n.duration_ql || 0.5) * secPerQl));
          const velocity = n.is_grace ? 0.55 : 0.85;
          try {
            if (samplerReady && samplerRef.current) {
              const noteName = Tone.Frequency(n.midi, "midi").toNote();
              samplerRef.current.triggerAttackRelease(noteName, durSec, undefined, velocity);
            } else if (fallbackSynth) {
              const freq = Tone.Frequency(n.midi, "midi").toFrequency();
              fallbackSynth.triggerAttackRelease(freq, durSec, undefined, velocity);
            }
          } catch {
            // ignore transient voice limits
          }
        }
      }
    },
    [activeResult, channel, effectivePlaybackRate, ensureSamplerInstance, ensureFallbackSynth, sustainedAudioDurationMap]
  );

  // Unified 60fps playback loop: polls WaveSurfer for real audio OR advances clock in demo mode
  useEffect(() => {
    if (!isPlaying || !activeResult) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      releaseAllScoreAudio();
      return;
    }

    lastFrameTimeRef.current = performance.now();
    playheadSecRef.current = currentSec;
    lastSynthSecRef.current = Math.max(-0.02, currentSec - 0.015);

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastFrameTimeRef.current) / 1000.0));
      lastFrameTimeRef.current = now;

      if (activeTrack?.audioBlobUrl && wsRef.current) {
        const mediaEl = wsRef.current.getMediaElement?.();
        if (mediaEl?.seeking) {
          rafRef.current = requestAnimationFrame(tick);
          return;
        }
        const wsSec = wsRef.current.getCurrentTime();
        const prev = lastSynthSecRef.current;
        if (wsSec > prev + 0.0005) {
          lastSynthSecRef.current = wsSec;
          playheadSecRef.current = wsSec;
          triggerScoreAudioWindow(prev, wsSec);
          setCurrentSec(wsSec);
        }
      } else {
        const prev = lastSynthSecRef.current;
        const next = playheadSecRef.current + dt * effectivePlaybackRate;
        playheadSecRef.current = next;
        lastSynthSecRef.current = next;
        triggerScoreAudioWindow(prev, next);
        if (next >= effectiveDurationSec) {
          playheadSecRef.current = 0;
          lastSynthSecRef.current = -0.02;
          playedNotesRef.current.clear();
          setIsPlaying(false);
          setCurrentSec(0);
          return;
        }
        setCurrentSec(next);
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPlaying, activeTrack?.audioBlobUrl, activeResult, effectivePlaybackRate, effectiveDurationSec, triggerScoreAudioWindow]);

  const [isDragOverDropzone, setIsDragOverDropzone] = useState(false);

  // Prevent Electron/Chromium from navigating to a dropped file if dropped outside active zones.
  useEffect(() => {
    const preventWindowDrop = (e: DragEvent) => {
      e.preventDefault();
    };
    window.addEventListener("dragover", preventWindowDrop);
    window.addEventListener("drop", preventWindowDrop);
    return () => {
      window.removeEventListener("dragover", preventWindowDrop);
      window.removeEventListener("drop", preventWindowDrop);
    };
  }, []);

  const handleAudioTimeUpdate = useCallback(
    (sec: number) => {
      if (!isPlayingRef.current) return;
      if (wsRef.current?.getMediaElement?.()?.seeking) return;
      const prev = lastSynthSecRef.current;
      playheadSecRef.current = sec;
      if (sec > prev) {
        lastSynthSecRef.current = sec;
        triggerScoreAudioWindow(prev, sec);
      }
      setCurrentSec(sec);
    },
    [triggerScoreAudioWindow]
  );

  const handleTogglePlay = () => {
    const nextPlaying = !isPlayingRef.current;
    if (!nextPlaying) {
      isPlayingRef.current = false;
      setIsPlaying(false);
      releaseAllScoreAudio();
      const ws = wsRef.current;
      if (ws) {
        ws.pause();
        const media = ws.getMediaElement?.();
        if (media && !media.paused) {
          media.pause();
        }
      }
      return;
    }

    isPlayingRef.current = true;
    playedNotesRef.current.clear();

    const ws = wsRef.current;
    let startSec = playheadSecRef.current;
    if (activeTrack?.audioBlobUrl && ws) {
      const wsDur = ws.getDuration();
      const wsCurr = ws.getCurrentTime();
      if (Number.isFinite(wsDur) && wsDur > 0.1 && wsCurr >= wsDur - 0.15) {
        ws.setTime(0);
        startSec = 0;
        playheadSecRef.current = 0;
        setCurrentSec(0);
      } else if (Number.isFinite(wsCurr)) {
        startSec = wsCurr;
        playheadSecRef.current = wsCurr;
      }
      ws.setMuted(channel === "score_only");
      ws.setPlaybackRate(effectivePlaybackRate);
      if (!ws.isPlaying()) {
        ws.play().catch(() => {});
      }
    } else if (startSec >= effectiveDurationSec - 0.15) {
      startSec = 0;
      playheadSecRef.current = 0;
      setCurrentSec(0);
    }

    lastSynthSecRef.current = Math.max(-0.02, startSec - 0.015);
    if (channel !== "audio_only") {
      void ensureToneReady();
    }
    setIsPlaying(true);
  };

  const handleChangeChannel = useCallback(
    (nextChannel: ListeningChannel) => {
      setChannel(nextChannel);
      if (nextChannel === "audio_only") {
        releaseAllScoreAudio();
      } else {
        void ensureToneReady();
        playedNotesRef.current.clear();
        lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
      }
    },
    [ensureToneReady, releaseAllScoreAudio]
  );

  const handleSeekSec = useCallback(
    (sec: number) => {
      const clamped = Math.max(0, Math.min(sec, Math.max(0.1, effectiveDurationSec)));
      playheadSecRef.current = clamped;
      lastSynthSecRef.current = Math.max(-0.02, clamped - 0.015);
      playedNotesRef.current.clear();
      releaseAllScoreAudio();
      setCurrentSec(clamped);
      const ws = wsRef.current;
      if (ws) {
        const wsDur = ws.getDuration();
        const safeTarget =
          typeof wsDur === "number" && Number.isFinite(wsDur) && wsDur > 0.1
            ? Math.min(clamped, Math.max(0, wsDur - 0.05))
            : clamped;
        ws.setTime(safeTarget);
        if (isPlayingRef.current && !ws.isPlaying()) {
          ws.play().catch(() => {});
        }
      }
    },
    [effectiveDurationSec, releaseAllScoreAudio]
  );

  const handleJumpMeasure = useCallback(
    (measure: number) => {
      if (!activeResult) return;
      const range = getMeasureSecRange(measure, activeResult.time_map, activeBarQl);
      if (range) {
        handleSeekSec(range.startSec);
      }
    },
    [activeResult, activeBarQl, handleSeekSec]
  );

  const handleSelectTrack = useCallback(
    (id: string) => {
      setActiveTrackId(id);
      setIsPlaying(false);
      playheadSecRef.current = 0;
      lastSynthSecRef.current = -0.02;
      playedNotesRef.current.clear();
      releaseAllScoreAudio();
      setCurrentSec(0);
      setSelectedNote(null);
      setViewStage("workbench");
    },
    [releaseAllScoreAudio]
  );

  const syncStagedDraft = useCallback(
    (id: string, title: string, result: JobResultResponse, patchesById: Record<string, NotePatch>, isDemo: boolean) => {
      setStagedDraftsMap((prev) => {
        const next: Record<string, StagedDraftRecord> = {
          ...prev,
          [id]: {
            id,
            title,
            updatedAt: Date.now(),
            isDemo,
            result,
            patchesById,
          },
        };
        persistLocalStagedDrafts(next);
        return next;
      });
    },
    []
  );

  const resolveBackendCfg = useCallback(async (): Promise<BackendConfig | null> => {
    if (backendConfig) return backendConfig;
    if (window.piano2score) {
      try {
        const cfg = await window.piano2score.getBackendConfig();
        setBackendConfig(cfg);
        return cfg;
      } catch {
        return null;
      }
    }
    return null;
  }, [backendConfig]);

  const handleStageTrack = useCallback(
    (trackId: string) => {
      const target = tracks[trackId];
      if (!target) return;
      const title = target.result.audio_filename || target.title || trackId;
      syncStagedDraft(trackId, title, target.result, target.patchesById, target.isDemo);
      if (!target.isDemo) {
        void resolveBackendCfg().then((cfg) => {
          if (!cfg) return;
          return fetch(`${cfg.baseUrl}/api/v1/jobs/${trackId}/stage`, {
            method: "POST",
            headers: { "X-P2S-Token": cfg.token },
          }).catch(() => {});
        });
      }
      showToast(`已暂存《${title}》，可随时继续编辑`);
    },
    [tracks, syncStagedDraft, resolveBackendCfg, showToast]
  );

  const handleDeleteTrack = useCallback(
    async (trackId: string) => {
      const target = tracks[trackId];
      if (!target) return;
      const title = target.result.audio_filename || target.title || trackId;
      if (target.audioBlobUrl) {
        URL.revokeObjectURL(target.audioBlobUrl);
      }

      const remainingIds = trackOrder.filter((id) => id !== trackId);
      setTracks((prev) => {
        const next = { ...prev };
        delete next[trackId];
        return next;
      });
      setTrackOrder(remainingIds);

      setStagedDraftsMap((prev) => {
        if (!prev[trackId]) return prev;
        const next = { ...prev };
        delete next[trackId];
        persistLocalStagedDrafts(next);
        return next;
      });

      if (activeTrackId === trackId) {
        setIsPlaying(false);
        playheadSecRef.current = 0;
        lastSynthSecRef.current = -0.02;
        playedNotesRef.current.clear();
        releaseAllScoreAudio();
        setCurrentSec(0);
        setSelectedNote(null);

        if (remainingIds.length > 0) {
          setActiveTrackId(remainingIds[0]);
          setViewStage("workbench");
        } else {
          setActiveTrackId("");
          setViewStage("import");
        }
      }

      if (!target.isDemo) {
        const cfg = await resolveBackendCfg();
        if (cfg) {
          await fetch(`${cfg.baseUrl}/api/v1/jobs/${trackId}`, {
            method: "DELETE",
            headers: { "X-P2S-Token": cfg.token },
          }).catch(() => {});
        }
      }
      showToast(`已删除曲目《${title}》`);
    },
    [tracks, trackOrder, activeTrackId, resolveBackendCfg, releaseAllScoreAudio, showToast]
  );

  const handleDeleteDraft = useCallback(
    async (draftId: string) => {
      const draft = stagedDraftsMap[draftId];
      setStagedDraftsMap((prev) => {
        if (!prev[draftId]) return prev;
        const next = { ...prev };
        delete next[draftId];
        persistLocalStagedDrafts(next);
        return next;
      });
      if (draft && !draft.isDemo) {
        const cfg = await resolveBackendCfg();
        if (cfg) {
          await fetch(`${cfg.baseUrl}/api/v1/jobs/${draftId}`, {
            method: "DELETE",
            headers: { "X-P2S-Token": cfg.token },
          }).catch(() => {});
        }
      }
      showToast(`已删除暂存曲目《${draft?.title || draftId}》`);
    },
    [stagedDraftsMap, resolveBackendCfg, showToast]
  );

  const handleResumeDraft = useCallback(
    async (draftId: string) => {
      const draft = stagedDraftsMap[draftId];
      if (!draft) return;

      let audioBlobUrl: string | null = tracks[draftId]?.audioBlobUrl ?? null;
      if (!audioBlobUrl && !draft.isDemo && draft.result.audio_url) {
        const cfg = await resolveBackendCfg();
        if (cfg) {
          try {
            const resp = await fetch(`${cfg.baseUrl}${draft.result.audio_url}`, {
              headers: { "X-P2S-Token": cfg.token },
            });
            if (resp.ok) {
              const blob = await resp.blob();
              audioBlobUrl = URL.createObjectURL(blob);
            }
          } catch {
            // Audio sidecar might no longer have original file if cleared; score still restores cleanly
          }
        }
      }

      setTracks((prev) => ({
        ...prev,
        [draft.id]: {
          id: draft.id,
          title: draft.title,
          result: draft.result,
          audioBlobUrl,
          isDemo: draft.isDemo,
          patchesById: draft.patchesById || {},
        },
      }));
      setTrackOrder((prev) => (prev.includes(draft.id) ? prev : [...prev, draft.id]));
      setActiveTrackId(draft.id);
      setIsPlaying(false);
      playheadSecRef.current = 0;
      lastSynthSecRef.current = -0.02;
      playedNotesRef.current.clear();
      releaseAllScoreAudio();
      setCurrentSec(0);
      setSelectedNote(null);
      setShowImportModal(false);
      setViewStage("workbench");
      showToast(`已恢复暂存曲目《${draft.title}》，可继续编辑`);
    },
    [stagedDraftsMap, tracks, resolveBackendCfg, releaseAllScoreAudio, showToast]
  );

  // Load demo workbench score for instant UI preview
  const handleLoadDemo = () => {
    const id = DEMO_JOB_RESULT.job_id;
    setTracks((prev) => ({
      ...prev,
      [id]: {
        id,
        title: DEMO_JOB_RESULT.audio_filename || DEMO_JOB_RESULT.title || "示例曲目",
        result: DEMO_JOB_RESULT,
        audioBlobUrl: null,
        isDemo: true,
        patchesById: {},
      },
    }));
    setTrackOrder((prev) => (prev.includes(id) ? prev : [...prev, id]));
    setActiveTrackId(id);
    playheadSecRef.current = 0;
    lastSynthSecRef.current = -0.02;
    playedNotesRef.current.clear();
    releaseAllScoreAudio();
    setCurrentSec(0);
    setIsPlaying(false);
    setSelectedNote(null);
    setShowImportModal(false);
    setViewStage("workbench");
    showToast("已加载示例曲目《肖邦夜曲 Op.9 No.2》");
  };

  // Start real transcription job against Python FastAPI Sidecar
  const startTranscriptionJob = async (audioPath: string) => {
    setImportError(null);
    let cfg = backendConfig;
    if (!cfg && window.piano2score) {
      if (window.piano2score.getRuntimeStatus) {
        const st = await window.piano2score.getRuntimeStatus().catch(() => null);
        if (st) {
          setRuntimeStatus(st);
          if (!st.ready) {
            setShowRuntimeSetupModal(true);
            setImportError("请先完成离线 Python / PyTorch 推理环境与模型下载后再导入音频。");
            return;
          }
        }
      }
      try {
        cfg = await window.piano2score.getBackendConfig();
        setBackendConfig(cfg);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("RUNTIME_NOT_READY")) {
          setShowRuntimeSetupModal(true);
          setImportError("请先下载离线 Python / PyTorch 推理环境与模型权重。");
          return;
        }
        setImportError(`启动本地推理服务失败：${msg}`);
        return;
      }
    }
    if (!cfg) {
      setImportError("后端推理服务尚未就绪，请先配置本地推理环境或检查 Sidecar 进程。");
      return;
    }

    setShowImportModal(false);
    setViewStage("transcribing");
    setProgressInfo({
      stage: "queued",
      percent: 5,
      message: "正在提交音频转录任务...",
    });

    try {
      const createRes = await fetch(`${cfg.baseUrl}/api/v1/jobs`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-P2S-Token": cfg.token,
        },
        body: JSON.stringify({
          audio_path: audioPath,
          quantize_grid: quantizeGrid,
          simplicity_mode: importSimplicity,
          enable_pedal_clean: enablePedalClean,
        }),
      });
      if (!createRes.ok) {
        const errBody = await createRes.text();
        throw new Error(`创建任务失败 (${createRes.status}): ${errBody}`);
      }
      const { job_id } = (await createRes.json()) as JobCreateResponse;

      await new Promise<void>((resolve, reject) => {
        const es = new EventSource(
          `${cfg!.baseUrl}/api/v1/jobs/${job_id}/events?token=${encodeURIComponent(cfg!.token)}`
        );

        es.addEventListener("progress", (ev: MessageEvent) => {
          const data = JSON.parse(ev.data) as JobProgressEvent;
          setProgressInfo(data);
        });

        es.addEventListener("completed", async () => {
          es.close();
          try {
            const resResp = await fetch(`${cfg!.baseUrl}/api/v1/jobs/${job_id}/result`, {
              headers: { "X-P2S-Token": cfg!.token },
            });
            if (!resResp.ok) {
              throw new Error(`获取乐谱结果失败 (${resResp.status})`);
            }
            const result = (await resResp.json()) as JobResultResponse;

            let blobUrl: string | null = null;
            if (result.audio_url) {
              const audioResp = await fetch(`${cfg!.baseUrl}${result.audio_url}`, {
                headers: { "X-P2S-Token": cfg!.token },
              });
              if (audioResp.ok) {
                const blob = await audioResp.blob();
                blobUrl = URL.createObjectURL(blob);
              }
            }

            setTracks((prev) => ({
              ...prev,
              [job_id]: {
                id: job_id,
                title: result.audio_filename || result.title || job_id,
                result,
                audioBlobUrl: blobUrl,
                isDemo: false,
                patchesById: {},
              },
            }));
            setTrackOrder((prev) => [...prev, job_id]);
            setActiveTrackId(job_id);
            playheadSecRef.current = 0;
            lastSynthSecRef.current = -0.02;
            playedNotesRef.current.clear();
            releaseAllScoreAudio();
            setCurrentSec(0);
            setIsPlaying(false);
            setSelectedNote(null);
            setViewStage("workbench");
            showToast("音频转录完成，可以开始校对五线谱");
            resolve();
          } catch (err) {
            reject(err);
          }
        });

        es.addEventListener("error", (ev: MessageEvent) => {
          es.close();
          if (ev.data) {
            try {
              const payload = JSON.parse(ev.data) as { message?: string };
              reject(new Error(payload.message || "转录过程发生异常"));
              return;
            } catch {
              // ignore parse error
            }
          }
          reject(new Error("SSE 连接中断或转录失败"));
        });
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setImportError(msg);
      setViewStage(trackOrder.length > 0 ? "workbench" : "import");
      showToast(`转录失败: ${msg}`);
    }
  };

  const ALLOWED_AUDIO_EXTS = new Set([".wav", ".mp3", ".flac", ".m4a", ".ogg", ".aac"]);

  const resolveDroppedAudioPath = (dt: DataTransfer | null): string | null => {
    if (!dt) return null;
    const files = dt.files;
    if (files && files.length > 0) {
      const file = files[0];
      const bridgePath = window.piano2score?.getPathForFile?.(file)?.trim();
      if (bridgePath) return bridgePath;
      const legacyPath = (file as File & { path?: unknown }).path;
      if (typeof legacyPath === "string" && legacyPath.trim()) {
        return legacyPath.trim();
      }
    }
    const uriList = dt.getData("text/uri-list") || dt.getData("text/plain");
    if (uriList) {
      const firstLine = uriList
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith("#"));
      if (firstLine && firstLine.startsWith("file:///")) {
        try {
          let decoded = decodeURIComponent(firstLine.slice("file://".length));
          if (/^\/[A-Za-z]:\//.test(decoded)) {
            decoded = decoded.slice(1);
          }
          return decoded;
        } catch {
          // ignore malformed URI
        }
      }
    }
    return null;
  };

  const handleAudioDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }
    if (!isDragOverDropzone) {
      setIsDragOverDropzone(true);
    }
  };

  const handleAudioDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const related = e.relatedTarget as Node | null;
    if (!related || !e.currentTarget.contains(related)) {
      setIsDragOverDropzone(false);
    }
  };

  const handleAudioDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragOverDropzone(false);

    const files = e.dataTransfer?.files;
    const droppedFile = files && files.length > 0 ? files[0] : null;
    const resolvedPath = resolveDroppedAudioPath(e.dataTransfer);

    if (!resolvedPath) {
      if (droppedFile) {
        const lowerName = droppedFile.name.toLowerCase();
        const dotIdx = lowerName.lastIndexOf(".");
        const ext = dotIdx >= 0 ? lowerName.slice(dotIdx) : "";
        if (!ALLOWED_AUDIO_EXTS.has(ext)) {
          showToast("不支持的文件格式，请拖入 WAV / MP3 / FLAC / M4A / OGG / AAC 音频");
          return;
        }
        showToast("无法读取拖拽文件的本地路径，请使用桌面端拖拽或点击选择文件");
      } else {
        showToast("未检测到可导入的音频文件");
      }
      return;
    }

    const cleanLower = resolvedPath.toLowerCase();
    const dotIdx = cleanLower.lastIndexOf(".");
    const ext = dotIdx >= 0 ? cleanLower.slice(dotIdx) : "";
    if (!ALLOWED_AUDIO_EXTS.has(ext)) {
      showToast("不支持的文件格式，请拖入 WAV / MP3 / FLAC / M4A / OGG / AAC 音频");
      return;
    }

    setShowImportModal(false);
    await startTranscriptionJob(resolvedPath);
  };

  const handleChooseFileAndImport = async () => {
    if (window.piano2score) {
      const picked = await window.piano2score.selectAudioFile();
      if (picked) {
        await startTranscriptionJob(picked);
      }
      return;
    }
    if (manualAudioPath.trim()) {
      await startTranscriptionJob(manualAudioPath.trim());
    }
  };

  // Requantize / apply patches (against Python backend or local demo state)
  const applyRequantize = async (
    req: RequantizeRequest,
    toastMsg?: string
  ) => {
    if (!activeTrack || !activeResult) return;

    // Merge incoming note patches cumulatively by note id
    const nextPatches = { ...activeTrack.patchesById };
    for (const p of req.note_patches || []) {
      const prev = nextPatches[p.id] || { id: p.id, midi_offset: 0, deleted: false };
      nextPatches[p.id] = {
        ...prev,
        ...p,
        midi_offset:
          typeof p.midi_offset === "number"
            ? (prev.midi_offset || 0) + p.midi_offset
            : prev.midi_offset,
        onset_offset_ql:
          typeof p.onset_offset_ql === "number"
            ? Math.round(((prev.onset_offset_ql || 0) + p.onset_offset_ql) * 1000) / 1000
            : prev.onset_offset_ql,
      };
    }

    if (activeTrack.isDemo || !backendConfig) {
      const targetSimplicity = req.simplicity_mode ?? activeResult.simplicity_mode ?? "standard";
      const baseNotes = activeTrack.isDemo
        ? DEMO_JOB_RESULT.notes_metadata.filter(
            (n) => !(targetSimplicity === "simplified" && n.is_grace && !nextPatches[n.id]?.keep_grace)
          )
        : activeResult.notes_metadata;
      // Pure frontend reactive update for Demo preview
      const updatedNotes = baseNotes.map((n) => {
        const patch = activeTrack.isDemo
          ? nextPatches[n.id]
          : (req.note_patches || []).find((x) => x.id === n.id);
        if (!patch) return n;
        const nextMidi = n.midi + (patch.midi_offset || 0);
        const nextHand = patch.hand ?? n.hand;
        return {
          ...n,
          hand: nextHand,
          midi: nextMidi,
          deleted: patch.deleted ?? n.deleted,
          needs_review: false,
        };
      });
      if (req.added_notes && req.added_notes.length > 0) {
        for (const an of req.added_notes) {
          updatedNotes.push({
            id: an.id || `demo_user_${Date.now()}`,
            pitch: an.pitch || "C4",
            midi: an.midi,
            measure: 1,
            beat: 1,
            onset_sec: an.onset_sec,
            duration_ql: an.duration_ql || 1.0,
            hand: an.hand || "right",
            confidence: 1.0,
            needs_review: false,
            is_user_added: true,
            deleted: false,
          });
        }
      }
      const baseBpm = activeResult.base_bpm ?? activeResult.average_bpm;
      const nextBpm = req.reset_bpm
        ? baseBpm
        : typeof req.override_bpm === "number"
          ? Math.round(Math.max(24, Math.min(300, req.override_bpm)) * 10) / 10
          : activeResult.average_bpm;
      const updatedResult: JobResultResponse = {
        ...activeResult,
        detected_key: req.override_key ?? activeResult.detected_key,
        detected_time_signature:
          req.override_time_signature ?? activeResult.detected_time_signature,
        average_bpm: nextBpm,
        base_bpm: baseBpm,
        simplicity_mode: targetSimplicity,
        musicxml_content: activeTrack.isDemo
          ? targetSimplicity === "simplified"
            ? DEMO_SIMPLIFIED_MUSICXML
            : DEMO_MUSICXML
          : activeResult.musicxml_content,
        notes_metadata: updatedNotes,
        revision: (activeResult.revision ?? 1) + 1,
      };
      playedNotesRef.current.clear();
      lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
      setTracks((prev) => ({
        ...prev,
        [activeTrack.id]: {
          ...activeTrack,
          result: updatedResult,
          patchesById: nextPatches,
        },
      }));
      if (stagedDraftsMap[activeTrack.id]) {
        syncStagedDraft(
          activeTrack.id,
          updatedResult.audio_filename || activeTrack.title,
          updatedResult,
          nextPatches,
          activeTrack.isDemo
        );
      }
      if (selectedNote) {
        const refreshed = updatedNotes.find((n) => n.id === selectedNote.id) || null;
        setSelectedNote(refreshed && !refreshed.deleted ? refreshed : null);
      }
      if (toastMsg) showToast(toastMsg);
      return;
    }

    setIsRequantizing(true);
    try {
      const payload: RequantizeRequest = {
        override_key: req.override_key ?? activeResult.detected_key,
        override_time_signature:
          req.override_time_signature ?? activeResult.detected_time_signature,
        simplicity_mode: req.simplicity_mode ?? activeResult.simplicity_mode ?? "standard",
        ...(typeof req.override_bpm === "number" ? { override_bpm: req.override_bpm } : {}),
        ...(req.reset_bpm ? { reset_bpm: true } : {}),
        ...(typeof req.downbeat_offset === "number" ? { downbeat_offset: req.downbeat_offset } : {}),
        note_patches: Object.values(nextPatches),
        ...(req.added_notes ? { added_notes: req.added_notes } : {}),
      };

      const resp = await fetch(
        `${backendConfig.baseUrl}/api/v1/jobs/${activeTrack.id}/requantize`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-P2S-Token": backendConfig.token,
          },
          body: JSON.stringify(payload),
        }
      );
      if (!resp.ok) {
        throw new Error(`重排失败 (${resp.status})`);
      }
      const data = (await resp.json()) as RequantizeResponse;
      if (typeof data.revision === "number") {
        lastHandledRevisionRef.current[activeTrack.id] = data.revision;
      }
      const updatedResult: JobResultResponse = {
        ...activeResult,
        ...data,
      };
      const syncedPatches = data.patches_by_id ?? nextPatches;
      playedNotesRef.current.clear();
      lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
      setTracks((prev) => ({
        ...prev,
        [activeTrack.id]: {
          ...activeTrack,
          result: updatedResult,
          patchesById: syncedPatches,
        },
      }));
      if (stagedDraftsMap[activeTrack.id]) {
        syncStagedDraft(
          activeTrack.id,
          updatedResult.audio_filename || activeTrack.title,
          updatedResult,
          syncedPatches,
          activeTrack.isDemo
        );
      }
      if (selectedNote) {
        const refreshed = data.notes_metadata.find((n) => n.id === selectedNote.id) || null;
        setSelectedNote(refreshed && !refreshed.deleted ? refreshed : null);
      }
      if (toastMsg) showToast(toastMsg);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "重排请求失败");
    } finally {
      setIsRequantizing(false);
    }
  };

  const handleUndoOrRedo = useCallback(
    async (direction: "undo" | "redo") => {
      if (!activeTrack || !activeResult || activeTrack.isDemo || !backendConfig || isRequantizing) {
        return;
      }
      setIsRequantizing(true);
      try {
        const resp = await fetch(
          `${backendConfig.baseUrl}/api/v1/jobs/${activeTrack.id}/${direction}`,
          {
            method: "POST",
            headers: { "X-P2S-Token": backendConfig.token },
          }
        );
        if (!resp.ok) {
          throw new Error(`${direction === "undo" ? "撤销" : "重做"}失败 (${resp.status})`);
        }
        const data = (await resp.json()) as RequantizeResponse;
        if (typeof data.revision === "number") {
          lastHandledRevisionRef.current[activeTrack.id] = data.revision;
        }
        const updatedResult: JobResultResponse = {
          ...activeResult,
          ...data,
        };
        const syncedPatches = data.patches_by_id ?? {};
        playedNotesRef.current.clear();
        lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
        setTracks((prev) => ({
          ...prev,
          [activeTrack.id]: {
            ...activeTrack,
            result: updatedResult,
            patchesById: syncedPatches,
          },
        }));
        if (stagedDraftsMap[activeTrack.id]) {
          syncStagedDraft(
            activeTrack.id,
            updatedResult.audio_filename || activeTrack.title,
            updatedResult,
            syncedPatches,
            activeTrack.isDemo
          );
        }
        if (selectedNote) {
          const refreshed = data.notes_metadata.find((n) => n.id === selectedNote.id) || null;
          setSelectedNote(refreshed && !refreshed.deleted ? refreshed : null);
        }
        showToast(direction === "undo" ? "已撤销上一步修改" : "已重做修改");
      } catch (err) {
        showToast(err instanceof Error ? err.message : "操作失败");
      } finally {
        setIsRequantizing(false);
      }
    },
    [
      activeTrack,
      activeResult,
      backendConfig,
      isRequantizing,
      stagedDraftsMap,
      syncStagedDraft,
      selectedNote,
      showToast,
    ]
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "SELECT" || target.tagName === "TEXTAREA")) {
        return;
      }
      if ((e.ctrlKey || e.metaKey) && !e.altKey) {
        if (e.key.toLowerCase() === "z" && !e.shiftKey) {
          if (activeResult?.can_undo) {
            e.preventDefault();
            void handleUndoOrRedo("undo");
          }
        } else if (e.key.toLowerCase() === "y" || (e.key.toLowerCase() === "z" && e.shiftKey)) {
          if (activeResult?.can_redo) {
            e.preventDefault();
            void handleUndoOrRedo("redo");
          }
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeResult?.can_undo, activeResult?.can_redo, handleUndoOrRedo]);

  const handleAcceptAllReviews = () => {
    if (!activeResult) return;
    const patches: NotePatch[] = activeResult.notes_metadata
      .filter((n) => !n.deleted && n.needs_review)
      .map((n) => ({
        id: n.id,
        hand: n.hand,
        keep_grace: n.is_grace ? true : undefined,
        accept_review: true,
      }));
    if (patches.length === 0) return;
    applyRequantize({ note_patches: patches }, "已采纳全部 AI 推荐校对");
  };

  // Multi-format Export (.pdf / .musicxml / .mid)
  const handleConfirmExport = async () => {
    if (!activeResult) return;
    const baseName = (activeResult.audio_filename || activeResult.title || "Piano2Score")
      .replace(/\.[^.]+$/, "");

    setShowExportModal(false);

    if (exportFormat === "pdf") {
      let cleanupPrint: (() => void) | undefined;
      try {
        const isCompound = ["6/8", "9/8", "12/8"].includes(activeResult.detected_time_signature);
        cleanupPrint = await preparePaginatedPrintRoot({
          title: activeResult.title || activeResult.audio_filename || "Piano2Score",
          composerSubtitle: activeTrack?.isDemo ? "Frédéric Chopin" : undefined,
          detectedKey: activeResult.detected_key,
          detectedTimeSignature: activeResult.detected_time_signature,
          averageBpm: activeResult.average_bpm,
          tempoUnitSymbol: isCompound ? "♩." : "♩",
          musicxmlContent: activeResult.musicxml_content,
          notesMetadata: activeResult.notes_metadata,
        });
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
        if (window.piano2score) {
          const res = await window.piano2score.exportPdf(`${baseName}.pdf`);
          if (!res.canceled) {
            showToast("已成功导出高清矢量 PDF 五线谱！");
          }
        } else {
          window.print();
        }
      } finally {
        cleanupPrint?.();
      }
      return;
    }

    if (exportFormat === "musicxml") {
      if (window.piano2score) {
        const res = await window.piano2score.saveTextFile(
          `${baseName}.musicxml`,
          [{ name: "MusicXML Score", extensions: ["musicxml", "xml"] }],
          activeResult.musicxml_content
        );
        if (!res.canceled) {
          showToast("已成功导出 MusicXML 工程文件！");
        }
      } else {
        const blob = new Blob([activeResult.musicxml_content], { type: "application/xml" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `${baseName}.musicxml`;
        a.click();
        URL.revokeObjectURL(url);
        showToast("已导出 MusicXML 文件");
      }
      return;
    }

    // Export split-hand MIDI (.mid)
    let midiBytes: Uint8Array;
    if (activeTrack && !activeTrack.isDemo && backendConfig) {
      const resp = await fetch(`${backendConfig.baseUrl}/api/v1/jobs/${activeTrack.id}/midi`, {
        headers: { "X-P2S-Token": backendConfig.token },
      });
      if (!resp.ok) {
        showToast("导出 MIDI 失败");
        return;
      }
      midiBytes = new Uint8Array(await resp.arrayBuffer());
    } else {
      const midi = new Midi();
      const targetBpm = Math.max(24, activeResult.average_bpm || 80);
      const baseBpm = Math.max(24, activeResult.base_bpm || targetBpm);
      const tempoScale = baseBpm / targetBpm;
      midi.header.setTempo(targetBpm);
      const rh = midi.addTrack();
      rh.name = "Right Hand";
      const lh = midi.addTrack();
      lh.name = "Left Hand";
      const secPerQl = 60.0 / targetBpm;
      for (const n of activeResult.notes_metadata) {
        if (n.deleted) continue;
        const target = n.hand === "left" ? lh : rh;
        target.addNote({
          midi: n.midi,
          time: n.onset_sec * tempoScale,
          duration: Math.max(0.08, (n.duration_ql || 0.5) * secPerQl),
          velocity: 0.72,
        });
      }
      for (const p of activeResult.pedal_intervals) {
        lh.addCC({ number: 64, value: 1, time: p.start_sec * tempoScale });
        lh.addCC({ number: 64, value: 0, time: p.end_sec * tempoScale });
      }
      midiBytes = midi.toArray();
    }

    if (window.piano2score) {
      const res = await window.piano2score.saveBinaryFile(
        `${baseName}.mid`,
        [{ name: "Standard MIDI File", extensions: ["mid", "midi"] }],
        midiBytes
      );
      if (!res.canceled) {
        showToast("已成功导出左右手分轨 MIDI！");
      }
    } else {
      const safeBytes = new Uint8Array(midiBytes);
      const blob = new Blob([safeBytes], { type: "audio/midi" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${baseName}.mid`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("已导出分轨 MIDI 文件");
    }
  };

  return (
    <div className="print-flow h-screen w-screen flex flex-col overflow-hidden">
      {typeof window !== "undefined" && window.piano2score && (
        <div
          className="no-print titlebar-drag h-8 px-3.5 border-b flex items-center justify-between shrink-0 select-none text-xs"
          style={{
            backgroundColor: "var(--bg-panel)",
            borderColor: "var(--border-subtle)",
            color: "var(--ink-muted)",
          }}
        >
          <div className="flex items-center gap-2 min-w-0 pr-36">
            <img
              src="./icon.png"
              alt="Piano2Score"
              className="w-4 h-4 rounded-[3px] shrink-0 object-cover"
            />
            <span className="font-medium truncate" style={{ color: "var(--ink-primary)" }}>
              Piano2Score
            </span>
          </div>
        </div>
      )}

      <TopPlayerBar
        tracks={sidebarTracks}
        activeTrackId={activeTrackId}
        onSelectTrack={handleSelectTrack}
        onOpenImport={() => setShowImportModal(true)}
        isPlaying={isPlaying}
        onTogglePlay={handleTogglePlay}
        onRewind={() => {
          isPlayingRef.current = false;
          setIsPlaying(false);
          wsRef.current?.pause();
          handleSeekSec(0);
        }}
        playbackRate={playbackRate}
        onChangePlaybackRate={(rate) =>
          setPlaybackRate(Math.round(Math.max(0.25, Math.min(2.5, rate)) * 100) / 100)
        }
        currentMeasure={activePosition.measure}
        currentSec={currentSec}
        channel={channel}
        onChangeChannel={handleChangeChannel}
        viewMode={viewMode}
        onChangeViewMode={setViewMode}
        isDark={isDark}
        onToggleTheme={() => setIsDark((d) => !d)}
        onOpenExport={() => setShowExportModal(true)}
        hasScore={Boolean(activeResult)}
      />

      {viewStage === "import" && (
        <main className="workbench-canvas flex-1 flex items-center justify-center p-6 overflow-y-auto">
          <div
            className="score-sheet max-w-lg w-full rounded-2xl p-8 text-center space-y-5"
          >
            <img
              src="./icon.png"
              alt="Piano2Score Logo"
              className="w-16 h-16 mx-auto rounded-2xl shadow-md object-cover"
            />

            <div>
              <h1 className="serif-music text-2xl font-bold">导入纯钢琴音频生成五线谱</h1>
              <p className="text-xs mt-2 leading-relaxed" style={{ color: "var(--ink-muted)" }}>
                本地运行 Transkun V2 与 Beat This! 推理管线，自动分离左右手大谱表、对齐 Rubato 自由速度并识别延音踏板区间。
              </p>
            </div>

            {importError && (
              <div className="p-3 rounded-lg bg-red-50 border border-red-200 text-red-700 text-xs text-left">
                {importError}
              </div>
            )}

            {runtimeStatus && !runtimeStatus.ready && (
              <div
                data-testid="runtime-missing-banner"
                className="rounded-xl p-3.5 border text-left flex items-center justify-between gap-3"
                style={{
                  backgroundColor: "rgba(217, 119, 6, 0.08)",
                  borderColor: "rgba(217, 119, 6, 0.35)",
                }}
              >
                <div className="min-w-0 space-y-0.5">
                  <div className="text-xs font-semibold" style={{ color: "var(--accent-amber)" }}>
                    首次使用需下载本地 AI 推理环境与模型
                  </div>
                  <div className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                    支持自定义安装目录（如 D 盘），可选 GPU 加速或 CPU 轻量版。
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="open-runtime-setup-btn"
                  onClick={() => setShowRuntimeSetupModal(true)}
                  className="h-8 px-3 rounded-lg text-xs font-semibold text-white inline-flex items-center gap-1.5 shrink-0 hover:opacity-90 transition"
                  style={{ backgroundColor: "var(--accent-primary)" }}
                >
                  <Download className="w-3.5 h-3.5" />
                  下载配置
                </button>
              </div>
            )}

            <div
              data-testid="landing-audio-dropzone"
              onClick={handleChooseFileAndImport}
              onDragEnter={handleAudioDragOver}
              onDragOver={handleAudioDragOver}
              onDragLeave={handleAudioDragLeave}
              onDrop={handleAudioDrop}
              className="border-2 border-dashed rounded-xl p-6 cursor-pointer hover:opacity-85 transition space-y-2"
              style={{
                borderColor: isDragOverDropzone ? "var(--accent-primary)" : "var(--border-subtle)",
                backgroundColor: isDragOverDropzone ? "rgba(44, 94, 79, 0.08)" : undefined,
              }}
            >
              <Upload className="w-6 h-6 mx-auto" style={{ color: "var(--accent-primary)" }} />
              <div className="text-sm font-semibold">
                {isDragOverDropzone ? "松开鼠标即可导入并开始转录" : "点击或拖拽钢琴音频文件到此处"}
              </div>
              <div className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                支持 WAV / MP3 / FLAC / M4A / OGG / AAC
              </div>
            </div>

            {!window.piano2score && (
              <div className="flex gap-2">
                <input
                  type="text"
                  value={manualAudioPath}
                  onChange={(e) => setManualAudioPath(e.target.value)}
                  placeholder="输入本地音频绝对路径（浏览器调试模式）"
                  className="flex-1 h-9 px-3 rounded-lg border text-xs outline-none"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                />
                <button
                  type="button"
                  onClick={() => manualAudioPath.trim() && startTranscriptionJob(manualAudioPath.trim())}
                  className="h-9 px-4 rounded-lg text-xs font-medium text-white"
                  style={{ backgroundColor: "var(--accent-primary)" }}
                >
                  开始转录
                </button>
              </div>
            )}

            {stagedDraftItems.length > 0 && (
              <div
                className="pt-3 border-t text-left space-y-2"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                <div className="text-xs font-semibold flex items-center justify-between">
                  <span style={{ color: "var(--ink-primary)" }}>
                    已暂存曲目 · 继续编辑 ({stagedDraftItems.length})
                  </span>
                </div>
                <div className="space-y-1.5 max-h-40 overflow-y-auto pr-0.5">
                  {stagedDraftItems.map((draft) => (
                    <div
                      key={draft.id}
                      className="px-3 py-2 rounded-xl border flex items-center justify-between gap-2 text-xs"
                      style={{
                        backgroundColor: "var(--bg-panel)",
                        borderColor: "var(--border-subtle)",
                      }}
                    >
                      <div className="min-w-0">
                        <div className="font-medium truncate">{draft.title}</div>
                        <div className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                          {draft.detectedKey} · {draft.detectedTimeSignature}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          data-testid={`resume-draft-${draft.id}`}
                          onClick={() => handleResumeDraft(draft.id)}
                          className="h-7 px-2.5 rounded-lg text-[11px] font-semibold text-white inline-flex items-center gap-1 hover:opacity-90 transition"
                          style={{ backgroundColor: "var(--accent-primary)" }}
                        >
                          <RotateCcw className="w-3 h-3" />
                          继续编辑
                        </button>
                        <button
                          type="button"
                          data-testid={`delete-draft-${draft.id}`}
                          onClick={() => handleDeleteDraft(draft.id)}
                          title="删除该暂存曲目"
                          className="h-7 w-7 rounded-lg border inline-flex items-center justify-center text-red-500 hover:bg-red-500/10 transition"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="pt-2 border-t flex items-center justify-between gap-2 text-xs" style={{ borderColor: "var(--border-subtle)" }}>
              {window.piano2score?.getRuntimeStatus ? (
                <button
                  type="button"
                  data-testid="manage-runtime-btn"
                  onClick={() => setShowRuntimeSetupModal(true)}
                  className="inline-flex items-center gap-1 hover:underline"
                  style={{ color: "var(--ink-muted)" }}
                >
                  <Settings2 className="w-3.5 h-3.5" />
                  {runtimeStatus?.ready ? "推理环境与模型目录" : "配置推理环境"}
                </button>
              ) : (
                <span style={{ color: "var(--ink-muted)" }}>首次使用可先预览交互式工作台：</span>
              )}
              <button
                type="button"
                onClick={handleLoadDemo}
                className="font-semibold hover:underline"
                style={{ color: "var(--accent-primary)" }}
              >
                加载示例曲目预览
              </button>
            </div>
          </div>
        </main>
      )}

      {viewStage === "transcribing" && (
        <main className="workbench-canvas flex-1 flex items-center justify-center p-6">
          <div className="score-sheet max-w-md w-full rounded-2xl p-8 text-center space-y-5">
            <Loader2
              className="w-10 h-10 mx-auto animate-spin"
              style={{ color: "var(--accent-primary)" }}
            />
            <div>
              <h2 className="text-base font-semibold">正在分析钢琴声学与节拍结构</h2>
              <p className="text-xs mt-1.5" style={{ color: "var(--ink-muted)" }}>
                {progressInfo.message}
              </p>
            </div>
            <div className="w-full h-2 rounded-full overflow-hidden" style={{ backgroundColor: "var(--border-subtle)" }}>
              <div
                className="h-full transition-all duration-300"
                style={{
                  width: `${Math.min(100, Math.max(4, progressInfo.percent))}%`,
                  backgroundColor: "var(--accent-primary)",
                }}
              />
            </div>
            <div className="text-xs mono-num" style={{ color: "var(--ink-muted)" }}>
              {progressInfo.percent}% · {progressInfo.stage}
            </div>
          </div>
        </main>
      )}

      {viewStage === "workbench" && activeResult && (
        <div className="print-flow flex-1 flex min-h-0 overflow-hidden">
          <WorkspaceSidebar
            tracks={sidebarTracks}
            activeTrackId={activeTrackId}
            onSelectTrack={handleSelectTrack}
            onStageTrack={handleStageTrack}
            onDeleteTrack={handleDeleteTrack}
            stagedDrafts={stagedDraftItems}
            onResumeDraft={handleResumeDraft}
            onDeleteDraft={handleDeleteDraft}
            onOpenImport={() => setShowImportModal(true)}
            notesMetadata={activeResult.notes_metadata}
            totalMeasures={totalMeasures}
            currentMeasure={activePosition.measure}
            onJumpMeasure={handleJumpMeasure}
          />

          <div className="print-flow flex-1 flex flex-col min-w-0 min-h-0">
            <div className="relative flex-1 flex flex-col min-w-0 min-h-0">
              <div
                className={
                  viewMode === "sheet"
                    ? "flex-1 flex flex-col min-h-0"
                    : "absolute inset-0 flex flex-col min-h-0 opacity-0 pointer-events-none invisible z-0"
                }
                aria-hidden={viewMode !== "sheet"}
              >
                <SheetCanvas
                  title={activeResult.title || activeResult.audio_filename || "Piano2Score"}
                  composerSubtitle={activeTrack?.isDemo ? "Frédéric Chopin" : undefined}
                  detectedKey={activeResult.detected_key}
                  detectedTimeSignature={activeResult.detected_time_signature}
                  averageBpm={activeResult.average_bpm}
                  musicxmlContent={activeResult.musicxml_content}
                  notesMetadata={activeResult.notes_metadata}
                  timeMap={activeResult.time_map}
                  currentSec={currentSec}
                  currentMeasure={activePosition.measure}
                  selectedNote={selectedNote}
                  onSelectNote={setSelectedNote}
                  onApplyPatch={(patch, msg) => applyRequantize({ note_patches: [patch] }, msg)}
                  onInsertNote={(note, msg) =>
                    applyRequantize({ added_notes: [note] }, msg || "已在当前拍位补加音符")
                  }
                  toastMessage={toastMessage}
                  isDark={isDark}
                  forceLightPaper={forceLightPaper}
                  isVisible={viewMode === "sheet"}
                  onTogglePaperTheme={() => setForceLightPaper((v) => !v)}
                />
              </div>

              {viewMode === "waterfall" && (
                <div className="relative z-10 flex-1 flex flex-col min-h-0">
                  <MidiWaterfallCanvas
                    title={activeResult.title || activeResult.audio_filename || "Piano2Score"}
                    detectedKey={activeResult.detected_key}
                    detectedTimeSignature={activeResult.detected_time_signature}
                    averageBpm={activeResult.average_bpm}
                    notesMetadata={activeResult.notes_metadata}
                    timeMap={activeResult.time_map}
                    pedalIntervals={activeResult.pedal_intervals}
                    durationSec={effectiveDurationSec}
                    isPlaying={isPlaying}
                    selectedNote={selectedNote}
                    onSelectNote={setSelectedNote}
                    onApplyPatch={(patch, msg) => applyRequantize({ note_patches: [patch] }, msg)}
                    onSeekSec={handleSeekSec}
                    onAuditionMidi={handleAuditionMidi}
                    onAuditionNoteStart={handleAuditionNoteStart}
                    onAuditionNoteStop={handleAuditionNoteStop}
                    getLivePlaybackSec={getLivePlaybackSec}
                    currentSec={currentSec}
                    toastMessage={toastMessage}
                    isDark={isDark}
                    onSaveAddedNotes={(added) =>
                      applyRequantize({ added_notes: added }, "已保存新增音符并更新五线谱")
                    }
                  />
                </div>
              )}
            </div>

            <AudioSyncStrip
              audioBlobUrl={activeTrack?.audioBlobUrl || null}
              durationSec={effectiveDurationSec}
              currentSec={currentSec}
              isPlaying={isPlaying}
              playbackRate={effectivePlaybackRate}
              audioMuted={channel === "score_only"}
              timeMap={activeResult.time_map}
              pedalIntervals={activeResult.pedal_intervals}
              notesMetadata={activeResult.notes_metadata}
              onSeekSec={handleSeekSec}
              onWavesurferReady={(ws) => {
                wsRef.current = ws;
              }}
              onAudioTimeUpdate={handleAudioTimeUpdate}
              onAudioFinish={() => {
                isPlayingRef.current = false;
                setIsPlaying(false);
                playedNotesRef.current.clear();
                releaseAllScoreAudio();
              }}
            />
          </div>

          <QuickFixSidebar
            detectedKey={activeResult.detected_key}
            keyIsHeuristic={activeResult.key_is_heuristic}
            detectedTimeSignature={activeResult.detected_time_signature}
            timeSignatureIsHeuristic={activeResult.time_signature_is_heuristic}
            averageBpm={activeResult.average_bpm}
            baseBpm={activeResult.base_bpm}
            downbeatOffset={activeResult.downbeat_offset ?? 0}
            canUndo={Boolean(activeResult.can_undo)}
            canRedo={Boolean(activeResult.can_redo)}
            simplicityMode={activeResult.simplicity_mode || "standard"}
            accConfidenceEstimate={activeResult.acc_confidence_estimate}
            notesMetadata={activeResult.notes_metadata}
            selectedNoteId={selectedNote?.id ?? null}
            isRequantizing={isRequantizing}
            hasAgentApi={Boolean(backendConfig)}
            agentInfoSummary={
              backendConfig && activeTrack
                ? {
                    baseUrl: backendConfig.baseUrl,
                    token: backendConfig.token,
                    jobId: activeTrack.id,
                    isDemo: activeTrack.isDemo,
                  }
                : null
            }
            onChangeKey={(override_key) =>
              applyRequantize({ override_key }, `已切换调号为 ${override_key}`)
            }
            onChangeTimeSignature={(override_time_signature) =>
              applyRequantize(
                { override_time_signature },
                `已重新按 ${override_time_signature} 拍对齐小节`
              )
            }
            onChangeBpm={(override_bpm) =>
              applyRequantize({ override_bpm }, `已调整乐谱速度为 ♩ = ${Math.round(override_bpm)} BPM`)
            }
            onResetBpm={() =>
              applyRequantize(
                { reset_bpm: true },
                `已恢复原曲识别速度 ♩ = ${Math.round(activeResult.base_bpm || activeResult.average_bpm)} BPM`
              )
            }
            onChangeDownbeatOffset={(downbeat_offset) =>
              applyRequantize(
                { downbeat_offset },
                downbeat_offset === 0
                  ? "已重置小节第一拍对齐"
                  : `已将强拍小节线偏移 ${downbeat_offset > 0 ? `+${downbeat_offset}` : downbeat_offset} 拍`
              )
            }
            onUndo={() => void handleUndoOrRedo("undo")}
            onRedo={() => void handleUndoOrRedo("redo")}
            onChangeSimplicity={(simplicity_mode) =>
              applyRequantize(
                { simplicity_mode },
                simplicity_mode === "simplified" ? "已切换为初学者简化版" : "已切换为标准原版"
              )
            }
            onApplyPatch={(patch, msg) => applyRequantize({ note_patches: [patch] }, msg)}
            onAcceptAllReviews={handleAcceptAllReviews}
            onFocusNote={(n) => {
              setSelectedNote(n);
              handleJumpMeasure(n.measure);
            }}
            onPlayMeasure={(m) => {
              isPlayingRef.current = true;
              if (channel !== "audio_only") {
                void ensureToneReady();
              }
              handleJumpMeasure(m);
              setIsPlaying(true);
            }}
          />
        </div>
      )}

      {/* Import Audio Modal */}
      {showImportModal && (
        <div
          className="no-print fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4"
          onClick={() => setShowImportModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl p-6 border shadow-2xl space-y-4"
            style={{
              backgroundColor: "var(--bg-paper)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">导入纯钢琴音频</h3>
              <button
                type="button"
                onClick={() => setShowImportModal(false)}
                className="p-1 rounded hover:opacity-75"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div
              data-testid="modal-audio-dropzone"
              onClick={handleChooseFileAndImport}
              onDragEnter={handleAudioDragOver}
              onDragOver={handleAudioDragOver}
              onDragLeave={handleAudioDragLeave}
              onDrop={handleAudioDrop}
              className="border-2 border-dashed rounded-xl p-6 text-center cursor-pointer hover:opacity-85 transition space-y-1.5"
              style={{
                borderColor: isDragOverDropzone ? "var(--accent-primary)" : "var(--border-subtle)",
                backgroundColor: isDragOverDropzone ? "rgba(44, 94, 79, 0.08)" : undefined,
              }}
            >
              <Upload className="w-6 h-6 mx-auto" style={{ color: "var(--accent-primary)" }} />
              <div className="text-sm font-medium">
                {isDragOverDropzone ? "松开鼠标即可导入并开始转录" : "点击或拖拽音频文件到此处"}
              </div>
              <div className="text-[11px]" style={{ color: "var(--ink-muted)" }}>
                支持 .mp3 / .wav / .flac / .m4a / .ogg / .aac
              </div>
            </div>

            <div className="grid grid-cols-2 gap-3 text-xs">
              <div>
                <label className="block text-[11px] mb-1" style={{ color: "var(--ink-muted)" }}>
                  量化精度
                </label>
                <select
                  value={quantizeGrid}
                  onChange={(e) => setQuantizeGrid(e.target.value as QuantizeGrid)}
                  className="w-full h-8 px-2 rounded-lg border outline-none"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <option value="1/8">1/8 音符网格</option>
                  <option value="1/16">1/16 音符网格 (推荐)</option>
                  <option value="1/32">1/32 高精度网格</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] mb-1" style={{ color: "var(--ink-muted)" }}>
                  谱面繁简度
                </label>
                <select
                  value={importSimplicity}
                  onChange={(e) => setImportSimplicity(e.target.value as SimplicityMode)}
                  className="w-full h-8 px-2 rounded-lg border outline-none"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-subtle)",
                  }}
                >
                  <option value="standard">标准原版</option>
                  <option value="simplified">初学者简化版</option>
                </select>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs cursor-pointer">
              <input
                type="checkbox"
                checked={enablePedalClean}
                onChange={(e) => setEnablePedalClean(e.target.checked)}
              />
              <span>自动修剪同声部踏板残余音尾重叠</span>
            </label>

            {stagedDraftItems.filter((d) => !tracks[d.id]).length > 0 && (
              <div className="pt-2 border-t space-y-1.5" style={{ borderColor: "var(--border-subtle)" }}>
                <div className="text-[11px] font-medium" style={{ color: "var(--ink-muted)" }}>
                  继续编辑已暂存曲目
                </div>
                <div className="space-y-1 max-h-28 overflow-y-auto pr-0.5">
                  {stagedDraftItems
                    .filter((d) => !tracks[d.id])
                    .map((draft) => (
                      <div
                        key={draft.id}
                        className="px-2.5 py-1.5 rounded-lg border flex items-center justify-between text-xs"
                        style={{
                          backgroundColor: "var(--bg-panel)",
                          borderColor: "var(--border-subtle)",
                        }}
                      >
                        <span className="truncate pr-2">{draft.title}</span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleResumeDraft(draft.id)}
                            className="text-[11px] font-semibold hover:underline"
                            style={{ color: "var(--accent-primary)" }}
                          >
                            继续编辑
                          </button>
                          <button
                            type="button"
                            onClick={() => handleDeleteDraft(draft.id)}
                            className="p-0.5 text-red-500 hover:opacity-80"
                            title="删除暂存"
                          >
                            <Trash2 className="w-3 h-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                </div>
              </div>
            )}

            <div className="flex justify-between items-center pt-2 border-t" style={{ borderColor: "var(--border-subtle)" }}>
              <button
                type="button"
                onClick={handleLoadDemo}
                className="text-xs font-medium hover:underline"
                style={{ color: "var(--accent-primary)" }}
              >
                加载示例夜曲
              </button>
              <button
                type="button"
                onClick={handleChooseFileAndImport}
                className="h-8 px-4 rounded-lg text-xs font-semibold text-white"
                style={{ backgroundColor: "var(--accent-primary)" }}
              >
                选择文件并转录
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Export Score Modal (.pdf / .musicxml / .mid) */}
      {showExportModal && (
        <div
          className="no-print fixed inset-0 z-50 bg-black/45 flex items-center justify-center p-4"
          onClick={() => setShowExportModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-md rounded-2xl p-6 border shadow-2xl space-y-4"
            style={{
              backgroundColor: "var(--bg-paper)",
              borderColor: "var(--border-subtle)",
            }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">导出五线谱</h3>
              <button
                type="button"
                onClick={() => setShowExportModal(false)}
                className="p-1 rounded hover:opacity-75"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-2.5">
              {[
                {
                  id: "pdf" as ExportFormat,
                  title: "高清矢量五线谱 (.pdf)",
                  desc: "适合直接打印或平板看谱，内嵌标准音乐字体",
                  icon: FileText,
                },
                {
                  id: "musicxml" as ExportFormat,
                  title: "打谱软件工程文件 (.musicxml)",
                  desc: "可导入 MuseScore / Dorico / Sibelius 继续编辑",
                  icon: FileMusic,
                },
                {
                  id: "midi" as ExportFormat,
                  title: "左右手分轨 MIDI (.mid)",
                  desc: "含独立高低音轨与 CC64 延音踏板轨",
                  icon: FileAudio,
                },
              ].map((item) => {
                const Icon = item.icon;
                const active = exportFormat === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setExportFormat(item.id)}
                    className="w-full text-left p-3.5 rounded-xl border flex items-start gap-3 transition"
                    style={{
                      backgroundColor: active ? "rgba(44, 94, 79, 0.08)" : "var(--bg-panel)",
                      borderColor: active ? "var(--accent-primary)" : "var(--border-subtle)",
                    }}
                  >
                    <Icon
                      className="w-5 h-5 mt-0.5 shrink-0"
                      style={{ color: active ? "var(--accent-primary)" : "var(--ink-muted)" }}
                    />
                    <div className="flex-1">
                      <div className="text-xs font-semibold">{item.title}</div>
                      <div className="text-[11px] mt-0.5" style={{ color: "var(--ink-muted)" }}>
                        {item.desc}
                      </div>
                    </div>
                    {active && (
                      <Check
                        className="w-4 h-4 shrink-0 mt-0.5"
                        style={{ color: "var(--accent-primary)" }}
                      />
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={handleConfirmExport}
              className="w-full h-10 rounded-xl text-xs font-semibold text-white transition hover:opacity-90"
              style={{ backgroundColor: "var(--accent-primary)" }}
            >
              立即导出
            </button>
          </div>
        </div>
      )}

      <RuntimeSetupModal
        open={showRuntimeSetupModal}
        status={runtimeStatus}
        onClose={() => setShowRuntimeSetupModal(false)}
        onStatusUpdated={(nextStatus, nextCfg) => {
          setRuntimeStatus(nextStatus);
          if (nextCfg) {
            setBackendConfig(nextCfg);
            setImportError(null);
            showToast("AI 推理环境已就绪，可以导入纯钢琴音频");
          } else if (!nextStatus.ready) {
            setBackendConfig(null);
          }
        }}
      />

      {(viewStage !== "workbench" || showImportModal) && toastMessage && (
        <div
          className="no-print fixed bottom-6 left-1/2 -translate-x-1/2 z-[60] px-4 py-2 rounded-xl text-xs font-medium text-white shadow-lg"
          style={{ backgroundColor: "var(--accent-primary)" }}
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}

export default App;
