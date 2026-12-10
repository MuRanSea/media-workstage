import { useState } from 'react';
import type { BoundModel } from '../services/api.ts';
import { WIRES, type Wire, type Override } from '../services/textRuns.ts';
const profiles: Record<Wire, Record<string, string>> = {
  chat_completions: { effort_extended: '关闭 / 低 / 中 / 高 / 极高', effort: '标准低/中/高', ark_switch: '方舟开关' },
  responses: { effort_extended: '关闭 / 低 / 中 / 高 / 极高', effort: '标准低/中/高' },
  messages: { adaptive: '自适应 + effort', budget: '手动预算' },
  gemini: { levels: '低/高档位', budget: '0–24576 token 预算' },
};
export function TextBindingOptions({
  models,
  onChange,
}: {
  models: BoundModel[];
  onChange: (v: BoundModel[]) => void;
}) {
  const chats = models.filter((m) => m.type === 'chat');
  const [id, setId] = useState('');
  const [wire, setWire] = useState<Wire>('chat_completions');
  const m = chats.find((m) => m.id === id);
  const o = m?.text_overrides?.[wire];
  const put = (v?: Override) => {
    if (!m) return;
    const values = { ...m.text_overrides };
    if (v) values[wire] = v;
    else delete values[wire];
    if (v?.preferred)
      for (const w of Object.keys(values) as Wire[])
        if (w !== wire && values[w]?.preferred) values[w] = { ...values[w], preferred: false };
    onChange(models.map((x) => (x === m ? { ...x, text_overrides: values } : x)));
  };
  if (!chats.length) return null;
  const css = 'rounded border border-slate-700 bg-canvas-bg px-1 py-1';
  return (
    <details className="text-[11px] text-slate-400">
      <summary className="cursor-pointer">文本模型协议与能力（高级）</summary>
      <p className="my-1">仅在确认该入口支持时覆盖。这里不发送试探请求，也不会改变其他模型。</p>
      <div className="flex flex-wrap gap-1">
        <select
          className={css}
          aria-label="要配置的文本模型"
          value={m?.id ?? ''}
          onChange={(e) => setId(e.target.value)}
        >
          <option value="">选择模型</option>
          {chats.map((c) => (
            <option key={c.id}>{c.id}</option>
          ))}
        </select>
        {m && (
          <>
            <select
              className={css}
              aria-label="配置文本协议"
              value={wire}
              onChange={(e) => setWire(e.target.value as Wire)}
            >
              {Object.entries(WIRES).map(([w, l]) => (
                <option key={w} value={w}>
                  {l}
                </option>
              ))}
            </select>
            <label>
              <input type="checkbox" checked={!!o} onChange={(e) => put(e.target.checked ? {} : undefined)} />{' '}
              手动配置该入口
            </label>
          </>
        )}
      </div>
      {o && (
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <select
            className={css}
            aria-label="流式能力"
            value={o.stream ?? 'unknown'}
            onChange={(e) => put({ ...o, stream: e.target.value as Override['stream'] })}
          >
            <option value="unknown">流式：跟随已知能力</option>
            <option value="yes">支持流式</option>
            <option value="no">仅非流式</option>
          </select>
          <select
            className={css}
            aria-label="思考能力模板"
            value={o.profile ?? ''}
            onChange={(e) => put({ ...o, profile: e.target.value })}
          >
            <option value="">思考：跟随已知能力</option>
            <option value="none">无可调参数</option>
            {Object.entries(profiles[wire]).map(([v, l]) => (
              <option key={v} value={v}>
                {l}
              </option>
            ))}
          </select>
          <label>
            <input
              type="checkbox"
              checked={!!o.preferred}
              onChange={(e) => put({ ...o, preferred: e.target.checked })}
            />{' '}
            首选入口
          </label>
          <label>
            <input
              type="checkbox"
              checked={!!o.no_images}
              onChange={(e) => put({ ...o, no_images: e.target.checked })}
            />{' '}
            不接收图片
          </label>
        </div>
      )}
    </details>
  );
}
