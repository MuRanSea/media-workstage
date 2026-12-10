import { invalidChoice, oldChoice, resolveView } from '../services/textRuns.ts';
import { TextRunsContext, useRunText } from './useRunText.ts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { type CanvasSection, type ResultActionDto, type SpatialCard } from '../types/canvas.ts';
import { SpatialCanvas } from './SpatialCanvas.tsx';
import { ProjectSwitcher } from './ProjectSwitcher.tsx';
import {
  apiCreateTask,
  apiGetTask,
  apiUploadLink42Asset,
  getBufferedTaskEvent,
  subscribeTaskEvents,
} from '../services/api.ts';
import { apiCancelMediaTask, apiRefreshMediaBilling, apiRetryMediaDelivery } from '../services/media.ts';
import { readBilling } from '../engine/mediaBilling.ts';
import { apiGetProject, apiRenameProject, type ProjectDocument } from '../services/projects.ts';
import { navigate } from '../services/router.ts';
import { useProjectActions } from './useProjectActions.ts';
import { Button, useDialogs, useToast } from './ui/index.ts';
import { compileCardImagePayload } from '../engine/compiler.ts';
import { compileCardVideoPayload } from '../engine/videoCompiler.ts';
import { compileFinalizePayload, compileHeighliner3DPayload } from '../engine/heighlinerCompiler.ts';
import { withEffectivePrompt } from '../engine/connections.ts';
import { compileTextPayload } from '../engine/textCompiler.ts';
import { link42PendingUploads, rememberLink42Asset } from '../engine/link42.ts';
import { protocolOf } from '../engine/providers.ts';
import { MISSING_PROVIDER_HINT, isProviderMissing } from '../engine/channelModels.ts';
import { useChannels } from '../services/channels.ts';
import {
  actionKey,
  actionLabel,
  addOriginResult,
  addPendingResult,
  applyTaskToCards,
  updateTaskBilling,
  settleTextRun,
  type HeightOf,
} from '../engine/resultCards.ts';
import { compileActionPayload, compileDescribePayload, findDescribeProvider, isMidjourney } from '../engine/midjourney.ts';
import { isHeighliner } from '../engine/capability.ts';
import type { BackendTaskResponse } from '../services/api.ts';
import { cardsAwaitingTask, normalizeCards, normalizeViewport, restoredAwaitingTask } from '../engine/projectDoc.ts';
import { setActiveProjectId } from '../engine/assetPaths.ts';
import { useAutosave } from '../engine/useAutosave.ts';
import { createCardMetrics } from '../engine/cardMetrics.ts';
import { normalizeSections } from '../engine/sections.ts';
import { CardMetricsContext } from './cards/CardMetricsContext.tsx';

/** Loads a project, then mounts its canvas. */
export function CanvasPage({ projectId }: { projectId: string }) {
  const [doc, setDoc] = useState<ProjectDocument | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiGetProject(projectId)
      .then((d) => !cancelled && setDoc(d))
      .catch((err) => !cancelled && setError((err as Error).message));
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  if (error) {
    return (
      <div className="w-screen h-screen flex flex-col items-center justify-center gap-4 bg-canvas-bg text-slate-300">
        <p className="text-sm">无法打开工程：{error}</p>
        <Button onClick={() => navigate('/')}>返回工程列表</Button>
      </div>
    );
  }
  if (!doc) {
    return (
      <div className="w-screen h-screen flex items-center justify-center bg-canvas-bg text-xs text-slate-500">
        正在打开工程…
      </div>
    );
  }
  return <ProjectCanvas key={doc.id} doc={doc} />;
}

function ProjectCanvas({ doc }: { doc: ProjectDocument }) {
  const projectId = doc.id;
  // Card media paths resolve against this project's folder.
  setActiveProjectId(projectId);

  const [cards, setCards] = useState<SpatialCard[]>(() => normalizeCards(doc.cards));
  const [sections, setSections] = useState<CanvasSection[]>(() => normalizeSections(doc.sections));
  const [initialViewport] = useState(() => normalizeViewport(doc.viewport));
  const [name, setName] = useState(doc.name);
  const toast = useToast();
  const { confirm } = useDialogs();
  const mediaActions = useRef(new Set<string>());
  const providers = useChannels();
  const { create: createProject } = useProjectActions();
  const { saveState, lastError, onViewportChange } = useAutosave({
    projectId,
    initialRevision: doc.revision,
    cards,
    sections,
  });

  useEffect(() => {
    document.title = `${name} · Media Workstage`;
  }, [name]);

  // Cards on screen report their rendered height here; new result cards are placed clear of them.
  const [metrics] = useState(createCardMetrics);
  const measuredHeight = useCallback<HeightOf>((card) => metrics.get(card.id), [metrics]);
  useEffect(() => metrics.retain(new Set(cards.map((c) => c.id))), [cards, metrics]);

  const updateTaskCards = useCallback((task: BackendTaskResponse) => {
    setCards((prev) => applyTaskToCards(prev, task, measuredHeight));
  }, [measuredHeight]);

  // Generation cards whose submit request is in flight: a double click must not submit twice.
  // The ref guards synchronously; the state disables the button.
  const submittingRef = useRef(new Set<string>());
  const [submittingIds, setSubmittingIds] = useState<ReadonlySet<string>>(() => new Set());
  const setSubmitting = (cardId: string, on: boolean) => {
    if (on) submittingRef.current.add(cardId);
    else submittingRef.current.delete(cardId);
    setSubmittingIds(new Set(submittingRef.current));
  };

  // Counts include the interval before the provider has accepted the run.
  const [textRuns, setTextRuns] = useState<ReadonlyMap<string, number>>(() => new Map());
  const countTextRun = (cardId: string, delta: number) =>
    setTextRuns((prev) => {
      const next = new Map(prev);
      const n = (next.get(cardId) ?? 0) + delta;
      if (n > 0) next.set(cardId, n);
      else next.delete(cardId);
      return next;
    });

  /** Catches `awaiting` cards up with their tasks' latest state. */
  const fetchTasks = useCallback(
    (awaiting: SpatialCard[]) => {
      for (const taskId of new Set(awaiting.flatMap((card) => card.taskId ? [card.taskId] : []))) {
        apiGetTask(taskId)
          .then(updateTaskCards)
          .catch(() => {});
      }
    },
    [updateTaskCards]
  );

  // Tasks that finished while the project was closed never reached us over SSE.
  useEffect(() => {
    const pendingBilling = cards.filter((card) => ['reserved', 'reconciling', 'release_pending'].includes(readBilling(card.billingDetailsJson)?.status ?? ''));
    fetchTasks([...cardsAwaitingTask(cards), ...pendingBilling]);
    // Only on open: later updates arrive over SSE.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A placeholder brought back by undo missed the events sent while it was deleted.
  const fetchRestoredTasks = useCallback(
    (restored: SpatialCard[], before: SpatialCard[]) => fetchTasks(restoredAwaitingTask(restored, before)),
    [fetchTasks]
  );

  // Subscribe to SSE backend push events
  useEffect(() => {
    return subscribeTaskEvents((eventType, task) => {
      if (eventType === 'task.billing') {
        setCards((prev) => updateTaskBilling(prev, task));
      } else if (eventType === 'task.progress' || eventType === 'task.succeeded' || eventType === 'task.failed') {
        updateTaskCards(task);
      }
    });
  }, [updateTaskCards]);

  const handleMediaAction = async (card: SpatialCard, action: 'cancel' | 'billing' | 'redownload') => {
    const id = card.taskId;
    if (!id || mediaActions.current.has(id)) return;
    mediaActions.current.add(id);
    try {
      if (action === 'cancel') {
        if (!await confirm({ title: '取消生成任务', message: '网关只允许取消可撤销的排队任务，最终状态和额度释放请以原任务查询为准。', confirmText: '请求取消', danger: true })) return;
        await apiCancelMediaTask(id, projectId);
        toast('已发送取消请求，等待原任务状态更新');
      } else if (action === 'redownload') {
        await apiRetryMediaDelivery(id, projectId);
        toast('已请求补下载原任务文件，不会重新生成');
      } else {
        const task = await apiRefreshMediaBilling(id, projectId);
        setCards((prev) => updateTaskBilling(prev, task));
        toast('已查询原任务账务');
      }
    } catch (err) { toast((err as Error).message, { tone: 'error' }); }
    finally { mediaActions.current.delete(id); }
  };

  const handleRename = async (next: string) => {
    const prev = name;
    setName(next);
    try {
      await apiRenameProject(projectId, next);
    } catch (err) {
      setName(prev);
      toast(`重命名失败：${(err as Error).message}`, { tone: 'error' });
    }
  };

  const prepareLink42 = async (card: SpatialCard, source: SpatialCard[]): Promise<SpatialCard[]> => {
    if (protocolOf(card.provider) !== 'link42' || !card.provider || !projectId) return source;
    let next = source;
    for (const item of link42PendingUploads(card, next)) {
      const reference = await apiUploadLink42Asset(card.provider, { project_id: projectId, local_path: item.localPath, kind: item.kind });
      next = rememberLink42Asset(next, item.cardId, card.provider, reference);
    }
    if (next !== source) setCards(next);
    return next;
  };

  const textRuntime = useRunText(cards, setCards, measuredHeight);
  const runTextGeneration = async (card: SpatialCard) => {
    countTextRun(card.id, 1);
    try {
      const ready = await prepareLink42(card, cards);
      const current = ready.find((c) => c.id === card.id) ?? card;
      const payload = compileTextPayload(current, ready);
      const channel = providers.find(p => p.id === card.provider);
      const choice = payload.text_options ?? oldChoice;
      const actual = resolveView(channel?.text_routes?.[card.model] ?? [], choice, channel?.protocol, !!payload.images?.length);
      const invalid = invalidChoice(choice, actual.route);
      if (invalid) throw new Error(invalid);
      await textRuntime.run(card, { ...payload, project_id: projectId }, actual.mode === 'buffered');
    } catch (err) {
      const error = (err as Error).message || '文本生成失败';
      setCards(prev => settleTextRun(prev, card, { error }, measuredHeight));
    } finally {
      countTextRun(card.id, -1);
    }
  };

  const handleTriggerGenerate = async (cardId: string) => {
    const targetCard = cards.find((c) => c.id === cardId);
    // Result cards are finished outputs: only their generation card runs again.
    if (!targetCard || targetCard.role !== 'generation') return;
    // Also reached from the context menu, which does not know the provider is gone.
    if (isProviderMissing(providers, targetCard.provider)) {
      toast(MISSING_PROVIDER_HINT, { tone: 'error' });
      return;
    }
    await (targetCard.type === 'text' ? runTextGeneration(targetCard) : submitGeneration(targetCard));
  };

  /**
   * Runs a generation card once. The card keeps no task state: once the backend
   * accepts the task a result card appears next to it and takes all updates.
   * Errors before that point stay on the generation card.
   */
  const submitGeneration = async (card: SpatialCard) => {
    if (submittingRef.current.has(card.id)) return;
    setSubmitting(card.id, true);
    const setError = (errorMessage: string | undefined) =>
      setCards((prev) => prev.map((c) => (c.id === card.id ? { ...c, errorMessage } : c)));
    try {
      // A connected text card supplies the prompt.
      const ready = await prepareLink42(card, cards);
      const current = ready.find((c) => c.id === card.id) ?? card;
      const submitted = withEffectivePrompt(current, ready);
      // A Midjourney Blend mixes its images and needs no prompt; a 3D card may run from images alone.
      const blending = isMidjourney(submitted) && submitted.mjOperation === 'blend';
      // Heighliner image validation is in its compiler: automatic decomposition can be promptless.
      const validatesMediaPrompt = (submitted.type === 'image' || submitted.type === 'video') && isHeighliner(submitted.provider);
      if (!blending && submitted.type !== '3d' && !validatesMediaPrompt && !submitted.prompt.trim()) {
        throw new Error('请先填写提示词');
      }
      const payload =
        submitted.type === 'video'
          ? compileCardVideoPayload(submitted, ready)
          : submitted.type === '3d'
            ? compileHeighliner3DPayload(submitted, ready)
            : compileCardImagePayload(submitted, ready);
      const accepted = await apiCreateTask({ ...payload, project_id: projectId });
      setCards((prev) =>
        addPendingResult(prev, submitted, accepted, measuredHeight).map((c) =>
          c.id === card.id && c.errorMessage ? { ...c, errorMessage: undefined } : c
        )
      );
      await catchUp(accepted);
    } catch (err) {
      setError((err as Error).message || '提交任务失败');
    } finally {
      setSubmitting(card.id, false);
    }
  };

  /** The task may have moved on before its result card existed. */
  const catchUp = async (accepted: BackendTaskResponse) => {
    const latest =
      getBufferedTaskEvent(accepted.id)?.task ??
      (accepted.status === 'queued' ? await apiGetTask(accepted.id).catch(() => undefined) : undefined);
    if (latest) updateTaskCards(latest);
  };

  /**
   * Runs an operation on the result card `sourceId` (a result action, or Describe).
   * Like a generation, its output lands on a new result card once the backend accepts
   * the task; a refusal before that is only reported.
   */
  const runOnResult = async (
    sourceId: string,
    key: string,
    submit: (source: SpatialCard) => Promise<{ accepted: BackendTaskResponse; add: (cards: SpatialCard[], source: SpatialCard) => SpatialCard[] }>
  ) => {
    const source = cards.find((c) => c.id === sourceId);
    if (!source || submittingRef.current.has(key)) return;
    setSubmitting(key, true);
    try {
      const { accepted, add } = await submit(source);
      // The source may have moved while the request was in flight.
      setCards((prev) => add(prev, prev.find((c) => c.id === sourceId) ?? source));
      await catchUp(accepted);
    } catch (err) {
      toast((err as Error).message || '提交任务失败', { tone: 'error' });
    } finally {
      setSubmitting(key, false);
    }
  };

  const handleRunAction = (sourceId: string, action: ResultActionDto) =>
    runOnResult(sourceId, actionKey(sourceId, action.id), async (source) => {
      if (isProviderMissing(providers, source.provider)) throw new Error(MISSING_PROVIDER_HINT);
      const label = actionLabel(action);
      // A video sample's 生成正式视频 yields a video; every other result action (Midjourney's) an image.
      const isVideo = source.type === 'video';
      const accepted = await apiCreateTask({
        ...(isVideo ? compileFinalizePayload(source, action) : compileActionPayload(source, action, label)),
        project_id: projectId,
      });
      const runner = { type: isVideo ? ('video' as const) : ('image' as const), provider: source.provider, model: source.model };
      return {
        accepted,
        add: (all, src) => addOriginResult(all, src, { operation: 'action', label, actionId: action.id }, runner, accepted, measuredHeight),
      };
    });

  const handleDescribe = (sourceId: string) =>
    runOnResult(sourceId, actionKey(sourceId, 'describe'), async (source) => {
      const runner = findDescribeProvider(providers);
      if (!runner) throw new Error('没有配置好的 Midjourney 服务商，无法反推提示词');
      const accepted = await apiCreateTask({ ...compileDescribePayload(source, runner), project_id: projectId });
      return {
        accepted,
        add: (all, src) => addOriginResult(all, src, { operation: 'describe', label: '反推' }, { type: 'text', ...runner }, accepted, measuredHeight),
      };
    });

  return (
    <TextRunsContext.Provider value={textRuntime.store}>
    <CardMetricsContext.Provider value={metrics}>
    <SpatialCanvas
      cards={cards}
      setCards={setCards}
      sections={sections}
      setSections={setSections}
      metrics={metrics}
      onTriggerGenerate={handleTriggerGenerate}
      onRunAction={(sourceId, action) => void handleRunAction(sourceId, action)}
      onDescribe={(sourceId) => void handleDescribe(sourceId)}
      onMediaAction={(card, action) => void handleMediaAction(card, action)}
      submittingIds={submittingIds}
      textRuns={textRuns}
      initialViewport={initialViewport}
      onViewportChange={onViewportChange}
      onRestore={fetchRestoredTasks}
      headerSlot={
        <ProjectSwitcher
          projectId={projectId}
          name={name}
          saveState={saveState}
          saveError={lastError}
          onRename={handleRename}
          onCreateProject={() => void createProject()}
        />
      }
    />
    </CardMetricsContext.Provider>
    </TextRunsContext.Provider>
  );
}
