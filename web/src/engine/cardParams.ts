import { isKling4 } from './heighlinerRules.ts';
import {
  IMAGE_MODELS,
  MJ_SPEED_LABELS,
  maxReferenceVideos,
  type AssetKind,
  type AssetRef,
  type ReferenceItem,
  resolveVideoModelDef,
  type SpatialCard,
  type VideoModelDef,
  type VideoReferType,
  type VideoTaskMode,
} from '../types/canvas.ts';
import type { CapabilityDescriptor } from '../services/api.ts';
import type { ModelOption } from './channelModels.ts';
import { capabilityOf, protocolOf } from './providers.ts';
import { withoutRefTag } from './refTags.ts';
import { inferVideoProvider } from './videoCompiler.ts';
import { link42ImageRefLimit, link42ImageSpec, link42ModePatch, link42RefCaps, link42VideoDef, link42VideoModelPatch } from './link42.ts';
import { MJ_MAX_REFERENCES } from './midjourney.ts';
import {
  activeCapability,
  capAssetKinds,
  capReferenceLimit,
  capValuesPatch,
  explicitVideoParams,
  modeCapability,
  capVideoDef,
  capVideoModes,
  cardCapability,
  effectiveOptions,
  effectiveParams,
  isSampleRun,
  sentParams,
  slotLimit,
} from './capability.ts';

/**
 * Parameter changes shared by cards and the inspector panel. Each returns the
 * patch to apply to the card, so the rules live in one tested place.
 */

// --- Image ---------------------------------------------------------------------

/** Switching an image card's model: Seedream (Ark protocol) gets its tier defaults, other protocols ratio + resolution. */
export function imageModelPatch(card: SpatialCard, option: ModelOption): Partial<SpatialCard> {
  if (option.protocol === 'heighliner') {
    const cap = capabilityOf(option.provider, option.id);
    return {
      provider: option.provider,
      model: option.id,
      imageMode: 'single',
      mjSpeed: undefined,
      mjOperation: undefined,
      ...capValuesPatch(cap, card),
      ...fitReferences(card, slotLimit(cap, 'reference', 'image')),
    };
  }
  if (option.protocol === 'link42') {
    const rules = link42ImageSpec(option.provider, option.id);
    return {
      provider: option.provider,
      model: option.id,
      imageTier: rules.defaultTier,
      imageRatioPreset: rules.ratios[0] as SpatialCard['imageRatioPreset'],
      imageCount: 1,
      imageMode: 'single',
      sizeMode: 'tier',
      background: 'opaque',
      imageFormat: 'jpeg',
      imageResponseFormat: 'url',
      mjSpeed: undefined,
      mjOperation: undefined,
      ...fitReferences(card, link42ImageRefLimit(option.provider, option.id, 1)),
    };
  }
  if (option.protocol === 'ark') {
    const def = IMAGE_MODELS.find((m) => m.id === option.id);
    return {
      provider: option.provider,
      model: option.id,
      imageTier: def?.defaultTier ?? '2K',
      customPixels: def?.defaultCustomPixel ?? '2048x1024',
      imageMode: 'single',
      ...midjourneyOnlyReset(option),
      ...fitReferences(card, seedreamMaxReferences(option.id)),
      // Only 5.0 pro / flash take a transparent background.
      ...(isSeedreamProOrFlash(option.id) ? {} : { background: 'opaque' as const }),
    };
  }
  return {
    provider: option.provider,
    model: option.id,
    imageMode: 'single',
    sizeMode: 'tier',
    imageResolution: card.imageResolution ?? '2K',
    ...midjourneyOnlyReset(option),
  };
}

/** References beyond `limit` are dropped with their prompt tags; the rest become plain reference images. */
function fitReferences(card: SpatialCard, limit: number): Partial<SpatialCard> {
  const refs = card.references ?? [];
  let prompt = card.prompt;
  for (const dropped of refs.slice(limit)) prompt = withoutRefTag(prompt, dropped);
  return { prompt, references: refs.slice(0, limit).map((r) => ({ ...r, role: 'reference_image' })) };
}

/** Seedream 5.0 lite / 4.5 / 4.0 take up to 14 reference images; layer decomposition takes exactly one. */
export const SEEDREAM_MAX_REFERENCES = 14;

/** Seedream 5.0 pro and flash: single image or layer decomposition, transparent background, no 组图/stream/tools. */
export function isSeedreamProOrFlash(model: string): boolean {
  return /5[-._]0[-._](pro|flash)/i.test(model);
}

/** Reference images a Seedream model takes: 10 on 5.0 pro / flash, 14 on the others. */
export function seedreamMaxReferences(model: string): number {
  return isSeedreamProOrFlash(model) ? 10 : SEEDREAM_MAX_REFERENCES;
}

/** Switching an ark image card's mode; layer decomposition keeps one reference and drops the others' tags. */
export function imageModePatch(card: SpatialCard, mode: NonNullable<SpatialCard['imageMode']>): Partial<SpatialCard> {
  if (mode === 'layer_decomp' && (card.references?.length ?? 0) > 1) return { imageMode: mode, ...fitReferences(card, 1) };
  return { imageMode: mode };
}

/** How many images an image card takes as references: Seedream's 10 or 14 (1 to decompose), Midjourney's 5, a Heighliner model's `reference` limit, else none. */
export function imageReferenceLimit(card: SpatialCard): number {
  const protocol = protocolOf(card.provider ?? 'ark');
  if (protocol === 'ark') return card.imageMode === 'layer_decomp' ? 1 : seedreamMaxReferences(card.model);
  if (protocol === 'midjourney') return MJ_MAX_REFERENCES;
  if (protocol === 'heighliner') return slotLimit(cardCapability(card), 'reference', 'image');
  if (protocol === 'link42') {
    const outputs = card.imageMode === 'sequential' ? card.imageCount ?? 1 : 1;
    return link42ImageRefLimit(card.provider, card.model, outputs);
  }
  return 0;
}

/** Midjourney-only settings (speed, Blend, reference images) do not carry over to other providers. */
function midjourneyOnlyReset(option: ModelOption): Partial<SpatialCard> {
  if (option.protocol === 'midjourney') return {};
  // Seedream keeps the references (fitted by the caller); the rest drop them.
  return option.protocol === 'ark' ? { mjSpeed: undefined, mjOperation: undefined } : { mjSpeed: undefined, mjOperation: undefined, references: undefined };
}

/** One-line size description, e.g. "2K · 16:9", "2048x1024" or "Blend · 1:1 · Relax" (Midjourney). */
export function imageSizeSummary(card: SpatialCard): string {
  const ratio = card.imageRatioPreset ?? '16:9';
  const protocol = protocolOf(card.provider ?? 'ark');
  if (protocol === 'heighliner') {
    const v = effectiveParams(cardCapability(card), card.capParams);
    const count = typeof v.n === 'number' && v.n > 1 ? `${v.n} 张` : '';
    return [v.resolution, v.aspect_ratio, count].filter(Boolean).join(' · ') || '模型默认';
  }
  if (protocol === 'midjourney') {
    const parts = [card.mjOperation === 'blend' ? 'Blend' : '', ratio, card.mjSpeed ? MJ_SPEED_LABELS[card.mjSpeed] : ''];
    return parts.filter(Boolean).join(' · ');
  }
  if (protocol === 'link42') return `${card.imageTier ?? '2K'} · ${ratio}`;
  if (protocol !== 'ark') return `${card.imageResolution ?? '2K'} · ${ratio}`;
  if (card.sizeMode === 'custom_pixels') return card.customPixels ?? '';
  const def = IMAGE_MODELS.find((m) => m.id === card.model) ?? IMAGE_MODELS[0];
  return `${card.imageTier ?? def.defaultTier} · ${ratio}`;
}

// --- Preview shape -------------------------------------------------------------

/** Width ÷ height from "9:16" or "2048x1024"; undefined for "adaptive" or anything unparsable. */
export function parseAspect(value: string | undefined): number | undefined {
  const m = value?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x×*]\s*(\d+(?:\.\d+)?)$/i);
  if (!m) return undefined;
  const [w, h] = [Number(m[1]), Number(m[2])];
  return w > 0 && h > 0 ? w / h : undefined;
}

/** The shape the card asked for, used to size its preview before a result has loaded. */
export function requestedAspect(card: SpatialCard): number | undefined {
  // A 3D card's face is the gateway's square cover.
  if (card.type === '3d') return 1;
  if (protocolOf(card.provider) === 'heighliner') {
    if (card.type === 'video' && card.mode === 'first_last_frame') return undefined;
    const ratio = card.capParams?.aspect_ratio;
    return typeof ratio === 'string' ? parseAspect(ratio) : undefined;
  }
  if (card.type === 'video') return card.mode === 'first_last_frame' ? undefined : parseAspect(card.ratio);
  if (protocolOf(card.provider ?? 'ark') === 'ark' && card.sizeMode === 'custom_pixels') return parseAspect(card.customPixels);
  return parseAspect(card.imageRatioPreset ?? '16:9');
}

/** Width ÷ height of a layer's bounding box (`{"absolute":[left, top, right, bottom]}`); layer images are cropped to it. */
function boundingBoxAspect(json: string | undefined): number | undefined {
  if (!json) return undefined;
  try {
    const [left, top, right, bottom] = (JSON.parse(json) as { absolute?: number[] }).absolute ?? [];
    const [w, h] = [right - left, bottom - top];
    return w > 0 && h > 0 ? w / h : undefined;
  } catch {
    return undefined;
  }
}

/** The shape a card's preview takes before its image has loaded: a layer result's own box, else what was asked for. */
export function previewAspect(card: SpatialCard): number | undefined {
  const assets = card.outputAssets;
  const own = card.role === 'result' && assets?.length === 1 ? boundingBoxAspect(assets[0].bounding_box_json) : undefined;
  return own ?? requestedAspect(card);
}

// --- Video ---------------------------------------------------------------------

export function videoModelDef(card: SpatialCard): VideoModelDef {
  const protocol = protocolOf(card.provider ?? inferVideoProvider(card.model));
  if (protocol === 'heighliner') return capVideoDef(cardCapability(card), card.model);
  if (protocol === 'link42') return link42VideoDef(card.model, card.provider);
  return resolveVideoModelDef(protocol, card.model);
}

/** How many connected references a video card takes in `mode` (images and videos together). */
export function referenceCapacity(card: SpatialCard, mode: VideoTaskMode = card.mode ?? 'all_modal'): number {
  if (protocolOf(card.provider) === 'link42') {
    const caps = link42RefCaps(card.model, mode, card.provider);
    return caps.images + caps.videos + caps.audio;
  }
  if (protocolOf(card.provider) === 'heighliner') {
    const cap = cardCapability(card);
    return capReferenceLimit(cap, mode, 'image') + capReferenceLimit(cap, mode, 'video');
  }
  const def = videoModelDef(card);
  return mode === 'first_last_frame' ? Math.min(2, def.maxRefs) : def.maxRefs;
}

/** Whether a video card asks for sound: its generate_audio value on Heighliner, its toggle elsewhere. */
export function generatesAudio(card: SpatialCard): boolean {
  if (protocolOf(card.provider) === 'heighliner') {
    const cap = activeCapability(card);
    // An edit keeps the source video's own sound when asked (kling.audio=original).
    if (card.mode === 'video_edit') return effectiveOptions(cap, card.capOptions).kling?.audio === 'original';
    return effectiveParams(cap, card.capParams).generate_audio === true;
  }
  return !!card.generateAudio && videoModelDef(card).supportsAudio;
}

/**
 * A Heighliner video card's mode change: references are kept per kind up to what the
 * mode's roles take (first/last frame keeps images only), and dropped ones lose their tags.
 */
function capModePatch(card: SpatialCard, cap: CapabilityDescriptor | undefined, mode: VideoTaskMode): Partial<SpatialCard> {
  const refs = card.references ?? [];
  let kept: ReferenceItem[];
  if (mode === 'text_to_video') {
    kept = [];
  } else if (mode === 'first_last_frame') {
    kept = refs
      .filter((r) => r.role !== 'reference_video' && r.role !== 'reference_audio')
      .slice(0, capReferenceLimit(cap, mode, 'image'))
      .map((r, i, frames) => ({ ...r, role: i === 0 ? 'first_frame' : 'last_frame',
        view: card.mode === mode && r.view ? r.view : isKling4(cap) ? (i === 0 ? 'first_frame' : i === frames.length - 1 ? 'last_frame' : 'middle_frame') : undefined }));
  } else {
    // Asset-library items only go in multi-reference mode.
    const assets = mode === 'all_modal' ? card.assetRefs ?? [] : [];
    const room = (kind: AssetKind) => Math.max(0, capReferenceLimit(cap, mode, kind) - assets.filter((a) => a.kind === kind).length);
    const images = refs.filter((r) => r.role !== 'reference_video' && r.role !== 'reference_audio').slice(0, room('image'));
    const audio = refs.filter((r) => r.role === 'reference_audio').slice(0, room('audio'));
    const videos = refs.filter((r) => r.role === 'reference_video').slice(0, room('video'));
    kept = refs
      .filter((r) => images.includes(r) || videos.includes(r) || audio.includes(r))
      .map((r) => ({ ...r, view: card.mode === mode && isKling4(cap) ? r.view : undefined, role: r.role === 'reference_video' || r.role === 'reference_audio' ? r.role : 'reference_image' }));
  }
  let prompt = card.prompt;
  if (mode !== 'text_to_video') {
    for (const dropped of refs.filter((r) => !kept.some((k) => k.cardId === r.cardId))) prompt = withoutRefTag(prompt, dropped);
  }
  return { mode, prompt, references: kept };
}

/** Changing mode drops or re-roles references to fit the mode and the model's limit. */
export function videoModePatch(
  card: SpatialCard,
  mode: VideoTaskMode,
  maxRefs: number,
  ratio = card.ratio
): Partial<SpatialCard> {
  if (protocolOf(card.provider) === 'link42') return link42ModePatch(card, mode);
  if (protocolOf(card.provider) === 'heighliner') return capModePatch(card, cardCapability(card), mode);
  let references = (card.references ?? []).filter((r) => r.role !== 'reference_audio').slice(0, maxRefs);
  let nextRatio = ratio;
  if (mode === 'text_to_video') {
    references = [];
  } else if (mode === 'first_last_frame') {
    references = references
      .filter((r) => r.role !== 'reference_video')
      .slice(0, 2)
      .map((r, i) => ({ ...r, role: i === 0 ? 'first_frame' : 'last_frame' }));
    nextRatio = 'adaptive';
  } else {
    references = references.map((r) => ({ ...r, role: r.role === 'reference_video' ? r.role : 'reference_image' }));
  }
  return { mode, ratio: nextRatio, references };
}

/**
 * Switching a video card's model resets resolution and duration to what the model
 * supports, and moves to a mode it accepts (keeping attached images as frames when possible).
 */
export function videoModelPatch(card: SpatialCard, option: ModelOption): Partial<SpatialCard> {
  if (option.protocol === 'link42') return link42VideoModelPatch(card, option.provider, option.id);
  if (option.protocol === 'heighliner') return capVideoModelPatch(card, option);
  const def = resolveVideoModelDef(option.protocol, option.id);
  const current = card.mode ?? 'all_modal';
  let mode = current;
  if (def.modes && !def.modes.includes(current)) {
    const preferred: VideoTaskMode = (card.references?.length ?? 0) > 0 ? 'first_last_frame' : 'text_to_video';
    mode = def.modes.includes(preferred) ? preferred : def.modes[0];
  }
  const videoLimit = maxReferenceVideos(option.protocol, option.id);
  let videos = 0;
  const references = (card.references ?? []).filter(r => r.role !== 'reference_audio' && (r.role !== 'reference_video' || ++videos <= videoLimit));
  const prompt = (card.references ?? []).filter(r => !references.includes(r)).reduce((p,r) => withoutRefTag(p,r),card.prompt);
  const patch: Partial<SpatialCard> = {
    provider: option.provider,
    model: option.id,
    prompt,
    resolution: def.resolutions[0],
    duration: def.durations.includes(5) ? 5 : def.durations[0],
    ...videoModePatch({ ...card, provider: option.provider, model:option.id, prompt, references }, mode, def.maxRefs, def.ratios[0]),
  };
  // Asset-library items are Seedance's; keep what still fits the new model.
  patch.assetRefs = option.protocol === 'ark' ? fitAssetRefs({ ...card, ...patch }, def) : undefined;
  return patch;
}

/**
 * Switching a video card to a Heighliner model: values are fitted to its descriptor, the
 * mode moves to one its roles open, and references and asset items beyond its limits go.
 */
function capVideoModelPatch(card: SpatialCard, option: ModelOption): Partial<SpatialCard> {
  const cap = capabilityOf(option.provider, option.id);
  const modes = capVideoModes(cap);
  const current = card.mode ?? 'all_modal';
  const preferred: VideoTaskMode = (card.references?.length ?? 0) > 0 ? 'first_last_frame' : 'text_to_video';
  const mode = modes.includes(current) ? current : modes.includes(preferred) ? preferred : modes[0];
  const kinds = capAssetKinds(cap);
  const assetRefs = card.assetRefs?.filter((a) => kinds.includes(a.kind));
  const next: SpatialCard = { ...card, provider: option.provider, model: option.id, assetRefs };
  const patch: Partial<SpatialCard> = {
    provider: option.provider,
    model: option.id,
    videoReferType: undefined,
    capInputVersion: 1,
    ...capValuesPatch(modeCapability(cap,mode), { ...card, capParams: explicitVideoParams(card) }),
    ...capModePatch(next, cap, mode),
  };
  patch.assetRefs = mode === 'all_modal' ? fitAssetRefs({ ...next, ...patch }, capVideoDef(cap, option.id)) : assetRefs;
  return patch;
}

/** Removing a reference also removes its @图N tags from the prompt. */
export function removeReferencePatch(card: SpatialCard, refCardId: string): Partial<SpatialCard> {
  const ref = card.references?.find((r) => r.cardId === refCardId);
  const prompt = ref ? withoutRefTag(card.prompt, ref) : card.prompt;
  return { prompt, references: (card.references ?? []).filter((r) => r.cardId !== refCardId) };
}

/** e.g. "720p · 5s · 16:9"; "自适应" for adaptive duration. */
export function videoSpecSummary(card: SpatialCard): string {
  if (protocolOf(card.provider) === 'heighliner') {
    const v = sentParams(activeCapability(card), card);
    const duration = v.duration === undefined ? '' : v.duration === -1 ? '自适应时长' : `${v.duration}s`;
    const ratio = card.mode === 'first_last_frame' ? '随首帧' : v.aspect_ratio === 'adaptive' ? '自适应' : v.aspect_ratio;
    return [isSampleRun(card) ? '样片' : '', v.resolution, duration, ratio].filter(Boolean).join(' · ') || '模型默认';
  }
  const duration = card.duration === -1 ? '自适应时长' : `${card.duration ?? 5}s`;
  const ratio = card.mode === 'first_last_frame' ? '随首帧' : card.ratio;
  return [card.resolution, duration, ratio].filter(Boolean).join(' · ');
}

export const VIDEO_MODE_LABELS: Record<VideoTaskMode, { label: string; hint: string }> = {
  link42_frames: { label: '文生/首尾帧', hint: '没有参考视频。不连图是文生；第 1 张是首帧，第 2 张是尾帧' },
  link42_reference: { label: '参考创作', hint: '至少一段参考视频，连入的图作为参考图' },
  link42_edit: { label: '编辑', hint: '至少一段参考视频。Seedance 2.5 使用智能时长，比例跟随源视频' },
  link42_extend: { label: '延长', hint: '至少一段参考视频，向后延长' },
  link42_plain: { label: '提示词', hint: '这个模型只接受提示词' },
  link42_v1: { label: '文生', hint: 'Seedance 1.x：时长和分辨率写进提示词' },
  all_modal: { label: '多图参考', hint: '引用多张图片，在提示词里用 @图N 说明各自用途' },
  first_last_frame: { label: '首尾帧', hint: '第 1 张作为首帧，第 2 张（可选）作为尾帧，比例跟随首帧' },
  text_to_video: { label: '纯文字', hint: '只根据提示词生成，不使用参考图' },
  motion_control: { label: '动作控制', hint: '连入一张人物图与一段动作视频，在高级设置里选择人物朝向' },
  video_edit: { label: '视频编辑', hint: '连入 1 段要编辑的视频，按提示词修改画面（最多再带 4 张参考图），时长和比例以原视频为准' },
};

export const VIDEO_REFER_TYPE_LABELS: Record<VideoReferType, { label: string; hint: string }> = {
  base: { label: '编辑这段视频', hint: '在原视频上按提示词修改，时长和比例跟随原视频；最多再带 4 张参考图，生成结果不带声音' },
  feature: { label: '参考特征', hint: '借用原视频的运镜、动作或风格生成新视频；最多带 1 张图作为首帧，生成结果不带声音' },
};

// --- Asset library (Ark 素材库) -------------------------------------------------

export const ASSET_KIND_LABELS: Record<AssetKind, string> = { image: '图片', video: '视频', audio: '音频' };
/** The word the prompt uses for each kind, as for connected cards (图N, 视频N). */
const ASSET_PROMPT_NOUN: Record<AssetKind, string> = { image: '图', video: '视频', audio: '音频' };

/** Asset-library references: Seedance on Ark, and Heighliner models whose roles take asset IDs. */
export function supportsAssetRefs(card: SpatialCard): boolean {
  return assetKindsFor(card).length > 0;
}

/** Kinds of asset-library items the card's model takes by ID. */
export function assetKindsFor(card: SpatialCard): AssetKind[] {
  const protocol = protocolOf(card.provider ?? inferVideoProvider(card.model));
  if (protocol === 'ark') return ['image', 'video', 'audio'];
  if (protocol === 'heighliner') return capAssetKinds(cardCapability(card));
  return [];
}

/** "asset://asset-2026…" or "asset-2026…" → the bare ID; empty when the input is not a usable ID. */
export function normalizeAssetId(input: string): string {
  const id = input.trim().replace(/^asset:\/\//i, '').trim();
  return /^[\w.-]+$/.test(id) ? id : '';
}

/** How many references of `kind` the model takes in multi-reference mode, connected cards and assets together. */
export function kindLimit(card: SpatialCard, kind: AssetKind, def = videoModelDef(card)): number {
  if (protocolOf(card.provider) === 'heighliner') return capReferenceLimit(cardCapability(card), 'all_modal', kind);
  if (kind === 'video') return maxReferenceVideos(protocolOf(card.provider ?? inferVideoProvider(card.model)), card.model);
  if (kind === 'audio') return def.maxAudioRefs ?? 0;
  return def.maxRefs;
}

/** References per kind that come from connected cards. */
function connectedCounts(card: SpatialCard): Record<AssetKind, number> {
  const refs = card.references ?? [];
  const videos = refs.filter((r) => r.role === 'reference_video').length;
  const audio = refs.filter((r) => r.role === 'reference_audio').length;
  return { image: refs.length - videos - audio, video: videos, audio };
}

/** References of `kind` the card sends: connected cards plus asset-library items. */
export function referenceCount(card: SpatialCard, kind: AssetKind): number {
  return connectedCounts(card)[kind] + (card.assetRefs ?? []).filter((a) => a.kind === kind).length;
}

/**
 * The name the prompt uses for an asset, e.g. 视频1 or 图3. Seedance numbers each kind
 * in request order, and assets follow the connected cards of their kind.
 */
export function assetPromptName(card: SpatialCard, asset: AssetRef): string {
  const sameKind = (card.assetRefs ?? []).filter((a) => a.kind === asset.kind);
  return `${ASSET_PROMPT_NOUN[asset.kind]}${connectedCounts(card)[asset.kind] + sameKind.indexOf(asset) + 1}`;
}

/** Drops asset references beyond what the model takes, per kind, keeping the earliest. */
function fitAssetRefs(card: SpatialCard, def: VideoModelDef): AssetRef[] | undefined {
  if (!card.assetRefs?.length) return card.assetRefs;
  const connected = connectedCounts(card);
  const used: Record<AssetKind, number> = { image: 0, video: 0, audio: 0 };
  const kept = card.assetRefs.filter((a) => connected[a.kind] + ++used[a.kind] <= kindLimit(card, a.kind, def));
  return kept.length ? kept : undefined;
}

/** Adding an asset reference; a text-only card switches to multi-reference mode, as connecting an image does. */
export function addAssetRefPatch(
  card: SpatialCard,
  input: string,
  kind: AssetKind
): { ok: true; patch: Partial<SpatialCard> } | { ok: false; reason: string } {
  if (!supportsAssetRefs(card)) return { ok: false, reason: '素材库只支持火山方舟的 Seedance 模型' };
  if (!assetKindsFor(card).includes(kind)) return { ok: false, reason: `${card.model} 的${ASSET_KIND_LABELS[kind]}参考不支持素材 ID` };
  const assetId = normalizeAssetId(input);
  if (!assetId) return { ok: false, reason: '请填入素材 ID，例如 asset-20260401123823-6d4x2' };
  const assets = card.assetRefs ?? [];
  if (assets.some((a) => a.assetId === assetId)) return { ok: false, reason: '这个素材已经添加过了' };

  const mode = card.mode ?? 'all_modal';
  if (mode === 'first_last_frame') return { ok: false, reason: '素材库参考需要「多图参考」模式' };
  const def = videoModelDef(card);
  const limit = kindLimit(card, kind, def);
  if (referenceCount(card, kind) >= limit) {
    return {
      ok: false,
      reason:
        limit === 0
          ? `${def.name} 不支持参考${ASSET_KIND_LABELS[kind]}`
          : `${def.name} 最多 ${limit} 个参考${ASSET_KIND_LABELS[kind]}（含连入的卡片）`,
    };
  }
  return { ok: true, patch: { mode: 'all_modal', assetRefs: [...assets, { assetId, kind }] } };
}

export function removeAssetRefPatch(card: SpatialCard, assetId: string): Partial<SpatialCard> {
  const assetRefs = (card.assetRefs ?? []).filter((a) => a.assetId !== assetId);
  return { assetRefs: assetRefs.length ? assetRefs : undefined };
}
