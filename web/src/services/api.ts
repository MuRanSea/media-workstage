import { readTextEvents, type TextEvent, type Route, type Choice, type Override, type Wire } from './textRuns.ts';
import type { ResultActionDto, TaskAssetDto } from '../types/canvas.ts';

export interface CreateTaskPayload {
  /** Owning project; its folder receives the outputs and resolves reference paths. */
  project_id?: string;
  provider: string;
  model: string;
  task_type: string;
  task_mode?: string;
  prompt: string;
  params?: Record<string, unknown>;
  reference_assets?: Array<{
    card_id: string;
    tag_index: number;
    reference_id?: string;
    file_id?: string;
    role: string;
    /** Heighliner: the media type, since its roles do not imply it ("image" | "video" | "audio"). */
    type?: string;
    label: string;
    url?: string;
    local_path?: string;
    remote_url?: string;
  }>;
}

export interface BackendTaskResponse {
  id: string;
  provider: string;
  provider_task_id: string;
  model: string;
  task_type: string;
  task_mode: string;
  prompt: string;
  params_json: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'expired';
  progress: number;
  error_code?: string;
  error_message?: string;
  delivery_status?: 'pending' | 'complete' | 'partial' | 'unavailable';
  delivery_message?: string;
  usage_tokens?: number;
  output_duration_sec?: number;
  billing_details_json?: string;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  assets?: TaskAssetDto[];
  /** Follow-ups the provider offers on the result. */
  result_actions?: ResultActionDto[];
  /** Versioned ordered image/text candidates; artifact_index addresses assets, not array offsets. */
  result_version?: number;
  contents?: { candidate_index: number; role?: string; parts: ({ type: 'text'; text: string } | { type: 'image'; artifact_index: number })[] }[];
  /** Text result (Midjourney Describe). */
  result_text?: string;
}

/** Stable ID of a configured provider: a preset ID ('ark', 'openai', …) or a generated one. */
export type ProviderId = string;

/** API dialect a provider speaks; decides the adapter and which card kinds it can run. */
export type Protocol =
  | 'ark'
  | 'minimax'
  | 'kling'
  | 'midjourney'
  | 'gemini'
  | 'openai_compatible'
  | 'anthropic'
  | 'apimart'
  | 'heighliner'
  | 'link42';

export type ModelType = 'image' | 'video' | '3d' | 'chat' | 'audio' | 'other';

export interface BoundModel {
  text_catalog?: Route[];
  text_overrides?: Partial<Record<Wire, Override>>;
  id: string;
  type: ModelType;
  /**
   * The model's capability descriptor as the gateway's catalog gave it (Heighliner only);
   * saved with the binding when models are fetched, never sent back.
   */
  capability?: CapabilityDescriptor | Link42Catalog;
}

/** Specs GET /v1/models publishes for one LINK42 model. Cards offer these, not a handwritten family table. */
export interface Link42ImageOptions {
  sizes: string[];
  aspect_ratios?: string[];
  default_size?: string;
  max_images?: number;
  allow_custom_size?: boolean;
  min_pixels?: number;
  max_pixels?: number;
  allow_sequential?: boolean;
  allow_layer_decomposition?: boolean;
}

export interface Link42VideoOptions {
  duration_min?: number;
  duration_max?: number;
  duration_default?: number;
  resolutions?: string[];
  ratios?: string[];
  resolution_default?: string;
  ratio_default?: string;
  smart_duration?: boolean;
  output_formats?: string[];
  first_frame_adaptive_only?: boolean;
  last_frame?: boolean;
  standalone_last_frame?: boolean;
  edit_adaptive_duration?: boolean;
  extend_video_only?: boolean;
  watermark?: boolean;
  prompt_max_chars?: number;
  prompt_optional_with_media?: boolean;
  combined_seconds_max?: number;
  reference_limits?: {
    images_max?: number;
    videos_max?: number;
    audio_max?: number;
    total_max?: number;
    video_seconds_max?: number;
    audio_seconds_max?: number;
    audio_only?: boolean;
    modes?: Array<'reference' | 'edit' | 'extend'>;
  };
}

export interface Link42Catalog {
  capabilities?: { audio?: boolean; video?: boolean };
  image_options?: Link42ImageOptions;
  video_options?: Link42VideoOptions;
}

/** One field of a capability descriptor's `parameters` or `provider_options_schema`. */
export interface CapabilityParam {
  type: 'string' | 'integer' | 'number' | 'boolean' | 'object' | 'array';
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  default?: unknown;
  required?: boolean;
  description?: string;
  /** Object schemas (`provider_options_schema` and its namespaces). */
  properties?: Record<string, CapabilityParam>;
  additionalProperties?: boolean;
}

/**
 * A reference role a model accepts: what media, how many, and whether asset IDs work.
 * A role may appear once per media type (e.g. `reference` for images and for video).
 */
export interface CapabilityReference {
  role: string;
  types: string[];
  max_count?: number;
  max_bytes?: number;
  supports_asset?: boolean;
  requires_asset?: boolean;
}

/**
 * What one `operation` (edit, motion_control…) of a model declares. The operation's
 * own declarations apply when it is requested; the model's top-level fields stay.
 */
export interface CapabilityOperation {
  parameters?: Record<string, CapabilityParam>;
  references?: CapabilityReference[];
  provider_options_schema?: CapabilityParam;
}

/** A Heighliner media model's entry in `GET /media/v1/models` (ADR 0010). */
export interface CapabilityDescriptor {
  id: string;
  type: 'image' | 'video' | '3d';
  provider?: string;
  sync?: boolean;
  supports_cancel?: boolean;
  capability_version?: number;
  parameters?: Record<string, CapabilityParam>;
  references?: CapabilityReference[];
  /** JSON Schema object whose properties are vendor namespaces (`kling`, `tencent`…). */
  provider_options_schema?: CapabilityParam;
  /** Operations other than the default `generate`, by name; Kling Omni lists `edit`. */
  operations?: Record<string, CapabilityOperation>;
}

export interface ProviderConfigItem {
  text_routes?: Record<string, Route[]>;
  id: ProviderId;
  /** Display name, unique across providers. */
  name: string;
  protocol: Protocol;
  /** Preset providers ship with the app and cannot be deleted. */
  preset: boolean;
  base_url: string;
  is_configured: boolean;
  masked_key?: string;
  extra?: Record<string, string>;
  /** Models bound to this provider (presets until the user saves a binding). */
  models: BoundModel[];
  /** Whether the provider exposes a live model catalog (otherwise presets only). */
  can_list_models: boolean;
  /** Built-in models the binding panel can restore with 「恢复默认」. */
  presets?: BoundModel[];
}

export interface GetConfigResponse {
  providers: ProviderConfigItem[];
}

export interface UpdateConfigPayload {
  provider: ProviderId;
  /** Renames the provider; must stay unique across providers. */
  name?: string;
  base_url?: string;
  api_key?: string;
  extra?: Record<string, string>;
  /** Replaces the provider's bound models; omit to leave them unchanged. */
  models?: BoundModel[];
  /** Wipes the provider's saved key, base URL, extras and bindings. */
  clear?: boolean;
}

export interface ListModelsPayload {
  provider: ProviderId;
  base_url?: string;
  api_key?: string;
}

export interface ListModelsResponse {
  models: BoundModel[];
  source: 'remote' | 'preset';
}

export interface TestConfigPayload {
  provider: ProviderId;
  base_url: string;
  api_key: string;
  extra?: Record<string, string>;
}

export interface TestConfigResponse {
  ok: boolean;
  message?: string;
  error?: string;
}

/**
 * Creates a media generation task via POST /api/tasks.
 */
/** Uploads one project file with a LINK42 provider's key. Returns asset://id. */
export async function apiUploadLink42Asset(
  provider: ProviderId,
  body: { project_id: string; local_path: string; kind: 'image' | 'video' | 'audio' }
): Promise<string> {
  const resp = await fetch(`/api/providers/${encodeURIComponent(provider)}/link42/assets`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await resp.text();
  const data = text ? (JSON.parse(text) as { reference?: string; error?: string }) : {};
  if (!resp.ok) throw new Error(data.error || `上传素材失败 (${resp.status})`);
  if (!data.reference) throw new Error('LINK42 没有返回素材引用');
  return data.reference;
}

export async function apiCreateTask(payload: CreateTaskPayload): Promise<BackendTaskResponse> {
  const resp = await fetch('/api/tasks', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const errorText = await resp.text();
    throw new Error(`Create task failed (${resp.status}): ${errorText}`);
  }

  return resp.json();
}

/**
 * Fetches a single task by ID via GET /api/tasks/:id.
 */
export async function apiGetTask(taskId: string): Promise<BackendTaskResponse> {
  const resp = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`);
  if (!resp.ok) {
    throw new Error(`Get task failed (${resp.status})`);
  }
  return resp.json();
}

/**
 * Lists recent tasks via GET /api/tasks.
 */
export async function apiListTasks(): Promise<BackendTaskResponse[]> {
  const resp = await fetch('/api/tasks');
  if (!resp.ok) {
    throw new Error(`List tasks failed (${resp.status})`);
  }
  return resp.json();
}

/**
 * Queries current provider configuration and masked keys via GET /api/config.
 */
export async function apiGetConfig(): Promise<GetConfigResponse> {
  const resp = await fetch('/api/config');
  if (!resp.ok) {
    throw new Error(`Get config failed (${resp.status})`);
  }
  return resp.json();
}

/**
 * Updates provider credentials and base URL via POST /api/config.
 */
export async function apiUpdateConfig(payload: UpdateConfigPayload): Promise<{ status: string; config?: unknown }> {
  const resp = await fetch('/api/config', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'Update failed' }));
    throw new Error(errData.error || `Update config failed (${resp.status})`);
  }

  return resp.json();
}

export interface CreateProviderPayload {
  protocol: Protocol;
  name: string;
  base_url: string;
  api_key?: string;
  /** The protocol's extra fields, e.g. MiniMax's group_id. */
  extra?: Record<string, string>;
}

/**
 * Adds a custom provider via POST /api/providers; the backend assigns its ID.
 */
export async function apiCreateProvider(payload: CreateProviderPayload): Promise<{ config: ProviderConfigItem }> {
  const resp = await fetch('/api/providers', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'Create failed' }));
    throw new Error(errData.error || `Create provider failed (${resp.status})`);
  }
  return resp.json();
}

/**
 * Deletes a custom provider via DELETE /api/providers/:id (preset providers cannot be deleted).
 */
export async function apiDeleteProvider(id: ProviderId): Promise<void> {
  const resp = await fetch(`/api/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'Delete failed' }));
    throw new Error(errData.error || `Delete provider failed (${resp.status})`);
  }
}

/**
 * Tests connection and authentication for a provider via POST /api/config/test.
 */
export async function apiTestConfig(payload: TestConfigPayload): Promise<TestConfigResponse> {
  const resp = await fetch('/api/config/test', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'Test failed' }));
    return { ok: false, error: errData.error || `HTTP ${resp.status}` };
  }

  return resp.json();
}

/**
 * Fetches a provider's model catalog via POST /api/config/models: live from the
 * provider where supported (using the typed or saved key), otherwise its presets.
 */
export async function apiListProviderModels(payload: ListModelsPayload): Promise<ListModelsResponse> {
  const resp = await fetch('/api/config/models', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'List models failed' }));
    throw new Error(errData.error || `List models failed (${resp.status})`);
  }

  return resp.json();
}

export interface TextImage {
  card_id: string;
  tag_index: number;
  role: 'reference_image';
  label: string;
  url?: string;
  /** Project-relative path; the backend reads the file and sends it as a data URI. */
  local_path?: string;
}

export interface GenerateTextPayload {
  text_options?: Choice;
  project_id?: string;
  provider: ProviderId;
  model: string;
  system?: string;
  prompt: string;
  /** Images connected to the text card, sent with the prompt in order (图1, 图2, …). */
  images?: TextImage[];
}

/**
 * Runs a text card via POST /api/llm/generate (single system + user turn).
 */
export async function apiGenerateText(payload: GenerateTextPayload): Promise<{ text: string }> {
  const resp = await fetch('/api/llm/generate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    const errData = await resp.json().catch(() => ({ error: 'Generate text failed' }));
    throw new Error(errData.error || `Generate text failed (${resp.status})`);
  }

  return resp.json();
}

/** Local events are also used for a single buffered upstream response. */
export async function apiRunText(payload: GenerateTextPayload, signal: AbortSignal, receive: (e: TextEvent) => void) {
  const resp = await fetch('/api/llm/generate', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(payload), signal,
  });
  await readTextEvents(resp, receive);
}

const recentTaskEvents = new Map<string, { eventType: string; task: BackendTaskResponse }>();

/**
 * Retrieves the latest buffered SSE event for a specific task ID.
 * Helps reconcile race conditions when backend poller completes before frontend fetch returns.
 */
export function getBufferedTaskEvent(taskId: string): { eventType: string; task: BackendTaskResponse } | undefined {
  return recentTaskEvents.get(taskId);
}

/**
 * Subscribes to real-time Server-Sent Events from GET /api/tasks/events.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeTaskEvents(
  onEvent: (eventType: string, task: BackendTaskResponse) => void
): () => void {
  const eventSource = new EventSource('/api/tasks/events');

  const handleCustomEvent = (type: string) => (e: MessageEvent) => {
    try {
      const data = JSON.parse(e.data) as BackendTaskResponse;
      if (data && data.id && type !== 'task.billing') {
        recentTaskEvents.set(data.id, { eventType: type, task: data });
      }
      onEvent(type, data);
    } catch {
      // ignore non-json events like ready
    }
  };

  eventSource.addEventListener('task.created', handleCustomEvent('task.created'));
  eventSource.addEventListener('task.progress', handleCustomEvent('task.progress'));
  eventSource.addEventListener('task.succeeded', handleCustomEvent('task.succeeded'));
  eventSource.addEventListener('task.failed', handleCustomEvent('task.failed'));
  eventSource.addEventListener('task.billing', handleCustomEvent('task.billing'));

  return () => {
    eventSource.close();
  };
}
