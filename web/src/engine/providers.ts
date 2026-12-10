import type { CapabilityDescriptor, Link42Catalog, Protocol, ProviderConfigItem, ProviderId } from '../services/api.ts';
import { documentedCapability } from './heighlinerRules.ts';

/**
 * Provider → Protocol lookup. Cards store only a provider ID; everything that depends on
 * the API dialect (Seedream rules, MiniMax limits, which card kinds can run) asks for the
 * provider's protocol here. Preset providers keep fixed IDs, so they resolve even before
 * the channel config has loaded; other providers resolve once it has.
 */

const PRESETS: Record<string, { protocol: Protocol; name: string }> = {
  ark: { protocol: 'ark', name: '火山方舟' },
  minimax: { protocol: 'minimax', name: 'MiniMax 官方' },
  kling: { protocol: 'kling', name: '可灵' },
  midjourney: { protocol: 'midjourney', name: 'Midjourney' },
  google: { protocol: 'gemini', name: 'Google' },
  openai: { protocol: 'openai_compatible', name: 'OpenAI' },
  anthropic: { protocol: 'anthropic', name: 'Anthropic' },
  apimart: { protocol: 'apimart', name: 'APIMart' },
  link42: { protocol: 'link42', name: 'LINK42' },
};

let known = new Map<ProviderId, { protocol: Protocol; name: string }>(Object.entries(PRESETS));
/** Capability descriptors of bound models (Heighliner), keyed by provider + model ID. */
let capabilities = new Map<string, CapabilityDescriptor>();
/** LINK42 plaza specs (image_options / video_options), keyed by provider + model ID. */
let link42Catalogs = new Map<string, Link42Catalog>();
const capKey = (provider: ProviderId, model: string) => `${provider}\u0000${model}`;
/** 3D models of configured Heighliner providers, in config order: new 3D cards start on the first. */
let models3d: { provider: ProviderId; model: string }[] = [];

/** Records the configured providers; the channel store calls this on every load. */
export function rememberProviders(providers: ProviderConfigItem[]): void {
  known = new Map(Object.entries(PRESETS));
  capabilities = new Map();
  link42Catalogs = new Map();
  models3d = [];
  for (const p of providers) {
    known.set(p.id, { protocol: p.protocol, name: p.name });
    for (const m of p.models) {
      if (p.protocol === 'link42' && m.capability) link42Catalogs.set(capKey(p.id, m.id), m.capability as Link42Catalog);
      else if (m.capability) capabilities.set(capKey(p.id, m.id), documentedCapability(m.capability as CapabilityDescriptor));
      if (m.type === '3d' && p.protocol === 'heighliner' && p.is_configured) models3d.push({ provider: p.id, model: m.id });
    }
  }
}

/** The model a new 3D card starts on; undefined while no Heighliner provider offers one. */
export function default3DModel(): { provider: ProviderId; model: string } | undefined {
  return models3d[0];
}

/** The capability descriptor the gateway published for a bound model, if any. */
/** Plaza specs saved when a LINK42 model list was fetched. */
export function link42CatalogOf(provider: ProviderId | undefined, model: string): Link42Catalog | undefined {
  return provider === undefined ? undefined : link42Catalogs.get(capKey(provider, model));
}

export function capabilityOf(provider: ProviderId | undefined, model: string): CapabilityDescriptor | undefined {
  return provider === undefined ? undefined : capabilities.get(capKey(provider, model));
}

/** The protocol a provider speaks; undefined for providers that are not configured here. */
export function protocolOf(provider: ProviderId | undefined): Protocol | undefined {
  return provider === undefined ? undefined : known.get(provider)?.protocol;
}

/** Display name of a provider, falling back to its ID. */
export function providerName(provider: ProviderId): string {
  return known.get(provider)?.name ?? provider;
}

/** Whether a display name is already used by another provider (trimmed, case-insensitive, like the backend). */
export function isNameTaken(name: string, providers: Pick<ProviderConfigItem, 'id' | 'name'>[], exceptId?: ProviderId): boolean {
  const n = name.trim().toLowerCase();
  return providers.some((p) => p.id !== exceptId && p.name.trim().toLowerCase() === n);
}

/** First free default name for a new provider: "<label>", then "<label> 2", "<label> 3", … */
export function defaultProviderName(label: string, providers: Pick<ProviderConfigItem, 'id' | 'name'>[]): string {
  if (!isNameTaken(label, providers)) return label;
  for (let n = 2; ; n++) {
    const name = `${label} ${n}`;
    if (!isNameTaken(name, providers)) return name;
  }
}
