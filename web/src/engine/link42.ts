import type { CreateTaskPayload, Link42Catalog, Link42ImageOptions, Link42VideoOptions, Protocol, ProviderId } from '../services/api.ts';
import { SEEDREAM_PIXEL_MAP, type ReferenceItem, type SpatialCard, type VideoModelDef, type VideoTaskMode } from '../types/canvas.ts';
import { link42CatalogOf as fetchedLink42Catalog, protocolOf } from './providers.ts';
import { LINK42_PLAZA } from './link42Plaza.ts';
import { uploadReference } from './uploadRefs.ts';

/** Seedance 2.x video ways. Seedance 1.x has none. */
export type Link42VideoMode = 'link42_frames' | 'link42_reference' | 'link42_edit' | 'link42_extend';

export const LINK42_VIDEO_MODES: Link42VideoMode[] = ['link42_frames', 'link42_reference', 'link42_edit', 'link42_extend'];

const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', 'adaptive'];
/** Shown when a model allows custom pixels: send the size tier and let the model choose the frame. */
export const LINK42_SMART_RATIO = '智能';

/** Fetched catalog wins; the plaza table covers the whole image and video series before a fetch. */
function modelCatalog(provider: string | undefined, modelId: string): Link42Catalog | undefined {
  const fetched = provider ? fetchedLink42Catalog(provider, modelId) : undefined;
  const built = LINK42_PLAZA[modelId];
  if (!fetched?.image_options && !fetched?.video_options) return built ?? fetched;
  return {
    capabilities: fetched.capabilities ?? built?.capabilities,
    image_options: fetched.image_options ?? built?.image_options,
    video_options: fetched.video_options ?? built?.video_options,
  };
}
const PLAZA_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'];

export type Link42VideoFamily = 'v1' | 'v20' | 'fast' | 'mini' | 'v25' | 'plain';
export type Link42ImageFamily = 'pro' | 'v55' | 'lite' | 'v45' | 'v40' | 'prompt';

export function link42VideoFamily(modelId: string): Link42VideoFamily {
  const s = modelId.toLowerCase();
  if (!s.includes('seedance')) return 'plain';
  if (s.includes('seedance-1')) return 'v1';
  if (s.includes('2-5') || s.includes('2.5')) return 'v25';
  if (s.includes('fast')) return 'fast';
  if (s.includes('mini')) return 'mini';
  if (s.includes('seedance-2')) return 'v20';
  return 'plain';
}

export function link42ImageFamily(modelId: string): Link42ImageFamily {
  const s = modelId.toLowerCase();
  if (s.includes('5-5') || s.includes('5.5')) return 'v55';
  if (s.includes('lite')) return 'lite';
  if (s.includes('4-5') || s.includes('4.5')) return 'v45';
  if (s.includes('4-0') || s.includes('4.0')) return 'v40';
  if (s.includes('seedream') && (s.includes('pro') || s.includes('5-0') || s.includes('5.0'))) return 'pro';
  if (s.includes('seedream')) return 'prompt';
  return 'prompt';
}

export function link42SupportsAudio(modelId: string): boolean {
  const family = link42VideoFamily(modelId);
  if (family === 'v20' || family === 'fast' || family === 'mini' || family === 'v25') return true;
  if (family === 'v1') {
    const s = modelId.toLowerCase();
    return s.includes('1-5') || s.includes('1.5');
  }
  return false;
}

export interface Link42ImageRules {
  tiers: string[];
  maxN: number;
  maxRefs: number;
  promptOnly: boolean;
}

export interface Link42ImageSpec {
  tiers: string[];
  ratios: string[];
  maxN: number;
  /** Output images plus reference images. The catalog does not publish a reference cap. */
  budget: number;
  allowCustom: boolean;
  allowSequential: boolean;
  allowLayer: boolean;
  minPixels?: number;
  maxPixels?: number;
  promptOnly: boolean;
  defaultTier: string;
}

const IMAGE_BUDGET = 15;

/** Image controls for one model: the fetched plaza spec, otherwise the Seedream family table. */
export function link42ImageSpec(provider: string | undefined, modelId: string): Link42ImageSpec {
  const opt = modelCatalog(provider, modelId)?.image_options;
  if (opt?.sizes?.length) {
    const onlyAuto = opt.sizes.length === 1 && opt.sizes[0] === 'auto';
    const listed = opt.aspect_ratios ?? [];
    const ratios = onlyAuto
      ? []
      : listed.length
        ? [...(opt.allow_custom_size ? [LINK42_SMART_RATIO] : []), ...listed]
        : opt.allow_custom_size
          ? [LINK42_SMART_RATIO, ...PLAZA_RATIOS]
          : [];
    return {
      tiers: opt.sizes,
      ratios,
      maxN: opt.max_images && opt.max_images > 0 ? opt.max_images : 1,
      budget: IMAGE_BUDGET,
      allowCustom: !!opt.allow_custom_size,
      allowSequential: !!opt.allow_sequential && (opt.max_images ?? 1) > 1,
      allowLayer: !!opt.allow_layer_decomposition,
      minPixels: opt.min_pixels,
      maxPixels: opt.max_pixels,
      promptOnly: false,
      defaultTier: opt.default_size || opt.sizes[0],
    };
  }
  const legacy = link42ImageRules(modelId);
  return {
    tiers: legacy.tiers,
    ratios: legacy.promptOnly ? [] : [LINK42_SMART_RATIO, ...PLAZA_RATIOS],
    maxN: legacy.maxN,
    budget: legacy.promptOnly ? 0 : IMAGE_BUDGET,
    allowCustom: !legacy.promptOnly,
    allowSequential: !legacy.promptOnly && legacy.maxN > 1,
    allowLayer: false,
    promptOnly: legacy.promptOnly,
    defaultTier: legacy.tiers[0] ?? '2K',
  };
}

/** Reference images left after the output count. The catalog has no separate reference cap. */
export function link42ImageRefLimit(provider: string | undefined, modelId: string, outputs = 1): number {
  const spec = link42ImageSpec(provider, modelId);
  if (spec.promptOnly) return 0;
  return Math.max(0, spec.budget - Math.max(1, outputs));
}

function nominalArea(tier: string): number {
  switch (tier.toUpperCase()) {
    case '1K':
      return 1024 * 1024;
    case '1.5K':
      return 1536 * 1536;
    case '2K':
      return 2048 * 2048;
    case '3K':
      return 3072 * 3072;
    case '4K':
      return 4096 * 4096;
    default:
      return 2048 * 2048;
  }
}

function fitsPixels(size: string, opt?: Link42ImageOptions): boolean {
  const m = /^(\d+)x(\d+)$/.exec(size);
  if (!m) return false;
  const w = Number(m[1]);
  const h = Number(m[2]);
  const area = w * h;
  const ratio = w / h;
  if (ratio < 1 / 16 || ratio > 16) return false;
  if (opt?.min_pixels && area < opt.min_pixels) return false;
  if (opt?.max_pixels && area > opt.max_pixels) return false;
  return true;
}

/** `size` for one tier and ratio. 智能 keeps the tier; a fixed ratio becomes 宽x高 inside the model's pixel range. */
export function link42ImageSize(tier: string, ratio: string | undefined, opt?: Link42ImageOptions): string {
  if (!ratio || ratio === LINK42_SMART_RATIO || tier === 'auto') return tier;
  const mapped = SEEDREAM_PIXEL_MAP[tier]?.[ratio];
  if (mapped && fitsPixels(mapped, opt)) return mapped;
  const parts = /^(\d+):(\d+)$/.exec(ratio);
  if (!parts) return tier;
  const rw = Number(parts[1]);
  const rh = Number(parts[2]);
  let area = nominalArea(tier);
  if (opt?.min_pixels) area = Math.max(area, opt.min_pixels);
  if (opt?.max_pixels) area = Math.min(area, opt.max_pixels);
  const scale = Math.sqrt(area / (rw * rh));
  let w = Math.max(16, Math.round((rw * scale) / 16) * 16);
  let h = Math.max(16, Math.round((rh * scale) / 16) * 16);
  if (opt?.max_pixels && w * h > opt.max_pixels) {
    const shrink = Math.sqrt(opt.max_pixels / (w * h));
    w = Math.max(16, Math.floor((w * shrink) / 16) * 16);
    h = Math.max(16, Math.floor((h * shrink) / 16) * 16);
  }
  const size = `${w}x${h}`;
  return fitsPixels(size, opt) ? size : tier;
}

export function link42ImageRules(modelId: string): Link42ImageRules {
  switch (link42ImageFamily(modelId)) {
    case 'pro':
    case 'v55':
      return { tiers: ['2K', '1K', '1.5K'], maxN: 1, maxRefs: 10, promptOnly: false };
    case 'lite':
      return { tiers: ['2K', '3K', '4K'], maxN: 9, maxRefs: 10, promptOnly: false };
    case 'v45':
      return { tiers: ['2K', '4K'], maxN: 9, maxRefs: 10, promptOnly: false };
    case 'v40':
      return { tiers: ['2K', '1K', '4K'], maxN: 9, maxRefs: 10, promptOnly: false };
    default:
      return { tiers: [], maxN: 1, maxRefs: 0, promptOnly: true };
  }
}

function catalogDurations(opt: Link42VideoOptions): number[] {
  const min = opt.duration_min ?? 4;
  const max = opt.duration_max ?? min;
  const values = new Set<number>();
  if (opt.smart_duration || opt.duration_default === -1) values.add(-1);
  if (max - min <= 12) {
    for (let d = min; d <= max; d++) values.add(d);
  } else {
    values.add(min);
    values.add(max);
    if (opt.duration_default && opt.duration_default > 0) values.add(opt.duration_default);
    for (let d = min; d <= max; d += 5) values.add(d);
  }
  return [...values].sort((a, b) => a - b);
}

function defFromCatalog(modelId: string, cat: Link42Catalog): VideoModelDef | undefined {
  const opt = cat.video_options;
  if (!opt?.resolutions?.length || !opt.ratios?.length) return undefined;
  const limits = opt.reference_limits;
  const modes: VideoTaskMode[] = ['link42_frames'];
  if (limits?.modes?.includes('reference')) modes.push('link42_reference');
  if (limits?.modes?.includes('edit')) modes.push('link42_edit');
  if (limits?.modes?.includes('extend')) modes.push('link42_extend');
  const formats = opt.output_formats ?? [];
  return {
    id: modelId,
    name: modelId,
    tag: '',
    protocol: 'link42',
    resolutions: opt.resolutions,
    durations: catalogDurations(opt),
    ratios: opt.ratios,
    supportsAudio: !!cat.capabilities?.audio,
    supportsMov: formats.includes('mov'),
    supportsWatermark: !!opt.watermark,
    maxRefs: (limits?.images_max ?? 0) + (limits?.videos_max ?? 0) + (limits?.audio_max ?? 0),
    maxAudioRefs: limits?.audio_max,
    modes,
  };
}

export function link42VideoDef(modelId: string, provider?: string): VideoModelDef {
  const fromCatalog = provider ? defFromCatalog(modelId, modelCatalog(provider, modelId) ?? {}) : undefined;
  if (fromCatalog) return fromCatalog;
  const family = link42VideoFamily(modelId);
  const audio = link42SupportsAudio(modelId);
  const base: VideoModelDef = {
    id: modelId,
    name: modelId,
    tag: '',
    protocol: 'link42',
    resolutions: ['720p'],
    durations: [5],
    ratios: [],
    supportsAudio: audio,
    supportsMov: false,
    maxRefs: 0,
    modes: [],
  };
  if (family === 'plain') return base;
  if (family === 'v1') {
    return { ...base, resolutions: ['720p', '480p'], durations: [5, 10], maxRefs: 2 };
  }
  const v2 = family === 'v25';
  return {
    ...base,
    resolutions: family === 'v20' ? ['720p', '480p', '1080p', '4k'] : family === 'v25' ? ['720p', '480p', '1080p'] : ['720p', '480p'],
    durations: v2 ? [-1, 4, 5, 10, 15, 20, 30] : [5, 4, 10, 15],
    ratios: RATIOS,
    maxRefs: v2 ? 30 : 9,
    modes: LINK42_VIDEO_MODES,
  };
}

export function link42RefCaps(modelId: string, mode: VideoTaskMode | undefined, provider?: string): { images: number; videos: number; audio: number } {
  const opt = provider ? modelCatalog(provider, modelId)?.video_options : undefined;
  const limits = opt?.reference_limits;
  if (limits) {
    if (mode === 'link42_extend' && opt?.extend_video_only) return { images: 0, videos: limits.videos_max ?? 0, audio: 0 };
    if (mode === 'link42_frames' || !mode) return { images: opt?.last_frame === false ? 1 : 2, videos: 0, audio: 0 };
    return { images: limits.images_max ?? 0, videos: limits.videos_max ?? 0, audio: limits.audio_max ?? 0 };
  }
  const family = link42VideoFamily(modelId);
  if (family === 'v1') return { images: 2, videos: 0, audio: 0 };
  if (family === 'plain') return { images: 0, videos: 0, audio: 0 };
  if (mode === 'link42_frames' || !mode) return { images: 2, videos: 0, audio: 0 };
  if (family === 'v25') return { images: 30, videos: 10, audio: 0 };
  return { images: 9, videos: 3, audio: 0 };
}

/** 2.5 first/last frame and edit lock ratio; 2.5 edit also locks smart duration. */
export function link42Locks(modelId: string, mode: VideoTaskMode | undefined, provider?: string): { duration?: number; ratio?: string } {
  const opt = provider ? modelCatalog(provider, modelId)?.video_options : undefined;
  if (opt) {
    if (opt.edit_adaptive_duration && mode === 'link42_edit') return { duration: -1 };
    if (opt.first_frame_adaptive_only && (mode === 'link42_frames' || !mode)) return { ratio: 'adaptive' };
    return {};
  }
  if (link42VideoFamily(modelId) !== 'v25') return {};
  if (mode === 'link42_frames') return { ratio: 'adaptive' };
  if (mode === 'link42_edit') return { duration: -1, ratio: 'adaptive' };
  return {};
}

export function link42VideoModelPatch(card: SpatialCard, provider: ProviderId, modelId: string): Partial<SpatialCard> {
  const def = link42VideoDef(modelId, provider);
  const family = link42VideoFamily(modelId);
  const catalog = modelCatalog(provider, modelId)?.video_options;
  const current = card.mode;
  const allowed = def.modes ?? [];
  const mode = family === 'v1' || (family === 'plain' && !catalog) ? undefined : allowed.includes(current as VideoTaskMode) ? current : allowed[0];
  const locks = link42Locks(modelId, mode, provider);
  const caps = link42RefCaps(modelId, mode, provider);
  const references = (card.references ?? []).filter((ref) => {
    if (ref.role === 'reference_audio') return caps.audio > 0;
    if (ref.role === 'reference_video') return caps.videos > 0;
    return caps.images > 0;
  }).slice(0, caps.images + caps.videos + caps.audio);
  return {
    provider,
    model: modelId,
    mode,
    resolution: catalog?.resolution_default && def.resolutions.includes(catalog.resolution_default) ? catalog.resolution_default : def.resolutions.includes('720p') ? '720p' : def.resolutions[0],
    duration: locks.duration ?? catalog?.duration_default ?? (!catalog && family === 'v25' ? -1 : def.durations.includes(5) ? 5 : def.durations[0]),
    ratio: locks.ratio ?? (catalog?.ratio_default && def.ratios.includes(catalog.ratio_default) ? catalog.ratio_default : def.ratios.includes('16:9') ? '16:9' : def.ratios[0]),
    generateAudio: def.supportsAudio ? true : undefined,
    outputFormat: undefined,
    references,
    assetRefs: undefined,
  };
}

export function link42ModePatch(card: SpatialCard, mode: VideoTaskMode): Partial<SpatialCard> {
  const locks = link42Locks(card.model, mode, card.provider);
  return {
    mode,
    ...(locks.duration !== undefined ? { duration: locks.duration } : {}),
    ...(locks.ratio !== undefined ? { ratio: locks.ratio } : {}),
  };
}

function savedAsset(card: SpatialCard | undefined, provider: string): string | undefined {
  const ref = card?.link42Assets?.[provider];
  return ref && ref.startsWith('asset://') ? ref : undefined;
}

function link42Resolved(ref: ReferenceItem, cards: SpatialCard[], provider: string): { url?: string; local_path?: string } {
  const src = cards.find((c) => c.id === ref.cardId);
  if (!src) throw new Error(`找不到参考卡片 ${ref.label || ref.cardId}`);
  const saved = savedAsset(src, provider);
  if (saved) return { url: saved };
  if (src.type === 'upload' || src.type === 'video' || (src.type === 'image' && src.role === 'result' && (src.assetId || src.fileUrl || src.uploadRefMode))) {
    const resolved = uploadReference(src, 'link42');
    return { url: resolved.url, local_path: resolved.localPath };
  }
  const asset = src.outputAssets?.find((a) => a.local_path) ?? src.outputAssets?.[0];
  if (asset?.local_path) return { local_path: asset.local_path.replace(/^\/+/, '').startsWith('assets/') ? asset.local_path.replace(/^\/+/, '') : `assets/${asset.local_path.replace(/^\/+/, '')}` };
  if (asset?.remote_url && /^https?:\/\//.test(asset.remote_url)) return { url: asset.remote_url };
  if (src.resultUrl) {
    if (/^https?:\/\//.test(src.resultUrl) || src.resultUrl.startsWith('data:')) return { url: src.resultUrl };
    const clean = src.resultUrl.replace(/^\/+/, '');
    return { local_path: clean.startsWith('assets/') ? clean : `assets/${clean}` };
  }
  throw new Error(`卡片「${src.title}」还没有可用的文件`);
}

export function compileLink42VideoPayload(card: SpatialCard, allCards: SpatialCard[] = []): CreateTaskPayload {
  const provider = card.provider ?? 'link42';
  const spec = modelCatalog(provider, card.model)?.video_options;
  const prompt = card.prompt?.trim() ?? '';
  const references = card.references ?? [];
  if (!prompt && !(spec?.prompt_optional_with_media && references.length > 0)) throw new Error('请先填写提示词');
  if (spec?.prompt_max_chars && prompt.length > spec.prompt_max_chars) throw new Error(`提示词最多 ${spec.prompt_max_chars} 字`);
  const family = link42VideoFamily(card.model);
  if (!spec && family === 'plain') {
    if (references.length > 0) throw new Error(`模型 ${card.model} 只接受提示词`);
    return {
      provider,
      model: card.model,
      task_type: 'video_generation',
      task_mode: 'link42_plain',
      prompt,
      params: {},
    };
  }
  const mode: VideoTaskMode = family === 'v1' ? 'link42_frames' : card.mode ?? 'link42_frames';
  if (family !== 'v1' && !LINK42_VIDEO_MODES.includes(mode as Link42VideoMode) && mode !== 'link42_plain') {
    throw new Error('请选择视频方式');
  }
  const images = references.filter((r) => r.role !== 'reference_video' && r.role !== 'reference_audio').length;
  const videos = references.filter((r) => r.role === 'reference_video').length;
  const audios = references.filter((r) => r.role === 'reference_audio').length;
  const caps = link42RefCaps(card.model, family === 'v1' ? undefined : mode, provider);
  if (family === 'v1' || mode === 'link42_frames') {
    if (videos > 0 || audios > 0) throw new Error(family === 'v1' ? 'Seedance 1.x 不接受参考视频或音频' : '文生/首尾帧不能带参考视频或音频');
    if (images > caps.images) throw new Error(`最多 ${caps.images} 张图，当前 ${images} 张`);
  } else {
    const limits = spec?.reference_limits;
    if ((mode === 'link42_edit' || mode === 'link42_extend') && videos < 1) throw new Error('这个视频方式至少需要一段参考视频');
    if (mode === 'link42_reference' && images + videos + audios < 1) throw new Error('参考创作至少需要一段参考素材');
    if (limits?.total_max && images + videos + audios > limits.total_max) throw new Error(`参考素材最多 ${limits.total_max} 个`);
    if (images > caps.images) throw new Error(`最多 ${caps.images} 张参考图，当前 ${images} 张`);
    if (videos > caps.videos) throw new Error(`最多 ${caps.videos} 段参考视频，当前 ${videos} 段`);
    if (audios > caps.audio) throw new Error(`最多 ${caps.audio} 段参考音频，当前 ${audios} 段`);
  }
  const locks = link42Locks(card.model, mode, provider);
  const assets = references.map((ref, index) => {
    const resolved = link42Resolved(ref, allCards, provider);
    const role = family === 'v1' ? 'reference_image' : mode === 'link42_frames' ? (index === 0 ? 'first_frame' : 'last_frame') : ref.role === 'reference_video' || ref.role === 'reference_audio' ? ref.role : 'reference_image';
    return {
      card_id: ref.cardId,
      tag_index: index + 1,
      role,
      label: ref.label,
      url: resolved.url,
      local_path: resolved.url ? undefined : resolved.local_path,
    };
  });
  const audio = link42VideoDef(card.model, provider).supportsAudio ? card.generateAudio !== false : undefined;
  return {
    provider,
    model: card.model,
    task_type: 'video_generation',
    task_mode: family === 'v1' ? 'link42_v1' : mode,
    prompt,
    ...(assets.length ? { reference_assets: assets } : {}),
    params: {
      ...(family === 'v1' || card.resolution ? { resolution: card.resolution ?? '720p' } : {}),
      ...(family === 'v1' || card.duration !== undefined ? { duration: locks.duration ?? card.duration ?? (family === 'v25' ? -1 : 5) } : {}),
      ...(family !== 'v1' ? { ratio: locks.ratio ?? card.ratio ?? '16:9' } : {}),
      ...(audio !== undefined ? { generate_audio: audio } : {}),
      ...(card.watermark ? { watermark: true } : {}),
      ...(card.outputFormat ? { output_format: card.outputFormat } : {}),
    },
  };
}

export function compileLink42ImagePayload(card: SpatialCard, allCards: SpatialCard[] = []): CreateTaskPayload {
  const provider = card.provider ?? 'link42';
  if (!card.prompt?.trim()) throw new Error('请先填写提示词');
  const rules = link42ImageSpec(provider, card.model);
  const references = card.references ?? [];
  if (rules.promptOnly) {
    if (references.length > 0) throw new Error(`模型 ${card.model} 只接受提示词`);
    return {
      provider,
      model: card.model,
      task_type: 'image_generation',
      task_mode: 'single',
      prompt: card.prompt.trim(),
      params: {},
    };
  }
  const sequential = rules.allowSequential && card.imageMode === 'sequential';
  const layer = rules.allowLayer && card.imageMode === 'layer_decomp';
  const n = sequential ? card.imageCount ?? 1 : 1;
  if (n < 1 || n > rules.maxN) throw new Error(`张数是 1–${rules.maxN}，当前 ${n}`);
  const refLimit = link42ImageRefLimit(provider, card.model, n);
  if (references.length > refLimit) throw new Error(`输出和参考图合计最多 ${rules.budget} 张，当前 ${n} 张输出 + ${references.length} 张参考图`);
  if (layer && references.length !== 1) throw new Error('图层拆分需要连入 1 张参考图');
  const opt = modelCatalog(provider, card.model)?.image_options;
  const size = card.sizeMode === 'custom_pixels' && rules.allowCustom
    ? link42CustomSize(card.customPixels, opt)
    : link42ImageSize(
        rules.tiers.includes(card.imageTier ?? '') ? card.imageTier! : rules.defaultTier,
        rules.ratios.includes(card.imageRatioPreset ?? '') ? card.imageRatioPreset : rules.ratios[0],
        opt,
      );
  const transparent = card.background === 'transparent' && rules.defaultTier !== 'auto';
  const assets = references.map((ref, index) => {
    const resolved = link42Resolved(ref, allCards, provider);
    return {
      card_id: ref.cardId,
      tag_index: index + 1,
      role: 'reference_image',
      label: ref.label,
      url: resolved.url,
      local_path: resolved.url ? undefined : resolved.local_path,
    };
  });
  return {
    provider,
    model: card.model,
    task_type: 'image_generation',
    task_mode: layer ? 'layer_decomp' : sequential ? 'sequential' : 'single',
    prompt: card.prompt.trim(),
    ...(assets.length ? { reference_assets: assets } : {}),
    params: {
      size,
      n,
      response_format: card.imageResponseFormat ?? 'url',
      ...(rules.allowSequential ? { sequential_image_generation: sequential ? 'auto' : 'disabled' } : {}),
      ...(layer ? { layer_decomposition: true } : {}),
      ...(transparent ? { background: 'transparent', output_format: 'png' } : {}),
      ...(card.watermark ? { watermark: true } : {}),
    },
  };
}

function link42CustomSize(raw: string | undefined, opt?: Link42ImageOptions): string {
  const m = /^(\d+)\s*[x×]\s*(\d+)$/i.exec(raw?.trim() ?? '');
  if (!m) throw new Error('宽高写成 宽x高，例如 2048x1152');
  const w = Number(m[1]);
  const h = Number(m[2]);
  const area = w * h;
  if (w < 16 || h < 16) throw new Error('宽和高至少 16 像素');
  if (w / h < 1 / 16 || w / h > 16) throw new Error('宽高比要在 1:16 到 16:1 之间');
  if (opt?.min_pixels && area < opt.min_pixels) throw new Error(`总像素至少 ${opt.min_pixels.toLocaleString('en-US')}`);
  if (opt?.max_pixels && area > opt.max_pixels) throw new Error(`总像素最多 ${opt.max_pixels.toLocaleString('en-US')}`);
  return `${w}x${h}`;
}

/** Files that still need a LINK42 asset before the run. */
export function link42PendingUploads(card: SpatialCard, cards: SpatialCard[]): { cardId: string; localPath: string; kind: 'image' | 'video' | 'audio' }[] {
  const provider = card.provider;
  if (!provider) return [];
  const pending: { cardId: string; localPath: string; kind: 'image' | 'video' | 'audio' }[] = [];
  for (const ref of card.references ?? []) {
    const resolved = link42Resolved(ref, cards, provider);
    if (resolved.url || !resolved.local_path) continue;
    const src = cards.find((c) => c.id === ref.cardId);
    const kind = ref.role === 'reference_audio' || src?.mediaKind === 'audio' ? 'audio' : ref.role === 'reference_video' || src?.type === 'video' || src?.mediaKind === 'video' ? 'video' : 'image';
    pending.push({ cardId: ref.cardId, localPath: resolved.local_path, kind });
  }
  return pending;
}

export function rememberLink42Asset(cards: SpatialCard[], cardId: string, provider: string, reference: string): SpatialCard[] {
  return cards.map((c) => (c.id === cardId ? { ...c, link42Assets: { ...c.link42Assets, [provider]: reference } } : c));
}

export function isLink42(provider: ProviderId | undefined): boolean {
  return protocolOf(provider) === ('link42' satisfies Protocol);
}
