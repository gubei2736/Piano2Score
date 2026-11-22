export type HandType = "left" | "right";

export type SimplicityMode = "standard" | "simplified";

export type QuantizeGrid = "1/8" | "1/16" | "1/32";

export type ReviewReason = "grace_candidate" | "hand_ambiguous" | "low_confidence";

export type WorkbenchViewMode = "sheet" | "waterfall";

export interface HealthResponse {
  status: "ok" | "degraded";
  device: string;
  models_loaded: boolean;
}

export interface TimeMapPoint {
  sec: number;
  ql: number;
  measure: number;
  beat: number;
}

export interface PedalInterval {
  start_sec: number;
  end_sec: number;
  start_ql?: number;
  end_ql?: number;
}

export interface NoteMetadata {
  id: string;
  pitch: string;
  midi: number;
  measure: number;
  beat: number;
  onset_sec: number;
  duration_ql: number;
  hand: HandType;
  confidence: number;
  needs_review: boolean;
  is_grace?: boolean;
  review_reason?: ReviewReason | null;
  review_detail?: string | null;
  deleted?: boolean;
  is_user_added?: boolean;
}

export interface JobCreateRequest {
  audio_path: string;
  quantize_grid: QuantizeGrid;
  simplicity_mode: SimplicityMode;
  enable_pedal_clean: boolean;
}

export interface JobCreateResponse {
  job_id: string;
  status: "queued" | "running" | "completed" | "failed";
}

export interface JobProgressEvent {
  stage: string;
  percent: number;
  message: string;
}

export interface JobResultResponse {
  job_id: string;
  title?: string;
  audio_filename?: string;
  detected_key: string;
  key_is_heuristic: boolean;
  detected_time_signature: string;
  time_signature_is_heuristic: boolean;
  average_bpm: number;
  base_bpm?: number;
  acc_confidence_estimate: number;
  musicxml_content: string;
  time_map: TimeMapPoint[];
  pedal_intervals: PedalInterval[];
  notes_metadata: NoteMetadata[];
  audio_url?: string;
  simplicity_mode?: SimplicityMode;
  duration_sec?: number;
  downbeat_offset?: number;
  can_undo?: boolean;
  can_redo?: boolean;
  patches_by_id?: Record<string, NotePatch>;
  revision?: number;
  updated_at?: number;
}

export interface NotePatch {
  id: string;
  hand?: HandType;
  midi_offset?: number;
  deleted?: boolean;
  keep_grace?: boolean;
  duration_ql?: number;
  onset_offset_ql?: number;
  accept_review?: boolean;
}

export interface AddedNotePayload {
  id?: string;
  pitch?: string;
  midi: number;
  onset_sec: number;
  duration_ql?: number;
  duration_sec?: number;
  hand?: HandType;
  velocity?: number;
}

export interface RequantizeRequest {
  override_key?: string;
  override_time_signature?: string;
  simplicity_mode?: SimplicityMode;
  override_bpm?: number;
  reset_bpm?: boolean;
  downbeat_offset?: number;
  note_patches?: NotePatch[];
  added_notes?: AddedNotePayload[];
}

export interface RequantizeResponse {
  job_id: string;
  detected_key: string;
  key_is_heuristic: boolean;
  detected_time_signature: string;
  time_signature_is_heuristic: boolean;
  average_bpm: number;
  base_bpm?: number;
  downbeat_offset?: number;
  can_undo?: boolean;
  can_redo?: boolean;
  acc_confidence_estimate: number;
  musicxml_content: string;
  time_map: TimeMapPoint[];
  pedal_intervals: PedalInterval[];
  notes_metadata: NoteMetadata[];
  simplicity_mode?: SimplicityMode;
  patches_by_id?: Record<string, NotePatch>;
  revision?: number;
  updated_at?: number;
}

export interface BackendConfig {
  baseUrl: string;
  token: string;
}

export type ListeningChannel = "audio_only" | "both" | "score_only";

export type ExportFormat = "pdf" | "musicxml" | "midi";
