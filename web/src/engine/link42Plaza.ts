import type { Link42Catalog } from '../services/api.ts';

/** Model-plaza specs (https://www.link42.ai/models), keyed by API model id. */
const seedance20: Link42Catalog = {
  capabilities: { audio: true, video: true },
  video_options: {
    duration_min: 4, duration_max: 15, duration_default: 5,
    resolutions: ['480p', '720p', '1080p', '4k'],
    ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    smart_duration: true, output_formats: ['mp4'], last_frame: true, watermark: true,
    reference_limits: { images_max: 9, videos_max: 3, audio_max: 3, total_max: 15, video_seconds_max: 15, audio_seconds_max: 15, modes: ['reference', 'edit', 'extend'] },
  },
};
const seedance20fast: Link42Catalog = {
  capabilities: { audio: true, video: true },
  video_options: {
    ...seedance20.video_options,
    resolutions: ['480p', '720p'],
  },
};
const seedance25: Link42Catalog = {
  capabilities: { audio: true, video: true },
  video_options: {
    duration_min: 4, duration_max: 30, duration_default: -1,
    resolutions: ['480p', '720p', '1080p'],
    ratios: ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16', 'adaptive'],
    smart_duration: true, output_formats: ['mp4', 'mov'], first_frame_adaptive_only: true, last_frame: true, watermark: true,
    reference_limits: { images_max: 30, videos_max: 10, audio_max: 10, total_max: 50, video_seconds_max: 30, audio_seconds_max: 30, audio_only: true, modes: ['reference', 'edit', 'extend'] },
  },
};
const seedream55: Link42Catalog = {
  image_options: { sizes: ['1K', '1.5K', '2K'], default_size: '2K', max_images: 1, allow_custom_size: true, min_pixels: 921600, max_pixels: 4624220 },
};
const seedreamLite: Link42Catalog = {
  image_options: { sizes: ['2K', '3K', '4K'], default_size: '2K', max_images: 9, allow_custom_size: true, min_pixels: 3686400, max_pixels: 16777216, allow_sequential: true },
};
const seedream45: Link42Catalog = {
  image_options: { sizes: ['2K', '4K'], default_size: '2K', max_images: 9, allow_custom_size: true, min_pixels: 3686400, max_pixels: 16777216, allow_sequential: true },
};

function happywan(): Link42Catalog {
  return {
    video_options: {
      duration_min: 2, duration_max: 45, duration_default: -1, prompt_max_chars: 25000, prompt_optional_with_media: true, combined_seconds_max: 90,
      resolutions: ['480p', '720p', '1080p'],
      ratios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      resolution_default: '1080p', ratio_default: 'adaptive', smart_duration: true, output_formats: ['mp4', 'mov'],
      last_frame: true, standalone_last_frame: true, edit_adaptive_duration: true, extend_video_only: true, watermark: true,
      reference_limits: { images_max: 50, videos_max: 10, audio_max: 10, total_max: 70, video_seconds_max: 45, audio_seconds_max: 45, audio_only: true, modes: ['reference', 'edit', 'extend'] },
    },
    capabilities: { video: true },
  };
}

export const LINK42_PLAZA: Record<string, Link42Catalog> = {
  'doubao-seedream-5-5': seedream55,
  'doubao-seedream-5-5-261028': seedream55,
  'dola-seedream-5-5': seedream55,
  'doubao-seedream-5-0-pro': seedream55,
  'dola-seedream-5-0-pro': seedream55,
  'doubao-seedream-5-0-lite': seedreamLite,
  'dola-seedream-5-0-lite': seedreamLite,
  'bytedance-seedream-4-5': seedream45,
  'gemini-nano-banana-2.1': {
    image_options: { sizes: ['1K', '2K', '4K'], aspect_ratios: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9'], default_size: '1K', max_images: 1 },
  },
  'gpt-image-2.5-flare': { image_options: { sizes: ['auto'], default_size: 'auto', max_images: 1 } },
  'gpt-image-2.5-sunburst': { image_options: { sizes: ['auto'], default_size: 'auto', max_images: 1 } },
  'seedance-2': seedance20,
  'dreamina-seedance-2-0-260128': seedance20,
  'seedance-2-0-fast': seedance20fast,
  'dreamina-seedance-2-0-fast-260128': seedance20fast,
  'seedance-2-0-mini': seedance20fast,
  'dreamina-seedance-2-0-mini-260615': seedance20fast,
  'seedance-2-5': seedance25,
  'dreamina-seedance-2-5-260628': seedance25,
  'wan3.0-video': {
    video_options: {
      duration_min: 2, duration_max: 30, duration_default: 5, combined_seconds_max: 30,
      resolutions: ['480p', '720p', '1080p'],
      ratios: ['adaptive', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'],
      resolution_default: '1080p', ratio_default: 'adaptive', smart_duration: true, output_formats: ['mp4'], last_frame: true, watermark: true,
      reference_limits: { images_max: 10, videos_max: 5, audio_max: 5, total_max: 20, video_seconds_max: 15, audio_seconds_max: 15, audio_only: true, modes: ['reference', 'edit', 'extend'] },
    },
  },
  happywan: happywan(),
  'happywan-cn': happywan(),
  'happywan-prime': happywan(),
  'happywan-prime-cn': happywan(),
};
