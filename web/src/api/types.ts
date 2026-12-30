import type { components } from './schema';
import type { WorkflowLoraControls } from './workflowLoras';

type S = components['schemas'];

export type Series = S['Series'];
/** A series as listed on the works page (plus episode count and cover). */
export type SeriesCard = S['SeriesCard'];
export type Bible = S['Bible-Output'];
export type Character = S['Character-Output'];
export type Location = S['Location-Output'];
export type Style = S['Style-Output'];
export type Prop = S['Prop-Output'];
export type AssetRef = S['AssetRef-Output'];
export type VariantSet = S['VariantSet-Output'];
export type Episode = S['Episode'];
export type EpisodeCreate = S['EpisodeCreate'];
export type EpisodeDraftPatch = S['EpisodeDraftPatch'];
export type Panel = S['Panel-Output'];
export type PanelVersion = S['PanelVersion'];
export type PanelCharacter = S['PanelCharacter-Output'];
export type PanelOverrides = S['PanelOverrides-Output'];
export type PanelPromptEdit = S['PanelPromptEdit'];
export type PanelTextChange = S['PanelTextChange'];
export type PanelTextEdit = S['PanelTextEdit'];
export type Dialogue = S['Dialogue-Output'];
export type Take = S['Take'];
export type QueueStatus = S['QueueStatus'];
export type QAResult = S['QAResult'];
export type Strip = S['Strip-Output'];
export type LetteringLayer = S['LetteringLayer-Output'];
export type RenderProfile = S['RenderProfile-Output'];
export type RenderStage = S['RenderStage-Output'];
export type ComfyInstance = S['ComfyInstance-Output'];
export type Asset = S['Asset'];
export type LetterStyle = S['LetterStyle-Output'];
export type ControlInput = S['ControlInput-Output'];
export type PacingSuggestion = S['PacingSuggestion'];
export type PacingPreview = S['PacingPreview'];
export type PacingChanges = S['PacingChanges'];
export type CompositionPreview = S['CompositionPreview'];

export type Shot = Panel['shot'];
export type Angle = Panel['angle'];
export type DialogueKind = Dialogue['kind'];
export type RefRole = AssetRef['role'];

// '' = unspecified: no framing tags are generated, the author's own prompt decides.
export const SHOTS: Shot[] = ['', 'extreme_close', 'close', 'medium', 'cowboy', 'full', 'wide'];
export const ANGLES: Angle[] = ['', 'eye', 'high', 'low', 'side', 'back', 'dutch'];
export const TIMES: Panel['time'][] = ['', 'morning', 'day', 'evening', 'night'];
export const DIALOGUE_KINDS: DialogueKind[] = ['speech', 'thought', 'narration', 'sfx', 'caption'];
export const WIDTH_MODES: Panel['width_mode'][] = ['full', 'inset', 'bleed', 'frameless'];
export const CONTROL_KINDS: ControlInput['kind'][] = ['pose', 'depth', 'canny', 'lineart'];
export const REF_ROLES: RefRole[] = [
  'front',
  'side',
  'back',
  'expression',
  'outfit',
  'reference',
  'style',
  'sheet',
];

// ---- endpoints that answer with plain dicts -------------------------------------------------

export interface EpisodeSummary {
  id: string;
  series_id: string;
  title: string;
  order: number;
  revision?: number;
  panel_count: number;
  /** Panels with an adopted base-variant take. */
  adopted_count: number;
  /** First adopted panel image, if any. */
  cover_asset_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface Page<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export type JobState =
  'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'canceled' | 'blocked';
export type ItemState =
  'pending' | 'running' | 'complete' | 'failed' | 'uncertain' | 'canceled' | 'skipped';

export interface JobItem {
  idx: number;
  /** Zero-based prerequisite item indexes within this job. */
  depends_on?: number[];
  epoch?: number;
  recovery?: 'history' | 'local' | 'manual' | 'unavailable';
  save_status?: 'ready' | 'unavailable';
  state: ItemState;
  label: string;
  attempts: number;
  auto_retries?: number;
  max_retries?: number;
  retry_after?: number | null;
  sent: boolean;
  upstream?: string | null;
  instance_id: string | null;
  error: {
    kind: string;
    message: string;
    detail?: { provider_code?: string; last_error?: { message?: string } | null } | null;
    review_job_id?: string;
    review_index?: number;
    depends_on?: number[];
    resolution?: { action: 'failed'; source: 'api_v2' | 'local_api' | 'internal' };
  } | null;
  result: { images?: { asset_id: string }[] } | null;
  input?: {
    meta?: { panel_id?: string; variant_id?: string | null; take_id?: string };
    request?: { channel_id?: string; model?: string };
  };
  started: number | null;
  finished: number | null;
}

export interface Job {
  id: string;
  kind: string;
  title: string;
  state: JobState;
  paused: boolean;
  blocked: boolean;
  canceled: boolean;
  owner: string | null;
  error: string | null;
  created: number;
  updated: number;
  /** Only successful items count as done. sent_canceled is a subset of canceled_count. */
  total?: number;
  done?: number;
  skipped?: number;
  canceled_count?: number;
  sent_canceled?: number;
  failed?: number;
  /** Subset of failed items with an original result awaiting local delivery. */
  pending_saves?: number;
  uncertain?: number;
  items?: JobItem[];
}

export interface JobEvent {
  seq?: number;
  job_id: string;
  idx: number | null;
  type: string;
  data: Record<string, unknown>;
  at: number;
}

export interface CompiledPrompt {
  lettering_mode: 'model' | 'local';
  lettering_texts: string[];
  positive: string;
  negative: string;
  width: number;
  height: number;
  seed: number;
  dialect: string;
  raw: boolean;
  refs: string[];
  loras: { name: string; strength?: number }[];
  unresolved: string[];
  /** Every tag with the field / rule that produced it (see prompts.danbooru_parts). */
  sources: PromptSource[];
  negative_sources: PromptSource[];
}

export interface PromptSource {
  tag: string;
  /** quality | rating | style | cast | character:<id> | shot | angle | location | time | panel | append | negative | profile | style_negative | extra */
  source: string;
}

export interface PromptPreview {
  dialect?: 'natural' | 'tags';
  tags: CompiledPrompt;
  natural: CompiledPrompt;
  references: { slot: number; asset_id: string; role: string; owner: string; reason: string }[];
}

export interface TrashItem {
  kind: 'series' | 'episode';
  id: string;
  title: string;
  deleted_at: string | null;
  series_id?: string;
  series_title?: string;
  panels?: number;
}

export interface WorkflowSummary {
  id: string;
  name: string;
  source: 'import' | 'builtin' | 'legacy';
  nodes: number;
  variants: string[];
  image_inputs: string[];
  checkpoint: string | null;
  updated_at: string;
}

export type WorkflowConfig = S['WorkflowConfig'];

export interface WorkflowDocument {
  id: string;
  name: string;
  source: WorkflowSummary['source'];
  graph: Record<
    string,
    {
      class_type: string;
      inputs: Record<string, unknown>;
      _meta?: { title?: string };
    }
  >;
  config: WorkflowConfig;
  notes: string;
  lora_controls?: WorkflowLoraControls | null;
  describe: {
    bindings: Record<string, string[]>;
    problems: string[];
    variants: string[];
    image_inputs: string[];
    nodes: number;
    checkpoint: string;
  };
}

export interface RetryPolicy {
  mode: 'off' | 'transient' | 'custom' | 'all';
  max_retries: number;
  codes: string[];
  retry_keywords?: string[];
  stop_keywords?: string[];
  backoff_multiplier?: number;
  initial_delay_ms: number;
  max_delay_ms: number;
  jitter: number;
  retry_uncertain: boolean;
}

export interface ImageChannel {
  id: string;
  label: string;
  kind: string;
  retry_policy?: RetryPolicy | null;
  base_url: string;
  api_key: string;
  model: string;
  negative: string;
  width: number;
  height: number;
  size: string;
  quality: string;
  steps: number;
  scale: number;
  sampler: string;
  ref_strength: number;
  extra_options: Record<string, unknown>;
}

export interface ImageAdapterInfo {
  id: string;
  source: string;
  title: string;
  capabilities: string[];
  schema: {
    properties?: Record<
      string,
      { type?: string; title?: string; description?: string; enum?: string[] }
    >;
  };
  supports_reference?: boolean | null;
  supports_negative?: boolean | null;
  supports_seed?: boolean | null;
}

export interface AppSettings {
  /** Opaque write comparison for masked fields; expires when the server restarts. */
  write_revision?: string;
  generation_defaults?: Record<
    string,
    { candidates: number; width?: number | null; height?: number | null }
  >;
  image_channels?: ImageChannel[];
  image_channel?: string;
  llm: {
    base_url: string;
    api_key: string;
    text_models: string[];
    vision_models: string[];
    image_models: string[];
    timeout: number;
    pace: number;
  };
  qa: { votes: number; faces: boolean; auto_adopt: boolean };
  guard_terms: string[];
  trash_days: number;
  retry_count?: number;
  generation_failure_limit?: number;
  image_retry_policy?: RetryPolicy | null;
  locale: string;
  theme: string;
  /** The works shelf (画册集) name; defaults to 遇见你，真好 on the server. */
  collection_title?: string;
  /** 工作室名称 in the sidebar; '' = 我的工作室. */
  studio_name?: string;
  /** 创作者署名. */
  creator_name?: string;
  /** The default album signature (画册落款) the export drawer starts with. */
  signature?: string;
  /** The legacy books were brought over on first start. */
  legacy_seeded?: boolean;
}

export interface StripReport {
  panels: number;
  layers: number;
  missing: { panel_id: string; text: string }[];
  face_hits: { layer_id: string; ratio: number }[];
  overlaps: [string, string][];
  order: [string, string][];
  outside: string[];
  text_overflow: string[];
  cut: string[];
  problems: number;
  readable: boolean;
}
