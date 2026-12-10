import type { Protocol } from './api.ts';
export const WIRES = {
  chat_completions: 'Chat Completions',
  responses: 'Responses',
  messages: 'Anthropic Messages',
  gemini: 'Gemini',
} as const;
export type Wire = keyof typeof WIRES;
export interface Choice {
  protocol?: Wire | 'auto' | 'legacy';
  mode?: 'auto' | 'stream' | 'buffered';
  effort?: string;
  budget?: number;
  legacy_thinking?: boolean;
}
export interface Plan {
  protocol: Wire;
  mode: 'stream' | 'buffered';
  effort?: string;
  budget?: number;
}
export interface Route {
  wire: Wire;
  native: boolean;
  stream: 'yes' | 'no' | 'unknown';
  profile?: string;
  efforts?: string[];
  min?: number;
  max?: number;
  no_images?: boolean;
  preferred?: boolean;
}
export interface Override {
  stream?: Route['stream'];
  profile?: string;
  preferred?: boolean;
  no_images?: boolean;
}
export const newChoice: Choice = { protocol: 'auto', mode: 'auto' };
export const oldChoice: Choice = { protocol: 'legacy', mode: 'buffered', legacy_thinking: true };
export const legacyWire = (p: Protocol | undefined): Wire =>
  p === 'anthropic' ? 'messages' : p === 'gemini' ? 'gemini' : 'chat_completions';
export function resolveView(routes: Route[], c: Choice, p: Protocol | undefined, images: boolean) {
  const wire = c.protocol === 'legacy' ? legacyWire(p) : c.protocol;
  const r = routes.find(
    (x) =>
      (!wire || wire === 'auto' || x.wire === wire) &&
      !(c.mode === 'stream' && x.stream === 'no') &&
      !(images && x.no_images),
  );
  return { route: r, mode: c.mode === 'auto' ? (r?.stream === 'yes' ? 'stream' : 'buffered') : c.mode };
}
export function invalidChoice(c: Choice, r: Route | undefined): string | undefined {
  if (!r) return '所选文本协议不可用，或不支持该返回方式/参考图，请重新选择';
  if (
    (c.effort && !r.efforts?.includes(c.effort)) ||
    (c.budget !== undefined &&
      (c.effort ||
        !Number.isInteger(c.budget) ||
        r.min === undefined ||
        r.max === undefined ||
        c.budget < r.min ||
        c.budget > r.max))
  )
    return '当前模型和协议不支持已选思考参数，请重设为模型默认或选择有效值';
}
export interface TextEvent {
  type: 'started' | 'thinking' | 'text_delta' | 'completed' | 'error';
  run_id: string;
  plan?: Plan;
  text?: string;
  error?: string;
  code?: string;
  request_id?: string;
}
/** Only the workstage event envelope, never vendor SSE. POST must not be replayed. */
export async function readTextEvents(resp: Response, onEvent: (event: TextEvent) => void) {
  if (!resp.ok) {
    const v = await resp.json().catch(() => ({}));
    throw new Error(
      (v.error || `生成失败 (HTTP ${resp.status})`) + (v.request_id ? `（请求 ID：${v.request_id}）` : ''),
    );
  }
  if (!resp.body || !resp.headers.get('Content-Type')?.startsWith('text/event-stream'))
    throw new Error('工作台未返回文本事件流，请检查前后端版本');
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let pending = '',
    run = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      let m: RegExpExecArray | null;
      while ((m = /\r?\n\r?\n/.exec(pending))) {
        const frame = pending.slice(0, m.index);
        pending = pending.slice(m.index + m[0].length);
        const raw = frame
          .split(/\r?\n/)
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n');
        if (!raw) continue;
        const e: TextEvent = JSON.parse(raw);
        if (!run) {
          if (e.type !== 'started' || !e.run_id || !e.plan) throw new Error('缺少运行开始事件');
          run = e.run_id;
        } else if (e.run_id !== run || e.type === 'started') {
          throw new Error('运行事件不匹配');
        }
        if (e.type === 'error')
          throw new Error((e.error || '生成未完成') + (e.request_id ? `（请求 ID：${e.request_id}）` : ''));
        onEvent(e);
        if (e.type === 'completed') return;
      }
      if (pending.length > 16 * 1024 * 1024) throw new Error('文本事件超过大小限制');
      if (done) break;
    }
    throw new Error('连接已断开，未收到完成事件');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
