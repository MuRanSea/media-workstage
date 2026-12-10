import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type Dispatch,
  type SetStateAction,
} from 'react';
import type { SpatialCard } from '../types/canvas.ts';
import { newCardId } from '../engine/cardFactory.ts';
import { placeResult, resultDraft, resultCardsOf, type HeightOf } from '../engine/resultCards.ts';
import { apiRunText, type GenerateTextPayload } from '../services/api.ts';

interface Live {
  id: string;
  source: string;
  controller: AbortController;
  text: string;
  phase: string;
  accepted: boolean;
  seen: boolean;
}
class TextRuns {
  readonly runs = new Map<string, Live>();
  private version = 0;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setTimeout>;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.version;
  notify = () => {
    if (this.timer !== undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.version++;
      for (const fn of this.listeners) fn();
    }, 60);
  };
  dispose() {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const r of this.runs.values()) r.controller.abort();
    this.runs.clear();
  }
}
const empty = new TextRuns();
export const TextRunsContext = createContext(empty);
export function useCardTextRuns(cardId: string) {
  const s = useContext(TextRunsContext);
  useSyncExternalStore(s.subscribe, s.snapshot, s.snapshot);
  return [...s.runs.values()].filter((r) => r.id === cardId || r.source === cardId);
}
export function useRunText(
  cards: SpatialCard[],
  setCards: Dispatch<SetStateAction<SpatialCard[]>>,
  heightOf: HeightOf,
) {
  const [store] = useState(() => new TextRuns());
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      store.dispose();
    };
  }, [store]);
  useEffect(() => {
    const ids = new Set(cards.map((c) => c.id));
    for (const r of store.runs.values()) {
      if (ids.has(r.id)) r.seen = true;
      if ((r.seen && !ids.has(r.id)) || (!r.accepted && !ids.has(r.source))) r.controller.abort();
    }
    // Undo may restore a placeholder after its request was cancelled. Never resurrect a run.
    if (cards.some((c) => c.textRunId && c.status === 'running' && !store.runs.has(c.id)))
      setCards((all) =>
        all.map((c) =>
          c.textRunId && c.status === 'running' && !store.runs.has(c.id)
            ? { ...c, status: 'failed', errorMessage: '未完成 · 运行已中断' }
            : c,
        ),
      );
  }, [cards, store, setCards]);
  const run = async (card: SpatialCard, payload: GenerateTextPayload, buffered: boolean) => {
    const id = `result-text-${newCardId()}`,
      controller = new AbortController();
    const live: Live = {
      id,
      source: card.id,
      controller,
      text: '',
      phase: buffered ? '等待完整结果' : '等待服务商',
      accepted: false,
      seen: false,
    };
    store.runs.set(id, live);
    store.notify();
    let checkpoint: ReturnType<typeof setTimeout> | undefined;
    const patch = (values: Partial<SpatialCard>) => {
      if (mounted.current) setCards((all) => all.map((c) => (c.id === id ? { ...c, ...values } : c)));
    };
    try {
      await apiRunText(payload, controller.signal, (e) => {
        if (controller.signal.aborted || !mounted.current) throw new Error('已停止接收');
        switch (e.type) {
          case 'started': {
            live.accepted = true;
            const plan = e.plan!;
            live.phase = plan.mode === 'buffered' ? '等待完整结果' : '正在接收';
            const submitted = { ...card, prompt: payload.prompt };
            setCards((all) => {
              const draft = resultDraft(submitted, id, `${card.title} #${resultCardsOf(all, card.id).length + 1}`);
              draft.status = 'running';
              draft.textRunId = e.run_id;
              draft.snapshot!.params = {
                ...draft.snapshot!.params,
                ...(e.request_id ? { textRequestId: e.request_id } : {}),
                textProtocol: plan.protocol,
                textMode: plan.mode,
                textSelection: payload.text_options?.protocol ?? 'legacy',
                textThinking: plan.effort ?? plan.budget ?? '模型默认',
              };
              return [
                ...all.map((c) => (c.id === card.id && c.errorMessage ? { ...c, errorMessage: undefined } : c)),
                placeResult(all, submitted, draft, heightOf),
              ];
            });
            break;
          }
          case 'thinking':
            live.phase = '思考中';
            break;
          case 'text_delta':
            live.text += e.text ?? '';
            live.phase = '正在生成';
            if (checkpoint === undefined)
              checkpoint = setTimeout(() => {
                checkpoint = undefined;
                patch({ textOutput: live.text });
              }, 3000);
            break;
          case 'completed':
            patch({ textOutput: live.text.trim(), progress: 100, status: 'succeeded', errorMessage: undefined });
            break;
        }
        store.notify();
      });
    } catch (err) {
      const stopped = controller.signal.aborted,
        msg = stopped ? '已停止接收' : (err as Error).message;
      if (live.accepted)
        patch({ textOutput: live.text, status: stopped ? 'cancelled' : 'failed', errorMessage: `未完成 · ${msg}` });
      else if (mounted.current)
        setCards((all) => all.map((c) => (c.id === card.id ? { ...c, errorMessage: msg } : c)));
    } finally {
      clearTimeout(checkpoint);
      store.runs.delete(id);
      if (mounted.current) store.notify();
    }
  };
  return { store, run };
}
