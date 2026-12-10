import type { Choice, Route, Wire } from '../../services/textRuns.ts';
import { WIRES, legacyWire, resolveView, invalidChoice } from '../../services/textRuns.ts';
import type { Protocol } from '../../services/api.ts';
import { Field, Section } from '../ui/index.ts';
const modes = { auto: '自动', stream: '流式', buffered: '非流式' } as const;
const labels: Record<string, string> = {
  none: '关闭',
  xhigh: '极高',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
  enabled: '开启',
  disabled: '关闭',
};
export function TextOptions({
  choice,
  routes,
  provider,
  images,
  update,
}: {
  choice: Choice;
  routes: Route[];
  provider: Protocol | undefined;
  images: boolean;
  update: (v: Choice) => void;
}) {
  const { route, mode } = resolveView(routes, choice, provider, images);
  const selected = choice.protocol === 'legacy' ? legacyWire(provider) : (choice.protocol ?? 'auto');
  const control = 'w-full rounded border border-slate-700 bg-canvas-bg px-2 py-1.5 text-xs';
  const legacyOff = choice.legacy_thinking && provider === 'ark' && route?.wire === 'chat_completions';
  const onRouteChange = (v: Partial<Choice>) =>
    update({ ...choice, ...v, effort: undefined, budget: undefined, legacy_thinking: false });
  return (
    <Section title="文本调用">
      <Field
        label="调用协议"
        hint={
          route
            ? `实际：${WIRES[route.wire]}${provider === 'heighliner' ? (route.native ? '（网关原生）' : '（网关兼容）') : ''}`
            : '当前选择不可用，请重新选择协议或返回方式。'
        }
      >
        {routes.length === 1 && route ? (
          <span className="text-xs text-slate-200">{WIRES[route.wire]}</span>
        ) : (
          <select
            aria-label="调用协议"
            className={control}
            value={selected}
            onChange={(e) => onRouteChange({ protocol: e.target.value as Choice['protocol'] })}
          >
            <option value="auto">自动</option>
            {selected !== 'auto' && !routes.some((r) => r.wire === selected) && (
              <option value={selected} disabled>
                {WIRES[selected as Wire]}（不可用）
              </option>
            )}
            {routes.map((r) => (
              <option key={r.wire} value={r.wire} disabled={images && r.no_images}>
                {WIRES[r.wire]}
                {provider === 'heighliner' ? (r.native ? ' · 原生' : ' · 兼容') : ''}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field
        label="返回方式"
        hint={
          route
            ? `本次${mode === 'stream' ? '边生成边显示' : '等待完整结果'}${route.stream === 'unknown' ? '；此入口的流式能力尚未确认。' : '。'}`
            : ''
        }
      >
        <select
          className={control}
          aria-label="返回方式"
          value={choice.mode ?? 'buffered'}
          onChange={(e) => {
            const next = { ...choice, mode: e.target.value as Choice['mode'] };
            if (resolveView(routes, next, provider, images).route?.wire !== route?.wire) onRouteChange(next);
            else update(next);
          }}
        >
          {Object.entries(modes).map(([v, label]) => (
            <option
              key={v}
              value={v}
              disabled={
                v === 'stream' &&
                routes.filter((r) => selected === 'auto' || r.wire === selected).every((r) => r.stream === 'no')
              }
            >
              {label}
            </option>
          ))}
        </select>
      </Field>
      <Field
        label="思考强度"
        hint={legacyOff ? '沿用旧方舟卡的关闭设置。' : '模型默认表示不发送思考参数，不等于关闭。'}
      >
        {route?.min !== undefined ? (
          <input
            type="number"
            aria-label="思考预算"
            className={control}
            min={route.min}
            max={route.max}
            placeholder={`模型默认；预算 ${route.min}–${route.max} tokens`}
            value={choice.budget ?? ''}
            onChange={(e) =>
              update({
                ...choice,
                legacy_thinking: false,
                effort: undefined,
                budget: e.target.value === '' ? undefined : Number(e.target.value),
              })
            }
          />
        ) : (
          <select
            className={control}
            aria-label="思考强度"
            disabled={!route?.efforts?.length && !legacyOff && !choice.effort}
            value={choice.effort ?? (legacyOff ? 'legacy' : '')}
            onChange={(e) =>
              update({ ...choice, budget: undefined, legacy_thinking: false, effort: e.target.value || undefined })
            }
          >
            <option value="">模型默认{!route?.efforts?.length ? ' · 无已知可调档位' : ''}</option>
            {legacyOff && <option value="legacy">关闭（旧卡）</option>}
            {choice.effort && !route?.efforts?.includes(choice.effort) && (
              <option disabled value={choice.effort}>
                {choice.effort}（不可用）
              </option>
            )}
            {route?.efforts?.map((v) => (
              <option key={v} value={v}>
                {labels[v] ?? v}
              </option>
            ))}
          </select>
        )}
      </Field>
      {invalidChoice(choice, route) && (
        <p className="text-[11px] text-amber-300">
          {invalidChoice(choice, route)}{' '}
          {(choice.effort || choice.budget !== undefined) && (
            <button
              type="button"
              className="underline"
              onClick={() => update({ ...choice, effort: undefined, budget: undefined, legacy_thinking: false })}
            >
              恢复模型默认
            </button>
          )}
        </p>
      )}
    </Section>
  );
}
