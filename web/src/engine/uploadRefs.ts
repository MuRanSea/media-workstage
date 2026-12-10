import type { Protocol } from '../services/api.ts';
import type { SpatialCard, UploadKind } from '../types/canvas.ts';

const nowSeconds = () => Date.now() / 1000;

/** What a card that can be sent as a reference holds: video results are videos, uploads say which. */
export function mediaKindOf(card: SpatialCard): UploadKind {
  return card.type === 'video' ? 'video' : card.type === 'upload' ? card.mediaKind ?? 'image' : 'image';
}

function isImageResult(card: SpatialCard): boolean {
  return card.type === 'image' && card.role === 'result';
}

/**
 * Whether a card offers "上传素材库 / 获取链接": every finished image or video result, like
 * an upload card. What was generated decides it, not where the file came from: a
 * provider's own image URL expires within a day and never gives an asset id.
 */
export function offersUpload(card: SpatialCard): boolean {
  if (card.type === 'upload') return mediaKindOf(card) !== 'audio';
  return card.role === 'result' && (card.type === 'image' || card.type === 'video') && card.status === 'succeeded' && !!card.resultUrl;
}

/** Whether a video card should send what was uploaded for this card instead of its saved file. */
export function sendsUploadedCopy(card: SpatialCard): boolean {
  if (card.type === 'upload' || card.type === 'video') return true;
  return isImageResult(card) && !!(card.assetId || card.fileUrl || card.uploadRefMode);
}

/** An asset reference (asset://<id>) is only usable once the platform approved it. */
export function assetUri(card: SpatialCard): string | undefined {
  return card.assetId && card.assetStatus === 'Active' ? `asset://${card.assetId}` : undefined;
}

/** The uploaded download URL while it has not expired. */
export function liveFileUrl(card: SpatialCard): string | undefined {
  return card.fileUrl && (!card.fileExpiresAt || card.fileExpiresAt > nowSeconds() + 60) ? card.fileUrl : undefined;
}

/** Only Ark (Seedance) understands asset://; every other protocol needs a download URL. */
export function supportsAssetId(protocol: Protocol): boolean {
  return protocol === 'ark';
}

/** Protocols whose adapter uploads a referenced project file itself, so any saved file can go. */
export function uploadsLocalFiles(protocol: Protocol): boolean {
  return protocol === 'heighliner' || protocol === 'link42';
}

function assetProblem(card: SpatialCard): string {
  if (!card.assetId) return `卡片「${card.title}」选了「素材 ID」，但还没有上传到素材库`;
  if (card.assetStatus === 'Failed') return `卡片「${card.title}」的素材审核未通过：${card.assetError ?? '未知原因'}`;
  return `卡片「${card.title}」的素材还在审核中，请稍后再试`;
}

function urlProblem(card: SpatialCard): string {
  return card.fileUrl
    ? `卡片「${card.title}」的链接已过期，请重新获取链接`
    : `卡片「${card.title}」选了「链接」，但还没有获取链接`;
}

/**
 * What a video card sends for an upload card or a video result card. The card's own choice wins
 * (uploadRefMode); with none, Ark gets the asset id once approved, everything else the
 * download URL, and an image that was never uploaded falls back to the saved file.
 * Throws a message telling the user what to do when the choice cannot be honoured.
 */
export function uploadReference(
  card: SpatialCard,
  protocol: Protocol,
  assetOk = supportsAssetId(protocol)
): { url?: string; localPath?: string } {
  if (card.gatewayFile) throw new Error(`卡片「${card.title}」已选用原服务商的平台文件；请切回原服务商，或先移除平台引用再使用本地文件`);
  const choice = card.uploadRefMode;

  if (choice === 'asset') {
    if (!assetOk) {
      throw new Error(`卡片「${card.title}」选了「素材 ID」，但该模型只支持链接（素材 ID 仅 Seedance 可用），请改选「链接」`);
    }
    const uri = assetUri(card);
    if (!uri) throw new Error(assetProblem(card));
    return { url: uri };
  }
  if (choice === 'url') {
    const url = liveFileUrl(card);
    if (url) return { url };
    // An image can still go as its saved file; the provider side gets it a fresh link.
    if (card.fileUrl && mediaKindOf(card) === 'image' && card.resultUrl) return { localPath: card.resultUrl };
    throw new Error(urlProblem(card));
  }

  const url = (supportsAssetId(protocol) ? assetUri(card) : undefined) ?? liveFileUrl(card);
  if (url) return { url };
  const kind = mediaKindOf(card);
  if (!card.resultUrl) {
    throw new Error(card.type === 'upload' ? `卡片「${card.title}」还没有选择${{ video: '视频', image: '图片', audio: '音频' }[kind]}` : `卡片「${card.title}」还没有生成完成`);
  }
  // Heighliner uploads the project's own file to the gateway, videos included.
  if (uploadsLocalFiles(protocol)) return { localPath: card.resultUrl };
  if (kind === 'video') {
    if (supportsAssetId(protocol) && card.assetId && card.assetStatus !== 'Active') throw new Error(assetProblem(card));
    throw new Error(
      supportsAssetId(protocol)
        ? `视频不能内联发送：请先在卡片「${card.title}」上传到素材库或获取链接`
        : `该模型需要视频的公网链接：请先在卡片「${card.title}」点「获取链接」`
    );
  }
  return { localPath: card.resultUrl };
}

export type UploadRefKind = 'asset' | 'url' | 'local' | 'file-id';

/** Which of the card's copies a video card on `protocol` would send, or undefined when none is usable yet. */
export function uploadRefKind(card: SpatialCard, protocol: Protocol): UploadRefKind | undefined {
  if (card.gatewayFile) {
    if (protocol !== 'heighliner' || (card.gatewayFile.expiresAt && card.gatewayFile.expiresAt <= nowSeconds())) return undefined;
    return card.gatewayFile.assetId ? 'asset' : 'file-id';
  }
  try {
    const ref = uploadReference(card, protocol);
    if (ref.localPath) return 'local';
    return ref.url?.startsWith('asset://') ? 'asset' : 'url';
  } catch {
    return undefined;
  }
}

export const UPLOAD_REF_LABELS: Record<UploadRefKind, string> = { asset: '素材 ID', url: '链接', local: '本地文件', 'file-id': '平台文件 ID' };
