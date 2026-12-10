import { describe, expect, it } from 'vitest';
import type { ProviderConfigItem } from '../services/api.ts';
import type { SpatialCard } from '../types/canvas.ts';
import { compileCardImagePayload } from './compiler.ts';
import { LINK42_SMART_RATIO, link42ImageFamily, link42ImageSize, link42VideoFamily, link42VideoModelPatch } from './link42.ts';
import { rememberProviders } from './providers.ts';
import { compileCardVideoPayload } from './videoCompiler.ts';

function video(partial: Partial<SpatialCard>): SpatialCard {
  return {
    id: 'v',
    type: 'video',
    role: 'generation',
    provider: 'link42',
    model: 'seedance-2-5',
    prompt: '雨后街道',
    x: 0,
    y: 0,
    width: 1,
    height: 1,
    ...partial,
  } as SpatialCard;
}

describe('link42 families', () => {
  it('classifies catalog ids', () => {
    expect(link42VideoFamily('dreamina-seedance-2-0-fast-260128')).toBe('fast');
    expect(link42VideoFamily('seedance-2')).toBe('v20');
    expect(link42VideoFamily('seedance-1-5-pro-251215')).toBe('v1');
    expect(link42ImageFamily('doubao-seedream-5-0-lite')).toBe('lite');
    expect(link42ImageFamily('glm-5.2')).toBe('prompt');
  });

  it('compiles Seedance 2.5 frames with the locked ratio and audio on', () => {
    const payload = compileCardVideoPayload(video({ resolution: '720p', duration: 8, ratio: '16:9', generateAudio: true }), []);
    expect(payload.task_mode).toBe('link42_frames');
    expect(payload.params).toMatchObject({ ratio: 'adaptive', duration: 8, generate_audio: true, resolution: '720p' });
  });

  it('refuses a third frame and a reference mode without video', () => {
    const images = [0, 1, 2].map((i) => ({
      id: `i${i}`,
      type: 'upload',
      mediaKind: 'image',
      role: 'generation',
      title: `图${i}`,
      resultUrl: `assets/uploads/${i}.png`,
      x: 0,
      y: 0,
      width: 1,
      height: 1,
    })) as unknown as SpatialCard[];
    const refs = images.map((c, i) => ({ cardId: c.id, tagIndex: i + 1, role: 'reference_image' as const, label: c.title }));
    expect(() => compileCardVideoPayload(video({ mode: 'link42_frames', references: refs }), images)).toThrow(/最多 2 张/);
    expect(() => compileCardVideoPayload(video({ mode: 'link42_edit', references: refs.slice(0, 1) }), images)).toThrow(/参考视频/);
  });

  it('writes Seedance 1.x duration into the request without a ratio', () => {
    const payload = compileCardVideoPayload(
      video({ model: 'seedance-1-0-pro-fast-251015', resolution: '720p', duration: 5, generateAudio: true }),
      []
    );
    expect(payload.task_mode).toBe('link42_v1');
    expect(payload.params).toEqual({ resolution: '720p', duration: 5 });
  });

  it('starts a 2.5 card on smart duration and audio', () => {
    const patch = link42VideoModelPatch(video({}), 'link42', 'seedance-2-5');
    expect(patch.mode).toBe('link42_frames');
    expect(patch.duration).toBe(-1);
    expect(patch.generateAudio).toBe(true);
    expect(patch.ratio).toBe('adaptive');
  });

  it('sends a Seedream tier and refuses references on a prompt-only model', () => {
    const card = {
      id: 'img',
      type: 'image',
      role: 'generation',
      provider: 'link42',
      model: 'doubao-seedream-5-5',
      prompt: '杯子',
      imageTier: '2K',
      imageRatioPreset: '16:9',
      imageCount: 1,
    } as SpatialCard;
    expect(compileCardImagePayload(card).params).toMatchObject({ size: '2816x1584', n: 1, response_format: 'url' });
    expect(link42ImageSize('2K', LINK42_SMART_RATIO)).toBe('2K');
    expect(() =>
      compileCardImagePayload({ ...card, model: 'gpt-image-2', references: [{ cardId: 'x', tagIndex: 1, role: 'reference_image', label: '图' }] })
    ).toThrow(/只接受提示词/);
  });

  it('uses the fetched plaza spec for resolution, ratio and video limits', () => {
    rememberProviders([
      {
        id: 'link42',
        name: 'LINK42',
        protocol: 'link42',
        preset: true,
        base_url: 'https://www.link42.ai',
        is_configured: true,
        can_list_models: true,
        models: [
          {
            id: 'doubao-seedream-5-5',
            type: 'image',
            capability: {
              image_options: {
                sizes: ['1K', '1.5K', '2K'],
                default_size: '2K',
                max_images: 1,
                allow_custom_size: true,
                min_pixels: 921600,
                max_pixels: 4624220,
              },
            },
          },
          {
            id: 'seedance-2',
            type: 'video',
            capability: {
              capabilities: { audio: true },
              video_options: {
                duration_min: 4,
                duration_max: 15,
                duration_default: 5,
                resolutions: ['480p', '720p', '1080p', '4k'],
                ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
                smart_duration: true,
                watermark: true,
                reference_limits: { images_max: 9, videos_max: 3, audio_max: 3, total_max: 15, modes: ['reference', 'edit', 'extend'] },
              },
            },
          },
        ],
      } as ProviderConfigItem,
    ]);
    const image = compileCardImagePayload({
      id: 'img',
      type: 'image',
      role: 'generation',
      provider: 'link42',
      model: 'doubao-seedream-5-5',
      prompt: '杯子',
      imageTier: '2K',
      imageRatioPreset: '16:9',
    } as SpatialCard);
    expect(image.params).toMatchObject({ size: '2816x1584', n: 1 });
    const smart = compileCardImagePayload({
      id: 'img',
      type: 'image',
      role: 'generation',
      provider: 'link42',
      model: 'doubao-seedream-5-5',
      prompt: '杯子',
      imageTier: '2K',
      imageRatioPreset: '智能',
    } as unknown as SpatialCard);
    expect(smart.params).toMatchObject({ size: '2K' });
    const patch = link42VideoModelPatch({ id: 'v', type: 'video', role: 'generation' } as SpatialCard, 'link42', 'seedance-2');
    expect(patch.resolution).toBe('720p');
    expect(patch.duration).toBe(5);
    expect(patch.generateAudio).toBe(true);
    expect(patch.mode).toBe('link42_frames');
  });

  it('covers the plaza image and video series without a fetched catalog', () => {
    const banana = compileCardImagePayload({
      id: 'img', type: 'image', role: 'generation', provider: 'link42', model: 'gemini-nano-banana-2.1',
      prompt: '猫', imageTier: '1K', imageRatioPreset: '16:9', title: '', x: 0, y: 0, width: 1, height: 1,
    } as unknown as SpatialCard);
    expect(banana.params).toMatchObject({ size: '1424x800', n: 1 });
    const wan = link42VideoModelPatch({ id: 'v', type: 'video', role: 'generation' } as SpatialCard, 'link42', 'wan3.0-video');
    expect(wan.resolution).toBe('1080p');
    expect(wan.ratio).toBe('adaptive');
    expect(wan.mode).toBe('link42_frames');
    const happy = link42VideoModelPatch({ id: 'v', type: 'video', role: 'generation' } as SpatialCard, 'link42', 'happywan-prime');
    expect(happy.duration).toBe(-1);
    expect(happy.resolution).toBe('1080p');
  });
});
