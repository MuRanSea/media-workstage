import { TextOptions } from './TextOptions.tsx';
import { oldChoice, newChoice } from '../../services/textRuns.ts';
import React, { useMemo } from 'react';
import type { SpatialCard } from '../../types/canvas.ts';
import { buildProviderGroups, findModelOption, isProviderMissing } from '../../engine/channelModels.ts';
import { TEXT_PRESETS, getTextPreset } from '../../engine/textPresets.ts';
import { useChannels } from '../../services/channels.ts';
import { ProviderModelPicker } from '../cards/ProviderModelPicker.tsx';
import { useToast, Field, Section, Segmented } from '../ui/index.ts';

const PRESET_HINTS: Record<string, string> = {
  image_prompt: '把你的想法改写成适合生图模型的提示词。',
  video_prompt: '把你的想法改写成包含动作和运镜的视频提示词，保留 @图N 引用。',
  free: '直接和模型对话，不附加任何指令。',
};

export const TextInspector: React.FC<{ card: SpatialCard; update: (patch: Partial<SpatialCard>) => void }> = ({
  card,
  update,
}) => {
  const channels = useChannels();
  const toast = useToast();
  const groups = useMemo(() => buildProviderGroups(channels, 'text'), [channels]);
  const provider = card.provider ?? groups[0]?.provider ?? 'openai';
  const channel = channels.find((p) => p.id === provider);
  const preset = getTextPreset(card.textPreset);

  return (
    <>
      <Section title="用途">
        <Field label="让模型写" hint={PRESET_HINTS[preset.id]}>
          <Segmented
            accent="emerald"
            value={preset.id}
            onChange={(id) => update({ textPreset: id })}
            options={TEXT_PRESETS.map((p) => ({ value: p.id, label: p.label }))}
          />
        </Field>
      </Section>
      <Section title="模型">
        {groups.length > 0 ? (
          <ProviderModelPicker
            groups={groups}
            provider={provider}
            missing={isProviderMissing(channels, card.provider)}
            model={card.model}
            modelLabel={findModelOption(groups, provider, card.model)?.label ?? (card.model || '选择模型')}
            accent="emerald"
            onSelect={(opt) => {
              if (opt.id !== card.model || opt.provider !== card.provider) {
                if (card.textOptions?.effort || card.textOptions?.budget !== undefined)
                  toast('已切换模型，思考设置已恢复为模型默认');
                update({
                  provider: opt.provider,
                  model: opt.id,
                  textOptions: { ...newChoice, mode: card.textOptions?.mode ?? 'buffered' },
                });
              }
            }}
          />
        ) : (
          <p className="text-[11px] leading-relaxed text-amber-200">
            还没有可用的文本模型。打开右上角「设置」，给任一服务商填好 Key 并绑定对话模型。
          </p>
        )}
      </Section>
      <TextOptions
        provider={channel?.protocol}
        choice={card.textOptions ?? oldChoice}
        routes={channel?.text_routes?.[card.model] ?? []}
        images={!!card.references?.length}
        update={(textOptions) => update({ textOptions })}
      />
    </>
  );
};
