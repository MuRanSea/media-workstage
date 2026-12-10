import React from 'react';
import { MJ_SPEED_LABELS, type SpatialCard } from '../../types/canvas.ts';
import { compileCardImagePayload } from '../../engine/compiler.ts';
import { VIDEO_MODE_LABELS } from '../../engine/cardParams.ts';
import { TEXT_PRESETS } from '../../engine/textPresets.ts';
import { SPEC_LABELS } from '../../engine/capability.ts';
import { refTag } from '../../engine/refTags.ts';
import { viewLabel } from '../../engine/model3d.ts';
import { useChannels } from '../../services/channels.ts';
import { Section } from '../ui/index.ts';
import { DevJson } from './DevJson.tsx';

const PARAM_LABELS: Record<string, string> = {
  imageMode: '生成方式',
  sizeMode: '尺寸设定',
  imageTier: '清晰度',
  imageRatioPreset: '比例',
  customPixels: '像素',
  imageResolution: '清晰度',
  imageFormat: '文件格式',
  watermark: '水印',
  background: '背景',
  mode: '模式',
  resolution: '清晰度',
  duration: '时长',
  ratio: '比例',
  generateAudio: '生成音频',
  sampleMode: '样片',
  textPreset: '预设',
  textProtocol: '实际调用协议',
  textMode: '实际返回方式',
  textSelection: '协议选择',
  textThinking: '思考设置',
  textRequestId: '服务商请求 ID',
  mjSpeed: '速度',
  mjOperation: 'Midjourney',
};

const REFERENCE_ROLE_LABELS: Record<string, string> = {
  first_frame: '首帧',
  last_frame: '尾帧',
  reference_image: '参考',
  reference_video: '参考视频',
};

const VALUE_LABELS: Record<string, string> = {
  single: '单张',
  layer_decomp: '拆分图层',
  sequential: '连续分镜',
  tier: '清晰度 + 比例',
  custom_pixels: '自定义像素',
  opaque: '不透明',
  transparent: '透明',
  jpeg: 'JPEG',
  png: 'PNG',
  adaptive: '自适应',
  imagine: '提示词生图',
  blend: 'Blend 混合',
  ...MJ_SPEED_LABELS,
  ...Object.fromEntries(Object.entries(VIDEO_MODE_LABELS).map(([mode, { label }]) => [mode, label])),
};

const formatValue = (key: string, v: string | number | boolean) => {
  if (typeof v === 'boolean') return v ? '开' : '关';
  if (key === 'duration') return v === -1 ? '自适应' : `${v}s`;
  if (key === 'textPreset') return TEXT_PRESETS.find((p) => p.id === v)?.label ?? String(v);
  return VALUE_LABELS[String(v)] ?? String(v);
};

const Row: React.FC<{ label: string; children: React.ReactNode }> = ({ label, children }) => (
  <div className="flex items-baseline justify-between gap-3 text-[11px]">
    <span className="flex-shrink-0 text-slate-500">{label}</span>
    <span className="min-w-0 text-right font-mono text-slate-300 break-all select-text">{children}</span>
  </div>
);

/** What a result card was generated with: read-only, whatever its generation card says now. */
export const ResultSnapshotView: React.FC<{ card: SpatialCard; sourceTitle?: string }> = ({ card, sourceTitle }) => {
  const channels = useChannels();
  const snapshot = card.snapshot;
  const origin = card.origin && (
    <Section title="来源">
      <p className="text-xs leading-relaxed text-slate-300">
        对「{sourceTitle ?? '已删除的卡片'}」
        {card.origin.operation === 'describe' ? '的图片执行 Midjourney 反推' : <>执行 <span className="font-mono text-pink-300">{card.origin.label}</span></>}
        ，服务商与模型沿用{card.origin.operation === 'describe' ? '已配置的 Midjourney' : '来源卡片'}。
      </p>
    </Section>
  );
  if (!snapshot) {
    return (
      <Section title="生成参数">
        <p className="text-[11px] text-slate-500">这张结果卡没有记录生成参数。</p>
      </Section>
    );
  }
  const isText = card.type === 'text';
  const providerName = channels.find((p) => p.id === snapshot.provider)?.name ?? snapshot.provider ?? '—';

  return (
    <>
      {origin}
      <Section title={isText ? '想法' : '提示词'}>
        <p className="rounded-xl bg-canvas-bg border border-canvas-border px-2.5 py-1.5 text-xs leading-relaxed text-slate-300 whitespace-pre-wrap break-words select-text">
          {snapshot.prompt || <span className="text-slate-500">（空）</span>}
        </p>
      </Section>
      <Section title="生成参数">
        <Row label="服务商">{providerName}</Row>
        <Row label="模型">{snapshot.model}</Row>
        {Object.entries(snapshot.params).map(([key, value]) => (
          <Row key={key} label={PARAM_LABELS[key] ?? key}>
            {formatValue(key, value)}
          </Row>
        ))}
        {Object.entries(snapshot.capParams ?? {}).map(([key, value]) => (
          <Row key={key} label={SPEC_LABELS[key] ?? key}>
            {formatValue(key, value)}
          </Row>
        ))}
        {Object.entries(snapshot.capOptions ?? {}).flatMap(([ns, values]) =>
          Object.entries(values).map(([key, value]) => (
            <Row key={`${ns}.${key}`} label={`${ns}.${key}`}>
              {formatValue(key, value)}
            </Row>
          ))
        )}
        {!isText && !snapshot.capParams && <Row label="Seed">{snapshot.seed === undefined || snapshot.seed === -1 ? '随机' : snapshot.seed}</Row>}
        <p className="text-[11px] leading-relaxed text-slate-500">生成时的参数，只读。要换参数请改生成卡后再生成。</p>
      </Section>
      {snapshot.references?.length ? (
        <Section title="参考图">
          {snapshot.references.map((ref) => (
            // 3D references name their view instead of a tag, since 3D prompts do not mention images.
            <Row key={ref.cardId} label={ref.view ? viewLabel(ref.view) : REFERENCE_ROLE_LABELS[ref.role] ?? ref.role}>
              {ref.view ? ref.label : `${refTag(ref)} ${ref.label}`}
            </Row>
          ))}
        </Section>
      ) : null}
      <DevJson
        compile={() =>
          // Video payloads and reference images need the referenced cards, which may be gone, and an
          // operation on another result ran with its own request: show the raw record.
          card.type !== 'image' || card.origin || snapshot.references?.length || snapshot.capParams ? { origin: card.origin, snapshot } : compileCardImagePayload({
            ...card,
            ...snapshot.params,
            prompt: snapshot.prompt,
            provider: snapshot.provider,
            model: snapshot.model,
            seedImage: snapshot.seed,
          })
        }
      />
    </>
  );
};
