import type { Protocol, ProviderConfigItem, ProviderId } from '../services/api.ts';
import { IMAGE_MODELS, VIDEO_MODELS, isAPIMartVideoModel } from '../types/canvas.ts';
import { protocolOf, providerName } from './providers.ts';

export type MediaKind = 'image' | 'video' | 'text' | '3d';

/** Protocols whose backend adapter can run every model of each kind (text = LLM chat). */
export const READY_PROTOCOLS: Record<MediaKind, ReadonlySet<Protocol>> = {
  image: new Set<Protocol>(['ark', 'openai_compatible', 'gemini', 'apimart', 'midjourney', 'heighliner', 'kling', 'link42']),
  video: new Set<Protocol>(['ark', 'minimax', 'heighliner', 'kling', 'link42']),
  text: new Set<Protocol>(['ark', 'minimax', 'openai_compatible', 'anthropic', 'gemini', 'apimart', 'heighliner', 'link42']),
  '3d': new Set<Protocol>(['heighliner']),
};

/** Bound model type each card kind draws from; text cards use chat (LLM) models. */
const MODEL_TYPE: Record<MediaKind, string> = { image: 'image', video: 'video', text: 'chat', '3d': '3d' };

function readyFor(kind: MediaKind, protocol: Protocol | undefined, modelId: string): boolean {
  if (!protocol) return false;
  if (READY_PROTOCOLS[kind].has(protocol)) return true;
  // APIMart video is limited to Kling and MiniMax-H3 for now.
  return kind === 'video' && protocol === 'apimart' && isAPIMartVideoModel(modelId);
}

/** Whether the backend can run this model on this provider. */
export function isModelReady(kind: MediaKind, provider: ProviderId, modelId: string): boolean {
  return readyFor(kind, protocolOf(provider), modelId);
}

// Preset Ark and MiniMax run against a mock adapter without a key, so they are always offered.
const MOCK_PROTOCOLS: ReadonlySet<Protocol> = new Set<Protocol>(['ark', 'minimax']);

/** Whether a provider generates (mock) media before it has a key. */
export function runsMockedWithoutKey(p: Pick<ProviderConfigItem, 'preset' | 'protocol'>): boolean {
  return p.preset && MOCK_PROTOCOLS.has(p.protocol);
}

export interface ModelOption {
  provider: ProviderId;
  protocol: Protocol;
  id: string;
  /** Friendly name for known built-in models (Seedream / Seedance / MiniMax), else the model ID. */
  label: string;
  tag?: string;
  /** False when the backend cannot run this model yet: listed, but not selectable. */
  ready: boolean;
}

export interface ProviderGroup {
  provider: ProviderId;
  protocol: Protocol;
  name: string;
  options: ModelOption[];
  /** True when at least one of the provider's models can run. */
  ready: boolean;
}

function optionFor(kind: MediaKind, provider: ProviderId, protocol: Protocol, id: string): ModelOption {
  // Heighliner routes vendor models under their own IDs, so a matching built-in model lends its name.
  const relayed = protocol === 'heighliner';
  const known =
    kind === '3d'
      ? undefined
      : kind === 'image'
      ? protocol === 'ark' || relayed
        ? IMAGE_MODELS.find((m) => m.id === id)
        : undefined
      : VIDEO_MODELS.find((m) => m.id === id && (relayed || m.protocol === protocol));
  return { provider, protocol, id, label: known?.name ?? id, tag: known?.tag, ready: readyFor(kind, protocol, id) };
}

function group(kind: MediaKind, provider: ProviderId, protocol: Protocol, name: string, ids: string[]): ProviderGroup {
  const options = ids.map((id) => optionFor(kind, provider, protocol, id));
  return { provider, protocol, name, options, ready: options.some((o) => o.ready) };
}

/**
 * Builds a card's provider → model choices from provider config: every configured
 * provider (plus preset Ark / MiniMax, which run mocked) with bound models of this kind.
 * Before config has loaded, falls back to the built-in models.
 */
export function buildProviderGroups(providers: ProviderConfigItem[], kind: MediaKind): ProviderGroup[] {
  if (providers.length === 0) {
    if (kind === 'text' || kind === '3d') return [];
    if (kind === 'image') {
      return [group('image', 'ark', 'ark', providerName('ark'), IMAGE_MODELS.map((m) => m.id))];
    }
    return (['ark', 'minimax'] as const).map((p) =>
      group('video', p, p, providerName(p), VIDEO_MODELS.filter((m) => m.protocol === p).map((m) => m.id))
    );
  }

  const groups: ProviderGroup[] = [];
  for (const p of providers) {
    // Mock adapters only generate images and videos; text and 3D cards need a real key.
    if (!p.is_configured && (kind === 'text' || kind === '3d' || !runsMockedWithoutKey(p))) continue;
    const ids = p.models.filter((m) => m.type === MODEL_TYPE[kind]).map((m) => m.id);
    if (ids.length > 0) groups.push(group(kind, p.id, p.protocol, p.name, ids));
  }
  return groups;
}

/** Shown wherever a card's provider no longer exists. */
export const MISSING_PROVIDER_HINT = '服务商已不存在，请重新选择';

/**
 * Whether a provider a card references is gone: config has loaded and no longer lists it
 * (it was deleted, or the project was opened on a machine without it). Cards keep the ID
 * and model until the user picks another provider; nothing is migrated automatically.
 */
export function isProviderMissing(providers: ProviderConfigItem[], provider: ProviderId | undefined): boolean {
  return provider !== undefined && providers.length > 0 && !providers.some((p) => p.id === provider);
}

/** Finds the option for a card's provider + model, if that provider still offers it. */
export function findModelOption(
  groups: ProviderGroup[],
  provider: ProviderId,
  modelId: string
): ModelOption | undefined {
  return groups.find((g) => g.provider === provider)?.options.find((o) => o.id === modelId);
}
