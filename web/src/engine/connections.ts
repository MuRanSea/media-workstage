import { maxReferenceVideos, resolveVideoModelDef, type ReferenceItem, type SpatialCard } from '../types/canvas.ts';
import { inferVideoProvider } from './videoCompiler.ts';
import { protocolOf } from './providers.ts';
import { mentionsTag, refTag, withoutRefTag } from './refTags.ts';
import { MJ_MAX_REFERENCES, isMidjourney } from './midjourney.ts';
import { capReferenceLimit, capVideoModes, cardCapability, isHeighliner, slotLimit } from './capability.ts';
import { nextView, viewLabel } from './model3d.ts';
import { isKling4 } from './heighlinerRules.ts';
import { seedreamMaxReferences } from './cardParams.ts';
import { link42RefCaps } from './link42.ts';

export type ConnectResult =
  | { ok: true; patch: Partial<SpatialCard> }
  | { ok: false; reason: string };

/**
 * Which cards expose an output port (can be dragged from): result cards, uploads
 * included. Generation cards hold no output, and nothing takes a 3D model.
 */
export function hasOutputPort(card: SpatialCard): boolean {
  return card.role === 'result' && card.type !== '3d' && !(card.textRunId && card.status !== 'succeeded');
}

/** Which cards expose input slots (can be dropped on): generation cards. Results are finished. */
export function hasInputPort(card: SpatialCard): boolean {
  return card.role === 'generation' && card.type !== 'upload';
}

/** How many images a text card sends to its LLM (internal/llm.MaxImages). */
export const TEXT_MAX_IMAGES = 6;

/**
 * Works out what dragging a line from `source` onto `target` means and returns the
 * patch for the target card:
 *   text  → image/video/text : the text card's output becomes the target's prompt
 *   image → video       : the image becomes a reference (as "+ 引入" does)
 *   video → video       : the video becomes a reference video
 *   upload → video      : the uploaded image or video becomes a reference
 *   image → Midjourney image card (uploads included): a reference image to imagine or blend from
 *   image → text        : the image goes to the LLM with the prompt (uploads included)
 *   image → 3D          : the image shows one view of the object (uploads included)
 */
export function connectCards(source: SpatialCard, target: SpatialCard): ConnectResult {
  if (source.id === target.id) return { ok: false, reason: '不能连接到自己' };
  if (source.role === 'generation') return { ok: false, reason: '生成卡没有输出端口，请从它的结果卡连线' };
  if (target.role === 'result') return { ok: false, reason: '结果卡没有输入端口' };
  if (source.type === '3d') return { ok: false, reason: '3D 结果卡不能连接到其他卡片' };

  if (source.type === 'text') {
    if (source.textRunId && source.status !== 'succeeded') return { ok: false, reason: '文本未完成，不能作为提示词' };
    if (target.promptSourceId === source.id) return { ok: false, reason: '已经连接过了' };
    return { ok: true, patch: { promptSourceId: source.id } };
  }

  if (source.gatewayFile && target.provider !== source.gatewayFile.provider) return { ok: false, reason: '平台文件只能连接到同一网关服务商下的模型' };
  if (source.type === 'upload' && source.mediaKind === 'audio') {
    if (target.type === 'video' && protocolOf(target.provider) === 'link42') {
      const refs = target.references ?? [];
      if (refs.some((r) => r.cardId === source.id)) return { ok: false, reason: '已经连接过了' };
      const caps = link42RefCaps(target.model, 'link42_reference', target.provider);
      const used = refs.filter((ref) => ref.role === 'reference_audio').length;
      if (!caps.audio || used >= caps.audio) return { ok: false, reason: caps.audio ? `最多 ${caps.audio} 段参考音频` : '当前模型不支持参考音频' };
      const ref = taggedRef(source, 'reference_audio');
      if ('ok' in ref) return ref;
      const mode = target.mode === 'link42_edit' || target.mode === 'link42_extend' ? target.mode : 'link42_reference';
      return { ok: true, patch: { mode, references: [...refs, ref] } };
    }
    if (target.type !== 'video' || !isHeighliner(target.provider)) return { ok: false, reason: '音频只能连接到支持音频引用的视频卡片' };
    const refs = target.references ?? [];
    if (refs.some((r) => r.cardId === source.id)) return { ok: false, reason: '已经连接过了' };
    if (target.mode && target.mode !== 'all_modal' && target.mode !== 'text_to_video') return { ok: false, reason: '参考音频请先切换到「多图参考」' };
    const limit = capReferenceLimit(cardCapability(target), 'all_modal', 'audio');
    const used = refs.filter((ref) => ref.role === 'reference_audio').length + (target.assetRefs ?? []).filter((ref) => ref.kind === 'audio').length;
    if (!limit || used >= limit) return { ok: false, reason: limit ? `最多 ${limit} 段参考音频` : '当前模型不支持参考音频' };
    const ref = taggedRef(source, 'reference_audio');
    if ('ok' in ref) return ref;
    return { ok: true, patch: { mode: 'all_modal', references: [...refs, ref] } };
  }
  const isImage = source.type === 'image' || (source.type === 'upload' && source.mediaKind !== 'video');
  if (target.type === 'text') {
    if (!isImage) return { ok: false, reason: '文本卡片只接收图片，不接收视频' };
    return attachImageToText(source, target);
  }
  if (target.type === '3d') {
    if (!isImage) return { ok: false, reason: '3D 卡片只接收图片' };
    return attachImageTo3D(source, target);
  }
  if (isImage && target.type === 'image') {
    if (isHeighliner(target.provider)) return attachImageToCapImage(source, target);
    if (protocolOf(target.provider ?? 'ark') === 'ark') return attachImageToSeedream(source, target);
    if (!isMidjourney(target)) return { ok: false, reason: '当前模型不支持连入参考图' };
    return attachImageToMidjourney(source, target);
  }

  if (source.type === 'upload') {
    if (target.type !== 'video') return { ok: false, reason: '上传的视频只能连接到视频卡片' };
    return source.mediaKind === 'video' ? attachVideoToVideo(source, target) : attachImageToVideo(source, target);
  }

  if (source.type === 'image') return attachImageToVideo(source, target);

  if (target.type !== 'video') return { ok: false, reason: '视频只能连接到视频卡片' };
  return attachVideoToVideo(source, target);
}

function attachImageToVideo(image: SpatialCard, video: SpatialCard): ConnectResult {
  const refs = video.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  if (isHeighliner(video.provider)) return attachImageToCapVideo(image, video);

  const provider = video.provider ?? inferVideoProvider(video.model);
  const def = resolveVideoModelDef(protocolOf(provider), video.model);
  const supports = (m: NonNullable<SpatialCard['mode']>) => !def.modes || def.modes.includes(m);

  // A text-only card switches to a mode that takes images.
  let mode = video.mode ?? 'all_modal';
  let ratio = video.ratio;
  if (mode === 'text_to_video') {
    mode = supports('all_modal') ? 'all_modal' : 'first_last_frame';
    if (mode === 'first_last_frame') ratio = 'adaptive';
  }

  const limit = mode === 'first_last_frame' ? Math.min(2, def.maxRefs) : def.maxRefs;
  if (refs.length >= limit) {
    return { ok: false, reason: `${def.name} 在当前模式下最多 ${limit} 张参考图` };
  }

  const role: ReferenceItem['role'] =
    mode === 'first_last_frame' ? (refs.length === 0 ? 'first_frame' : 'last_frame') : 'reference_image';
  if (image.tagIndex === undefined) return { ok: false, reason: '这张图片卡没有 @图 编号，无法引用' };
  const newRef: ReferenceItem = {
    cardId: image.id,
    tagIndex: image.tagIndex,
    role,
    label: image.title.slice(0, 10),
  };
  const tag = refTag(newRef);
  const prompt = mentionsTag(video.prompt, tag) ? video.prompt : `${video.prompt} ${tag}`.trim();

  return { ok: true, patch: { mode, ratio, prompt, references: [...refs, newRef] } };
}

/** A 3D card takes one image per view; the first free view is assigned (主图 first) and can be changed in the panel. */
function attachImageTo3D(image: SpatialCard, card: SpatialCard): ConnectResult {
  const refs = card.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  if (image.tagIndex === undefined) return { ok: false, reason: '这张图片卡没有 @图 编号，无法引用' };
  const { view, views } = nextView(card);
  if (!view) {
    return { ok: false, reason: `${card.model || '当前模型'} 最多 ${views.length} 张参考图（${views.map(viewLabel).join('、')}各一张）` };
  }
  const newRef: ReferenceItem = { cardId: image.id, tagIndex: image.tagIndex, role: 'reference_image', label: image.title.slice(0, 10), view };
  return { ok: true, patch: { references: [...refs, newRef] } };
}

/** A Midjourney card takes up to 5 images; its prompt does not name them, so no tag is added. */
function attachImageToMidjourney(image: SpatialCard, card: SpatialCard): ConnectResult {
  const refs = card.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  if (refs.length >= MJ_MAX_REFERENCES) return { ok: false, reason: `Midjourney 最多 ${MJ_MAX_REFERENCES} 张参考图` };
  if (image.tagIndex === undefined) return { ok: false, reason: '这张图片卡没有 @图 编号，无法引用' };
  const newRef: ReferenceItem = { cardId: image.id, tagIndex: image.tagIndex, role: 'reference_image', label: image.title.slice(0, 10) };
  return { ok: true, patch: { references: [...refs, newRef] } };
}

/** A Seedream card takes up to 10 (5.0 pro / flash) or 14 reference images (one in layer decomposition); the prompt names them with @图N. */
function attachImageToSeedream(image: SpatialCard, card: SpatialCard): ConnectResult {
  const refs = card.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  if (card.imageMode === 'layer_decomp') {
    if (refs.length >= 1) return { ok: false, reason: '拆分图层只能连入一张图片' };
  } else if (refs.length >= seedreamMaxReferences(card.model)) {
    return { ok: false, reason: `当前模型最多 ${seedreamMaxReferences(card.model)} 张参考图` };
  }
  const ref = taggedRef(image, 'reference_image');
  if ('ok' in ref) return ref;
  return { ok: true, patch: { prompt: withTag(card.prompt, ref), references: [...refs, ref] } };
}

/** A text card sends its images to the LLM in order; the tag lets the prompt name one ("描述 @图1"). */
function attachImageToText(image: SpatialCard, card: SpatialCard): ConnectResult {
  const refs = card.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  if (refs.length >= TEXT_MAX_IMAGES) return { ok: false, reason: `文本卡片最多 ${TEXT_MAX_IMAGES} 张参考图` };
  if (image.tagIndex === undefined) return { ok: false, reason: '这张图片卡没有 @图 编号，无法引用' };
  const newRef: ReferenceItem = { cardId: image.id, tagIndex: image.tagIndex, role: 'reference_image', label: image.title.slice(0, 10) };
  const tag = refTag(newRef);
  const prompt = mentionsTag(card.prompt, tag) ? card.prompt : `${card.prompt} ${tag}`.trim();
  return { ok: true, patch: { prompt, references: [...refs, newRef] } };
}

/** A reference video only goes to models that take one (Ark's Seedance) in the multi-reference mode. */
function attachVideoToVideo(clip: SpatialCard, video: SpatialCard): ConnectResult {
  const refs = video.references ?? [];
  if (refs.some((r) => r.cardId === clip.id)) return { ok: false, reason: '已经连接过了' };
  if (isHeighliner(video.provider)) return attachVideoToCapVideo(clip, video);

  const provider = video.provider ?? inferVideoProvider(video.model);
  const protocol = protocolOf(provider);
  const def = resolveVideoModelDef(protocol, video.model);
  const maxVideos = maxReferenceVideos(protocol, video.model);
  if (maxVideos === 0) return { ok: false, reason: `${def.name} 不支持参考视频，请换用 Seedance、Kling Omni 或 MiniMax H3` };
  if (refs.filter((r) => r.role === 'reference_video').length >= maxVideos) {
    return { ok: false, reason: `${def.name} 最多 ${maxVideos} 个参考视频` };
  }

  const mode = video.mode ?? 'all_modal';
  if (mode === 'first_last_frame') return { ok: false, reason: '首尾帧模式不能带参考视频，请先切换到「多图参考」' };
  if (refs.length >= def.maxRefs) return { ok: false, reason: `${def.name} 最多 ${def.maxRefs} 个参考素材` };

  if (clip.tagIndex === undefined) return { ok: false, reason: '这段视频没有 @视频 编号，无法引用' };
  const newRef: ReferenceItem = {
    cardId: clip.id,
    tagIndex: clip.tagIndex,
    role: 'reference_video',
    label: clip.title.slice(0, 10),
  };
  const tag = refTag(newRef);
  const prompt = mentionsTag(video.prompt, tag) ? video.prompt : `${video.prompt} ${tag}`.trim();
  return { ok: true, patch: { mode: 'all_modal', prompt, references: [...refs, newRef] } };
}

// --- Heighliner: limits come from the model's reference roles (ADR 0010) ---------------

function taggedRef(source: SpatialCard, role: ReferenceItem['role']): ConnectResult | ReferenceItem {
  if (source.tagIndex === undefined) {
    return { ok: false, reason: role === 'reference_video' ? '这段视频没有 @视频 编号，无法引用' : '这张图片卡没有 @图 编号，无法引用' };
  }
  return { cardId: source.id, tagIndex: source.tagIndex, role, label: source.title.slice(0, 10) };
}

function withTag(prompt: string, ref: ReferenceItem): string {
  const tag = refTag(ref);
  return mentionsTag(prompt, tag) ? prompt : `${prompt} ${tag}`.trim();
}

/** A Heighliner image card takes images as `reference`, up to the role's max_count. */
function attachImageToCapImage(image: SpatialCard, card: SpatialCard): ConnectResult {
  const refs = card.references ?? [];
  if (refs.some((r) => r.cardId === image.id)) return { ok: false, reason: '已经连接过了' };
  const limit = slotLimit(cardCapability(card), 'reference', 'image');
  if (limit === 0) return { ok: false, reason: `${card.model} 不支持参考图` };
  if (refs.length >= limit) return { ok: false, reason: `${card.model} 最多 ${limit} 张参考图` };
  const ref = taggedRef(image, 'reference_image');
  if ('ok' in ref) return ref;
  return { ok: true, patch: { prompt: withTag(card.prompt, ref), references: [...refs, ref] } };
}

/** Images a Heighliner video card already sends in `mode`: connected ones, plus image assets in multi-reference mode. */
function imagesUsed(video: SpatialCard, mode: NonNullable<SpatialCard['mode']>): number {
  const refs = video.references ?? [];
  if (mode === 'first_last_frame') return refs.length;
  const assets = mode === 'all_modal' ? (video.assetRefs ?? []).filter((a) => a.kind === 'image').length : 0;
  return refs.filter((r) => r.role !== 'reference_video' && r.role !== 'reference_audio').length + assets;
}

function attachImageToCapVideo(image: SpatialCard, video: SpatialCard): ConnectResult {
  const refs = video.references ?? [];
  const cap = cardCapability(video);
  const modes = capVideoModes(cap);
  let mode = video.mode ?? 'all_modal';
  // A text-only card (or one on a mode the model lacks) moves to a mode whose roles take images.
  if (mode === 'text_to_video' || !modes.includes(mode)) {
    if (modes.includes('all_modal') && capReferenceLimit(cap, 'all_modal', 'image') > 0) mode = 'all_modal';
    else if (modes.includes('first_last_frame')) mode = 'first_last_frame';
    else return { ok: false, reason: `${video.model} 不支持参考图` };
  }
  const limit = capReferenceLimit(cap, mode, 'image');
  if (imagesUsed(video, mode) >= limit) {
    return { ok: false, reason: limit === 0 ? `${video.model} 在当前模式下不支持参考图` : `${video.model} 在当前模式下最多 ${limit} 张参考图` };
  }
  const role: ReferenceItem['role'] =
    mode === 'first_last_frame' ? (refs.length === 0 ? 'first_frame' : 'last_frame') : 'reference_image';
  const ref = taggedRef(image, role);
  if ('ok' in ref) return ref;
  const nextRefs = [...refs, ref];
  if (isKling4(cap) && mode === 'first_last_frame') {
    ref.view = refs.length === 0 ? 'first_frame' : refs.length === 1 ? 'last_frame' : 'middle_frame';
    const tail = nextRefs.findIndex((r) => r.view === 'last_frame' || (r !== ref && r.role === 'last_frame' && !r.view));
    if (ref.view === 'middle_frame' && tail >= 0) nextRefs.splice(tail, 0, nextRefs.pop()!);
  }
  return { ok: true, patch: { mode, prompt: withTag(video.prompt, ref), references: nextRefs } };
}

function attachVideoToCapVideo(clip: SpatialCard, video: SpatialCard): ConnectResult {
  const refs = video.references ?? [];
  const cap = cardCapability(video);
  // Editing a video: the clip is the one to edit, and the card stays in its mode.
  if (video.mode && ['video_edit', 'motion_control'].includes(video.mode) && capVideoModes(cap).includes(video.mode)) {
    const used = refs.filter((r) => r.role === 'reference_video').length;
    if (used >= capReferenceLimit(cap, video.mode, 'video')) return { ok: false, reason: video.mode === 'video_edit' && !isKling4(cap) ? '视频编辑只能连入 1 段待编辑视频' : '已达到当前模式的参考视频上限' };
    const ref = taggedRef(clip, 'reference_video');
    if ('ok' in ref) return ref;
    return { ok: true, patch: { prompt: withTag(video.prompt, ref), references: [...refs, ref] } };
  }
  const limit = capReferenceLimit(cap, 'all_modal', 'video');
  if (limit === 0 || !capVideoModes(cap).includes('all_modal')) return { ok: false, reason: `${video.model} 不支持参考视频` };
  if ((video.mode ?? 'all_modal') === 'first_last_frame') {
    return { ok: false, reason: '首尾帧模式不能带参考视频，请先切换到「多图参考」' };
  }
  const used = refs.filter((r) => r.role === 'reference_video').length + (video.assetRefs ?? []).filter((a) => a.kind === 'video').length;
  if (used >= limit) return { ok: false, reason: `${video.model} 最多 ${limit} 个参考视频` };
  const ref = taggedRef(clip, 'reference_video');
  if ('ok' in ref) return ref;
  return { ok: true, patch: { mode: 'all_modal', prompt: withTag(video.prompt, ref), references: [...refs, ref] } };
}

/** The prompt a card actually generates with: its linked text card's output, if any. */
export function effectivePrompt(card: SpatialCard, cards: SpatialCard[]): string {
  if (!card.promptSourceId) return card.prompt;
  const source = cards.find((c) => c.id === card.promptSourceId);
  if (source?.textRunId && source.status !== 'succeeded') return '';
  return source?.textOutput?.trim() ? source.textOutput.trim() : card.prompt;
}

/**
 * Throws when a linked text card is still running or has no output yet, so the
 * user is told instead of silently using the old prompt.
 */
export function withEffectivePrompt(card: SpatialCard, cards: SpatialCard[]): SpatialCard {
  if (!card.promptSourceId) return card;
  const source = cards.find((c) => c.id === card.promptSourceId);
  if (!source) return { ...card, promptSourceId: undefined };
  if (source.status === 'queued' || source.status === 'running') {
    throw new Error(`连接的文本卡片「${source.title}」还在生成中，请等它完成后再生成`);
  }
  if (source.textRunId && source.status !== 'succeeded') throw new Error('连接的文本未完成，不能作为提示词');
  if (!source.textOutput?.trim()) {
    throw new Error(`连接的文本卡片「${source.title}」还没有生成内容，请先生成文本`);
  }
  return { ...card, prompt: source.textOutput.trim() };
}

/**
 * `cards` without the cards in `ids`, and without the prompt sources and references
 * that pointed at them. Result cards of a deleted generation card stay, standalone.
 */
export function removeCards(cards: SpatialCard[], ids: Iterable<string>): SpatialCard[] {
  const gone = new Set(ids);
  return cards
    .filter((c) => !gone.has(c.id))
    .map((c) => {
      const dropped = c.references?.filter((r) => gone.has(r.cardId)) ?? [];
      const promptSourceId = c.promptSourceId && gone.has(c.promptSourceId) ? undefined : c.promptSourceId;
      const sourceId = c.sourceId && gone.has(c.sourceId) ? undefined : c.sourceId;
      if (!dropped.length && promptSourceId === c.promptSourceId && sourceId === c.sourceId) return c;
      // A deleted reference's tag leaves the prompt, as when it is disconnected: left in,
      // it would be sent as 图N and name whichever image is Nth.
      const prompt = dropped.reduce((text, ref) => withoutRefTag(text, ref), c.prompt);
      return { ...c, prompt, references: c.references?.filter((r) => !gone.has(r.cardId)), promptSourceId, sourceId };
    });
}
