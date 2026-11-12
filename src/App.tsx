import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Midi } from "@tonejs/midi";
import { Check, FileAudio, FileMusic, FileText, Loader2, Music2, Upload, X } from "lucide-react";
import * as Tone from "tone";
import type WaveSurfer from "wavesurfer.js";
import { AudioSyncStrip } from "./components/AudioSyncStrip";
import { QuickFixSidebar } from "./components/QuickFixSidebar";
import { SheetCanvas } from "./components/SheetCanvas";
import { TopPlayerBar } from "./components/TopPlayerBar";
import { WorkspaceSidebar, type WorkspaceTrackItem } from "./components/WorkspaceSidebar";
import { DEMO_JOB_RESULT } from "./demo/sampleScore";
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
} from "./types/api";
import { getMeasureSecRange, secToMeasureBeat } from "./utils/timeMap";

type ViewStage = "import" | "transcribing" | "workbench";

interface TrackState {
  id: string;
  title: string;
  result: JobResultResponse;
  audioBlobUrl: string | null;
  isDemo: boolean;
  patchesById: Record<string, NotePatch>;
}

export function App(): React.ReactElement {
  const [backendConfig, setBackendConfig] = useState<BackendConfig | null>(null);
  const [viewStage, setViewStage] = useState<ViewStage>("import");
  const [tracks, setTracks] = useState<Record<string, TrackState>>({});
  const [trackOrder, setTrackOrder] = useState<string[]>([]);
  const [activeTrackId, setActiveTrackId] = useState<string>("");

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
  const [exportFormat, setExportFormat] = useState<ExportFormat>("pdf");
  const [isDark, setIsDark] = useState<boolean>(false);
  const [forceLightPaper, setForceLightPaper] = useState<boolean>(false);
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [isRequantizing, setIsRequantizing] = useState<boolean>(false);

  // Playback state
  const [isPlaying, setIsPlaying] = useState<boolean>(false);
  const [playbackRate, setPlaybackRate] = useState<number>(1.0);
  const [currentSec, setCurrentSec] = useState<number>(0);
  const [channel, setChannel] = useState<ListeningChannel>("both");
  const [selectedNote, setSelectedNote] = useState<NoteMetadata | null>(null);

  const wsRef = useRef<WaveSurfer | null>(null);
  const synthRef = useRef<Tone.PolySynth | null>(null);
  const playheadSecRef = useRef<number>(0);
  const lastSynthSecRef = useRef<number>(-0.02);
  const playedNotesRef = useRef<Set<string>>(new Set());
  const rafRef = useRef<number | null>(null);
  const lastFrameTimeRef = useRef<number>(0);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToastMessage(null);
    }, 3200);
  }, []);

  // Obtain dynamic sidecar port + token via Electron preload
  useEffect(() => {
    let mounted = true;
    if (window.piano2score) {
      window.piano2score
        .getBackendConfig()
        .then((cfg) => {
          if (mounted) setBackendConfig(cfg);
        })
        .catch((err) => {
          console.error("Failed to fetch backend config:", err);
        });
    }
    return () => {
      mounted = false;
    };
  }, []);

  // Apply dark mode class on root container and sync Electron window chrome
  useEffect(() => {
    document.documentElement.classList.toggle("theme-dark", isDark);
    window.piano2score?.setTheme?.(isDark).catch(() => {});
  }, [isDark]);

  const activeTrack = activeTrackId ? tracks[activeTrackId] : undefined;
  const activeResult = activeTrack?.result;

  const sidebarTracks: WorkspaceTrackItem[] = useMemo(
    () =>
      trackOrder
        .map((id) => tracks[id])
        .filter(Boolean)
        .map((t) => ({
          id: t.id,
          title: t.result.audio_filename || t.title,
          isDemo: t.isDemo,
        })),
    [trackOrder, tracks]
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

  const ensureToneReady = useCallback(async () => {
    if (Tone.getContext().state !== "running") {
      await Tone.start().catch(() => {});
    }
    if (!synthRef.current) {
      synthRef.current = new Tone.PolySynth({
        voice: Tone.Synth,
        maxPolyphony: 64,
        options: {
          oscillator: { type: "triangle" },
          envelope: { attack: 0.008, decay: 0.3, sustain: 0.25, release: 0.9 },
        },
      }).toDestination();
      synthRef.current.volume.value = -6;
    }
  }, []);

  // Trigger Tone.js score notes between [prevSec, nextSec]
  const triggerScoreAudioWindow = useCallback(
    (prevSec: number, nextSec: number) => {
      if (!activeResult || channel === "audio_only") return;
      if (nextSec <= prevSec || nextSec - prevSec > 1.5) return;

      if (!synthRef.current) {
        synthRef.current = new Tone.PolySynth({
          voice: Tone.Synth,
          maxPolyphony: 64,
          options: {
            oscillator: { type: "triangle" },
            envelope: { attack: 0.008, decay: 0.3, sustain: 0.25, release: 0.9 },
          },
        }).toDestination();
        synthRef.current.volume.value = -6;
      }

      if (Tone.getContext().state !== "running") {
        void Tone.start().catch(() => {});
      }

      const bpm = Math.max(20, activeResult.average_bpm || 80);
      const secPerQl = 60.0 / (bpm * playbackRate);

      for (const n of activeResult.notes_metadata) {
        if (n.deleted || playedNotesRef.current.has(n.id)) continue;
        if (n.onset_sec >= prevSec - 0.002 && n.onset_sec <= nextSec) {
          playedNotesRef.current.add(n.id);
          const durSec = Math.max(0.12, Math.min(2.5, (n.duration_ql || 0.5) * secPerQl));
          const freq = Tone.Frequency(n.midi, "midi").toFrequency();
          try {
            synthRef.current.triggerAttackRelease(freq, durSec);
          } catch {
            // ignore transient voice limits
          }
        }
      }
    },
    [activeResult, channel, playbackRate]
  );

  // Unified 60fps playback loop: polls WaveSurfer for real audio OR advances clock in demo mode
  useEffect(() => {
    if (!isPlaying || !activeResult) {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      synthRef.current?.releaseAll?.();
      return;
    }

    lastFrameTimeRef.current = performance.now();
    playheadSecRef.current = currentSec;
    lastSynthSecRef.current = Math.max(-0.02, currentSec - 0.015);

    const tick = (now: number) => {
      const dt = Math.min(0.1, Math.max(0, (now - lastFrameTimeRef.current) / 1000.0));
      lastFrameTimeRef.current = now;

      if (activeTrack?.audioBlobUrl && wsRef.current) {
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
        const next = playheadSecRef.current + dt * playbackRate;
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
  }, [isPlaying, activeTrack?.audioBlobUrl, activeResult, playbackRate, effectiveDurationSec, triggerScoreAudioWindow]);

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
      const prev = lastSynthSecRef.current;
      playheadSecRef.current = sec;
      if (isPlaying) {
        if (sec > prev) {
          lastSynthSecRef.current = sec;
          triggerScoreAudioWindow(prev, sec);
        }
        setCurrentSec(sec);
      }
    },
    [isPlaying, triggerScoreAudioWindow]
  );

  const handleTogglePlay = async () => {
    if (!isPlaying && channel !== "audio_only") {
      await ensureToneReady();
      lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
    }
    setIsPlaying((p) => !p);
  };

  const handleChangeChannel = useCallback(
    (nextChannel: ListeningChannel) => {
      setChannel(nextChannel);
      if (nextChannel === "audio_only") {
        synthRef.current?.releaseAll?.();
      } else {
        void ensureToneReady();
        playedNotesRef.current.clear();
        lastSynthSecRef.current = Math.max(-0.02, playheadSecRef.current - 0.015);
      }
    },
    [ensureToneReady]
  );

  const handleSeekSec = useCallback((sec: number) => {
    const clamped = Math.max(0, sec);
    playheadSecRef.current = clamped;
    lastSynthSecRef.current = Math.max(-0.02, clamped - 0.015);
    playedNotesRef.current.clear();
    synthRef.current?.releaseAll?.();
    setCurrentSec(clamped);
    if (wsRef.current) {
      wsRef.current.setTime(clamped);
    }
  }, []);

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

  const handleSelectTrack = useCallback((id: string) => {
    setActiveTrackId(id);
    setIsPlaying(false);
    playheadSecRef.current = 0;
    lastSynthSecRef.current = -0.02;
    playedNotesRef.current.clear();
    synthRef.current?.releaseAll?.();
    setCurrentSec(0);
    setSelectedNote(null);
    setViewStage("workbench");
  }, []);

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
    synthRef.current?.releaseAll?.();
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
      cfg = await window.piano2score.getBackendConfig();
      setBackendConfig(cfg);
    }
    if (!cfg) {
      setImportError("后端推理服务尚未就绪，请通过 Electron 桌面端启动或检查 Sidecar 进程。");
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
            synthRef.current?.releaseAll?.();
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
      };
    }

    if (activeTrack.isDemo || !backendConfig) {
      // Pure frontend reactive update for Demo preview
      const updatedNotes = activeResult.notes_metadata.map((n) => {
        const patch = (req.note_patches || []).find((x) => x.id === n.id);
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
      const updatedResult: JobResultResponse = {
        ...activeResult,
        detected_key: req.override_key ?? activeResult.detected_key,
        detected_time_signature:
          req.override_time_signature ?? activeResult.detected_time_signature,
        simplicity_mode: req.simplicity_mode ?? activeResult.simplicity_mode,
        notes_metadata: updatedNotes,
      };
      setTracks((prev) => ({
        ...prev,
        [activeTrack.id]: {
          ...activeTrack,
          result: updatedResult,
          patchesById: nextPatches,
        },
      }));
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
        note_patches: Object.values(nextPatches),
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
      const updatedResult: JobResultResponse = {
        ...activeResult,
        ...data,
      };
      setTracks((prev) => ({
        ...prev,
        [activeTrack.id]: {
          ...activeTrack,
          result: updatedResult,
          patchesById: nextPatches,
        },
      }));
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

  const handleAcceptAllReviews = () => {
    if (!activeResult) return;
    const patches: NotePatch[] = activeResult.notes_metadata
      .filter((n) => !n.deleted && n.needs_review)
      .map((n) => ({
        id: n.id,
        hand: n.hand,
        keep_grace: n.is_grace ? true : undefined,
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
      if (window.piano2score) {
        const res = await window.piano2score.exportPdf(`${baseName}.pdf`);
        if (!res.canceled) {
          showToast("已成功导出高清矢量 PDF 五线谱！");
        }
      } else {
        window.print();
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
      midi.header.setTempo(activeResult.average_bpm || 80);
      const rh = midi.addTrack();
      rh.name = "Right Hand";
      const lh = midi.addTrack();
      lh.name = "Left Hand";
      const secPerQl = 60.0 / Math.max(20, activeResult.average_bpm || 80);
      for (const n of activeResult.notes_metadata) {
        if (n.deleted) continue;
        const target = n.hand === "left" ? lh : rh;
        target.addNote({
          midi: n.midi,
          time: n.onset_sec,
          duration: Math.max(0.08, (n.duration_ql || 0.5) * secPerQl),
          velocity: 0.72,
        });
      }
      for (const p of activeResult.pedal_intervals) {
        lh.addCC({ number: 64, value: 1, time: p.start_sec });
        lh.addCC({ number: 64, value: 0, time: p.end_sec });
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
    <div className="h-screen w-screen flex flex-col overflow-hidden">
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
            <Music2 className="w-3.5 h-3.5 shrink-0" style={{ color: "var(--accent-primary)" }} />
            <span className="font-medium truncate" style={{ color: "var(--ink-primary)" }}>
              Piano2Score
            </span>
            <span className="truncate opacity-80">纯钢琴音频转五线谱</span>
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
          setIsPlaying(false);
          handleSeekSec(0);
        }}
        playbackRate={playbackRate}
        onToggleRate={() => setPlaybackRate((r) => (r === 1.0 ? 0.75 : 1.0))}
        currentMeasure={activePosition.measure}
        currentSec={currentSec}
        channel={channel}
        onChangeChannel={handleChangeChannel}
        isDark={isDark}
        onToggleTheme={() => setIsDark((d) => !d)}
        onOpenExport={() => setShowExportModal(true)}
        hasScore={Boolean(activeResult)}
      />

      {viewStage === "import" && (
        <main className="workbench-canvas flex-1 flex items-center justify-center p-6">
          <div
            className="score-sheet max-w-lg w-full rounded-2xl p-8 text-center space-y-5"
          >
            <div
              className="w-14 h-14 mx-auto rounded-2xl flex items-center justify-center text-white"
              style={{ backgroundColor: "var(--accent-primary)" }}
            >
              <Music2 className="w-7 h-7" />
            </div>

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

            <div className="pt-2 border-t flex items-center justify-between text-xs" style={{ borderColor: "var(--border-subtle)" }}>
              <span style={{ color: "var(--ink-muted)" }}>首次使用可先预览交互式工作台：</span>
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
        <div className="flex-1 flex min-h-0 overflow-hidden">
          <WorkspaceSidebar
            tracks={sidebarTracks}
            activeTrackId={activeTrackId}
            onSelectTrack={handleSelectTrack}
            onOpenImport={() => setShowImportModal(true)}
            notesMetadata={activeResult.notes_metadata}
            totalMeasures={totalMeasures}
            currentMeasure={activePosition.measure}
            onJumpMeasure={handleJumpMeasure}
          />

          <div className="flex-1 flex flex-col min-w-0 min-h-0">
            <SheetCanvas
              title={activeResult.title || activeResult.audio_filename || "Piano2Score"}
              composerSubtitle={activeTrack?.isDemo ? "Frédéric Chopin" : "Transkun V2 + Beat This"}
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
              toastMessage={toastMessage}
              isDark={isDark}
              forceLightPaper={forceLightPaper}
              onTogglePaperTheme={() => setForceLightPaper((v) => !v)}
            />

            <AudioSyncStrip
              audioBlobUrl={activeTrack?.audioBlobUrl || null}
              durationSec={effectiveDurationSec}
              currentSec={currentSec}
              isPlaying={isPlaying}
              playbackRate={playbackRate}
              audioMuted={channel === "score_only"}
              timeMap={activeResult.time_map}
              pedalIntervals={activeResult.pedal_intervals}
              notesMetadata={activeResult.notes_metadata}
              totalMeasures={totalMeasures}
              onSeekSec={handleSeekSec}
              onJumpMeasure={handleJumpMeasure}
              onWavesurferReady={(ws) => {
                wsRef.current = ws;
              }}
              onAudioTimeUpdate={handleAudioTimeUpdate}
              onAudioFinish={() => {
                setIsPlaying(false);
                playedNotesRef.current.clear();
                synthRef.current?.releaseAll?.();
              }}
            />
          </div>

          <QuickFixSidebar
            detectedKey={activeResult.detected_key}
            keyIsHeuristic={activeResult.key_is_heuristic}
            detectedTimeSignature={activeResult.detected_time_signature}
            timeSignatureIsHeuristic={activeResult.time_signature_is_heuristic}
            simplicityMode={activeResult.simplicity_mode || "standard"}
            accConfidenceEstimate={activeResult.acc_confidence_estimate}
            notesMetadata={activeResult.notes_metadata}
            isRequantizing={isRequantizing}
            onChangeKey={(override_key) =>
              applyRequantize({ override_key }, `已切换调号为 ${override_key}`)
            }
            onChangeTimeSignature={(override_time_signature) =>
              applyRequantize(
                { override_time_signature },
                `已重新按 ${override_time_signature} 拍对齐小节`
              )
            }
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
            onPlayMeasure={async (m) => {
              if (channel !== "audio_only") {
                await ensureToneReady();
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
