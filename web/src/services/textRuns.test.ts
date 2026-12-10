import { describe, it, expect } from 'vitest';
import { readTextEvents, resolveView, newChoice, oldChoice, type Route } from './textRuns.ts';
import { compileTextPayload } from '../engine/textCompiler.ts';
import { normalizeCards } from '../engine/projectDoc.ts';
import { connectCards, hasOutputPort, withEffectivePrompt } from '../engine/connections.ts';
import type { SpatialCard } from '../types/canvas.ts';
const routes: Route[] = [
  { wire: 'responses', stream: 'yes', native: true },
  { wire: 'messages', stream: 'unknown', native: false },
];
const card: SpatialCard = {
  id: 'g',
  title: 'G',
  role: 'generation',
  type: 'text',
  provider: 'relay',
  model: 'm',
  prompt: '旧提示词',
  x: 0,
  y: 0,
  width: 300,
  progress: 0,
  status: 'idle',
};
function feed(events: unknown[]) {
  const b = new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\r\n\r\n`).join(''));
  return new Response(
    new ReadableStream({
      start(c) {
        for (const byte of b) c.enqueue(Uint8Array.of(byte));
        c.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}
const start = { type: 'started', run_id: 'r', plan: { mode: 'stream', protocol: 'responses' } };
const delta = { type: 'text_delta', run_id: 'r', text: '汉字👋' };
describe('text runs', () => {
  it('decodes split UTF-8 and requires an explicit matching terminal event', async () => {
    let text = '';
    await readTextEvents(feed([start, delta, { type: 'completed', run_id: 'r' }]), (e) => {
      text += e.text ?? '';
    });
    expect(text).toBe('汉字👋');
    await expect(readTextEvents(feed([start, delta]), () => {})).rejects.toThrow('断开');
    await expect(readTextEvents(feed([start, { type: 'completed', run_id: 'other' }]), () => {})).rejects.toThrow(
      '不匹配',
    );
  });
  it('keeps the upstream protocol independent from delivery; unknown is buffered in auto', () => {
    expect(resolveView(routes, newChoice, 'heighliner', false).mode).toBe('stream');
    expect(resolveView(routes, { protocol: 'messages', mode: 'auto' }, 'heighliner', false).mode).toBe('buffered');
    expect(resolveView(routes, { protocol: 'responses', mode: 'buffered' }, 'heighliner', false).route?.wire).toBe(
      'responses',
    );
    expect(compileTextPayload(card, [card]).text_options).toEqual(oldChoice);
  });
  it('restores interrupted results as incomplete and blocks both linking and direct compilation', () => {
    const [part] = normalizeCards([
      { ...card, id: 'r', role: 'result', textRunId: 'r', status: 'running', textOutput: '半段' },
    ]);
    expect(part.status).toBe('failed');
    expect(part.textOutput).toBe('半段');
    expect(hasOutputPort(part)).toBe(false);
    expect(connectCards(part, card).ok).toBe(false);
    expect(() => withEffectivePrompt({ ...card, promptSourceId: 'r' }, [part])).toThrow('未完成');
    expect(withEffectivePrompt({ ...card, promptSourceId: 'r' }, [{ ...part, status: 'succeeded' }]).prompt).toBe(
      '半段',
    );
  });
});
