import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { useCreationKits } from '../../api/creationKits';
import { useSeries } from '../../api/series';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import type { LoraSlotOverrides } from '../../api/workflowLoras';
import {
  useAssemble,
  useWorkshop,
  useQueueAction,
  requireQueueAccepted,
  type GenerationOptions,
  type Preset,
} from '../../api/workshop';
import { limitTitle } from '../../app/format';
import { Icon } from '../../app/icons';
import { toast, toastError } from '../../components/toast';
import { ownCancel } from '../../components/topLayer';
import { QueryError } from '../../app/errors';
import { AssemblyCanvas, EMPTY_DESIGN, canvasTasks, type CanvasDesign } from './AssemblyCanvas';
import { AssemblyReview } from './AssemblyReview';
import { AssemblyIntents } from './assemblyIntent';
import { AssemblePresets } from './AssemblePresets';
import { GenerationSettings, GenerationSummary, useGenerationServices } from './GenerationSettings';
import { workshopHref } from './workshopSource';
import './creation-kits.css';
import './assemble-dialog.css';

const STEPS = ['story', 'presets', 'name'] as const;
const displayName = (p: Preset) =>
  p.entries.find((e) => e.key === 'character_display_name')?.value.trim() ||
  p.title.split('·')[0].trim();

/** Keep the toolbar, then the step list, whenever the first field still fits. */
function revealStep(heading: HTMLElement) {
  const body = heading.closest('.modal-body');
  const steps = body?.querySelector('.assembly-stepper');
  const field = heading.closest('.designer-step')?.querySelector('input, select, button');
  if (!body || !steps || !field) return;
  const top = body.getBoundingClientRect().top - body.scrollTop;
  const bottom = field.getBoundingClientRect().bottom + 10;
  if (bottom - top <= body.clientHeight) {
    body.scrollTop = 0;
    return;
  }
  const stepsTop = steps.getBoundingClientRect().top - 10;
  const start =
    bottom - stepsTop <= body.clientHeight ? stepsTop : heading.getBoundingClientRect().top - 10;
  body.scrollTop = start - top;
}

/** Storyboard, optional presets, and frozen generation settings form one task. */
export default function AssembleDialog({
  initialStory,
  onClose,
}: {
  initialStory?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  const [params] = useSearchParams();
  const [kitId, setKitId] = useState(params.get('kit') ?? '');
  const kits = useCreationKits();
  const ws = useWorkshop();
  const kit = useSeries(kitId || undefined);
  const source = kitId ? (kit.data?.kind === 'kit' ? kit.data : undefined) : ws.data;
  const sourcePending = kitId ? kit.isPending : ws.isPending;
  const boards = useEpisodeDirectory(source?.id);
  const assemble = useAssemble(kitId || undefined);
  const queue = useQueueAction();
  const [mode, setMode] = useState<'wizard' | 'canvas'>('wizard');
  const [design, setDesign] = useState<CanvasDesign>(EMPTY_DESIGN);
  const [submission, setSubmission] = useState<'start' | 'later' | null>(null);
  const busy = submission !== null;
  const startLabel = t(
    submission === 'start' ? 'config.workflow.trial.pending' : 'ws.generation.start',
  );
  const [stage, setStage] = useState<(typeof STEPS)[number]>('story');
  const [story, setStory] = useState(initialStory ?? '');
  const [generation, setGeneration] = useState<GenerationOptions>();
  const [slotOverrides, setSlotOverrides] = useState<LoraSlotOverrides>();
  const services = useGenerationServices(generation);
  const collection = services.settings.data?.collection_title || t('classic.shelf.defaultTitle');
  const routeRef = useRef<HTMLSelectElement>(null);
  const stepHeading = useRef<HTMLHeadingElement>(null);
  const focusAfterStep = useRef<'heading' | 'service' | null>(null);
  const [chosen, setChosen] = useState<string[] | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [variables, setVariables] = useState<Record<string, string>>({});
  const intents = useRef(new AssemblyIntents());
  const presets = source?.presets ?? [];
  const steps = STEPS.filter((key) => key !== 'presets' || presets.length > 0);
  const step = Math.max(0, steps.indexOf(stage));
  const reviewing = steps[step] === 'name';
  const items = boards.data ?? [];
  const storyId = story ? items.find((item) => item.id === story)?.id : items[0]?.id;
  const board = items.find((b) => b.id === storyId);
  const storyReady = !!board && board.panel_count > 0;
  const canvasReady =
    design.stories.length > 0 &&
    design.stories.every((node) =>
      items.some((item) => item.id === node.storyId && item.panel_count > 0),
    );

  useEffect(() => {
    const d = ref.current;
    if (!d || d.open) return;
    if (typeof d.showModal === 'function') d.showModal();
    else d.setAttribute('open', '');
  }, []);

  const picked = chosen ?? [];
  const ordered = picked
    .map((id) => presets.find((p) => p.id === id))
    .filter((p): p is Preset => !!p);
  const first = presets.find((p) => p.id === picked[0]);
  const defaultTitle = [board?.title, first ? displayName(first) : ''].filter(Boolean).join(' · ');
  const name = title ?? limitTitle(defaultTitle, 120);
  const serviceReady = services.valid;
  const readyToStart = services.ready && !sourcePending;
  const serviceNotice =
    mode === 'wizard' && reviewing && serviceReady && !services.loading
      ? services.pendingBinding
        ? t('ws.generation.reviewBinding')
        : !services.exists
          ? t('ws.generation.reviewUnavailable')
          : null
      : null;
  const changeStep = (target: typeof stage, focus: 'heading' | 'service' = 'heading') => {
    focusAfterStep.current = focus;
    setStage(target);
  };
  // Move focus only on explicit navigation. A reused Next button can otherwise
  // keep focus as it becomes Start, and long steps can inherit the old scroll.
  useLayoutEffect(() => {
    const focus = focusAfterStep.current;
    if (!focus || busy) return;
    const target = focus === 'service' ? routeRef.current : stepHeading.current;
    if (!target || (focus === 'service' && services.loading)) return;
    focusAfterStep.current = null;
    target.focus({ preventScroll: true });
    if (focus === 'service') target.scrollIntoView?.({ block: 'center' });
    else revealStep(target);
  }, [stage, services.loading, busy]);
  const generationRequest = {
    generation,
    ...(generation?.workflow_id && slotOverrides ? { slot_overrides: slotOverrides } : {}),
  };
  const request = {
    storyboard_id: storyId ?? '',
    preset_ids: picked,
    title: name,
    ...generationRequest,
    variables,
  };
  const intentKey = intents.current.keyFor('wizard', request);
  const changeSource = (id: string) => {
    setKitId(id);
    setStory('');
    setGeneration(undefined);
    setSlotOverrides(undefined);
    setChosen(null);
    setTitle(null);
    setVariables({});
    setDesign(EMPTY_DESIGN);
    setStage('story');
    intents.current = new AssemblyIntents();
    assemble.reset();
  };
  // Synchronize per-node intent keys when request contents change, ignoring canvas movement.
  design.stories.forEach((node) =>
    intents.current.keyFor(node.id, {
      storyboard_id: node.storyId,
      preset_ids: design.presets
        .filter((p) => design.edges.some((edge) => edge.story === node.id && edge.preset === p.id))
        .map((p) => p.presetId),
      title: node.title.trim(),
      ...generationRequest,
    }),
  );
  intents.current.retain(['wizard', ...design.stories.map((node) => node.id)]);

  const toggle = (id: string) =>
    setChosen(picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id]);
  const submit = async (start: boolean) => {
    if (!storyReady || busy) return;
    setSubmission(start ? 'start' : 'later');
    try {
      const made = await assemble.mutateAsync({ ...request, idempotency_key: intentKey });
      if (start) {
        const result = await queue.mutateAsync({ action: 'start', ids: [made.series.id!] });
        requireQueueAccepted(result, made.series.id!);
      }
      intents.current.clear('wizard');
      toast(t(start ? 'ws.generation.started' : 'ws.assemble.added'));
      close();
    } catch (error) {
      toastError(error);
    } finally {
      setSubmission(null);
    }
  };
  const close = () => {
    ref.current?.close?.();
    onClose();
  };
  const changeDesign = (next: CanvasDesign) => {
    setDesign(next);
  };
  /** Canvas mode uses the same settings and queue as the guided form. */
  const submitCanvas = async (start: boolean) => {
    if (!canvasReady || busy) return;
    let tasks;
    try {
      tasks = canvasTasks(design, {
        empty: t('ws.canvas.needStory'),
        unlinked: t('ws.canvas.needPreset'),
      });
    } catch (e) {
      toastError(e);
      return;
    }
    setSubmission(start ? 'start' : 'later');
    let done = 0;
    try {
      for (const [i, task] of tasks.entries()) {
        const body = { ...task, ...generationRequest };
        const node = design.stories[i].id;
        const made = await assemble.mutateAsync({
          ...body,
          idempotency_key: intents.current.keyFor(node, body),
        });
        if (start) {
          const result = await queue.mutateAsync({ action: 'start', ids: [made.series.id!] });
          requireQueueAccepted(result, made.series.id!);
        }
        intents.current.clear(node);
        done += 1;
      }
      toast(t('ws.canvas.added', { count: done }));
      close();
    } catch (e) {
      if (done) toast(t('ws.canvas.added', { count: done }));
      toastError(e);
      // Drop the nodes that already became tasks so a retry does not duplicate them.
      const left = design.stories.slice(done);
      setDesign({
        ...design,
        stories: left,
        edges: design.edges.filter((x) => left.some((n) => n.id === x.story)),
      });
    } finally {
      setSubmission(null);
    }
  };
  const environment = (
    <section className="designer-card designer-environment">
      <GenerationSettings
        services={services}
        routeRef={routeRef}
        onChange={(next) => {
          if (next.workflow_id !== generation?.workflow_id) setSlotOverrides(undefined);
          setGeneration(next);
        }}
        lora={{ value: slotOverrides, onChange: setSlotOverrides }}
        defaultProfile={source?.default_profile_id}
        sourceDefaults={source?.generation_defaults}
        waiting={sourcePending}
        disabled={busy}
        onConfigure={close}
      />
    </section>
  );

  return (
    <dialog
      id="modal"
      ref={ref}
      className="modal-wide assembly-designer"
      data-mode={mode}
      aria-labelledby="modal-title"
      aria-busy={busy}
      onCancel={(e) => {
        if (!ownCancel(e)) return;
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <header className="modal-head">
        <div className="grow">
          <h2 id="modal-title">{t('ws.queue.new')}</h2>
        </div>
        <button
          type="button"
          className="ibtn"
          aria-label={t('ws.close')}
          disabled={busy}
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </header>
      <div className="modal-body" inert={busy}>
        <div className="designer-toolbar">
          <div className="field creation-kit-source">
            <label className="label" htmlFor="designer-source">
              {t('kits.source')}
            </label>
            <select
              className="input"
              id="designer-source"
              value={kitId}
              disabled={assemble.isPending || busy}
              onChange={(event) => changeSource(event.target.value)}
            >
              <option value="">{t('kits.workshop')}</option>
              {kitId && !kits.data?.some((kit) => kit.id === kitId) ? (
                <option value={kitId}>
                  {sourcePending ? t('kits.loadingSource') : t('kits.missingSource')}
                </option>
              ) : null}
              {(kits.data ?? []).map((kit) => (
                <option key={kit.id} value={kit.id}>
                  {kit.title}
                </option>
              ))}
            </select>
            {kitId && source ? (
              <Link
                className="btn small"
                to={workshopHref(storyId ? `/workshop/story/${storyId}` : '/workshop/story', kitId)}
                onClick={close}
              >
                {t('workshopSource.edit')}
              </Link>
            ) : null}
          </div>
          <div className="designer-modes" role="group" aria-label={t('ws.assemble.mode')}>
            {(['wizard', 'canvas'] as const).map((m) => (
              <button
                key={m}
                type="button"
                className={`btn ${mode === m ? 'active' : 'ghost'}`}
                aria-pressed={mode === m}
                disabled={busy}
                onClick={() => {
                  setMode(m);
                }}
              >
                <Icon name={m === 'wizard' ? 'list' : 'nodes'} sm />
                {t(m === 'wizard' ? 'ws.assemble.wizard' : 'ws.canvas.mode')}
              </button>
            ))}
          </div>
        </div>
        {kits.isError ? <QueryError error={kits.error} onRetry={kits.refetch} /> : null}
        {kitId && kit.error ? <QueryError error={kit.error} onRetry={kit.refetch} /> : null}
        {kitId && !sourcePending && !source && !kits.isError ? (
          <p className="notice warn">{t('kits.missingSource')}</p>
        ) : null}
        {boards.isError ? <QueryError error={boards.error} onRetry={boards.refetch} /> : null}
        {mode === 'canvas' ? (
          <>
            <div className="canvas-environment">
              <div className="designer-columns">
                <div className="designer-main">{environment}</div>
              </div>
            </div>
            <AssemblyCanvas
              design={design}
              onChange={changeDesign}
              boards={items}
              presets={presets}
            />
          </>
        ) : (
          <div className="designer-workbench">
            <ol className="assembly-stepper" aria-label={t('ws.assemble.steps')}>
              {steps.map((s, i) => (
                <li
                  key={s}
                  className={i === step ? 'active' : i < step ? 'done' : ''}
                  aria-current={i === step ? 'step' : undefined}
                >
                  <b>{i < step ? <Icon name="check" sm /> : i + 1}</b>
                  <span>{t(`ws.assemble.step.${s}`)}</span>
                </li>
              ))}
            </ol>
            {steps[step] === 'story' ? (
              <section className="designer-step" data-step="0">
                <header className="designer-step-head">
                  <h3 ref={stepHeading} tabIndex={-1}>
                    {t('ws.assemble.storyTitle')}
                  </h3>
                </header>
                <div className="designer-story-settings">
                  <section className="designer-card">
                    <div className="field">
                      <label className="label" htmlFor="designer-story">
                        {t('ws.assemble.story')}
                      </label>
                      <select
                        className="input"
                        id="designer-story"
                        value={storyId ?? ''}
                        disabled={!items.length}
                        onChange={(e) => {
                          setStory(e.target.value);
                          setChosen(null);
                          setTitle(null);
                          setVariables({});
                        }}
                      >
                        {story && !board && boards.isSuccess ? (
                          <option value="" disabled>
                            {t('workshopSource.storyMissing')}
                          </option>
                        ) : null}
                        {items.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.title} · {t('ws.story.frames', { count: b.panel_count })}
                          </option>
                        ))}
                      </select>
                      {board && !storyReady ? (
                        <div className="help" role="status">
                          {t('ws.generation.emptyStory')}{' '}
                          <Link
                            to={workshopHref(`/workshop/story/${board.id}`, kitId)}
                            onClick={close}
                          >
                            {t('ws.generation.editStory')}
                          </Link>
                        </div>
                      ) : null}
                    </div>
                  </section>
                  {environment}
                </div>
              </section>
            ) : steps[step] === 'presets' ? (
              <section className="designer-step" data-step="1">
                <header className="designer-step-head">
                  <h3 ref={stepHeading} tabIndex={-1}>
                    {t('ws.assemble.presetsTitle')}
                  </h3>
                  <p>{t('ws.assemble.presetsLede')}</p>
                </header>
                <AssemblePresets
                  host={ref.current}
                  presets={presets}
                  ordered={ordered}
                  onToggle={toggle}
                  onMove={(id, offset) => {
                    const index = ordered.findIndex((preset) => preset.id === id);
                    const other = ordered[index + offset];
                    if (index < 0 || !other) return;
                    const next = [...picked];
                    const from = next.indexOf(id);
                    const to = next.indexOf(other.id!);
                    [next[from], next[to]] = [next[to], next[from]];
                    setChosen(next);
                  }}
                />
              </section>
            ) : (
              <section className="designer-step" data-step="2">
                <header className="designer-step-head">
                  <h3 ref={stepHeading} tabIndex={-1}>
                    {t('ws.assemble.nameTitle')}
                  </h3>
                </header>
                <div className="designer-columns designer-naming">
                  <div className="designer-main">
                    <section className="designer-card">
                      <div className="field">
                        <label className="label" htmlFor="designer-title">
                          {t('ws.assemble.albumName')}
                        </label>
                        <input
                          className="input"
                          id="designer-title"
                          value={name}
                          disabled={busy}
                          maxLength={120}
                          placeholder={t('ws.assemble.albumNameHint')}
                          onChange={(e) => setTitle(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label className="label" htmlFor="designer-project">
                          {t('ws.assemble.collection')}
                        </label>
                        <select className="input" id="designer-project" value="default" disabled>
                          <option value="default">{collection}</option>
                        </select>
                      </div>
                    </section>
                    <AssemblyReview
                      body={request}
                      kitId={kitId || undefined}
                      variables={variables}
                      onVariables={setVariables}
                    />
                  </div>
                  <aside className="designer-side">
                    <section className="designer-card designer-summary-card">
                      <header className="designer-card-head">
                        <h4>{t('ws.assemble.summary')}</h4>
                      </header>
                      <dl className="designer-summary">
                        <div className="designer-summary-row">
                          <dt>{t('ws.assemble.story')}</dt>
                          <dd>
                            <span>{board?.title}</span>
                            <small>
                              {t('ws.story.frames', { count: board?.panel_count ?? 0 })}
                            </small>
                          </dd>
                        </div>
                        <div className="designer-summary-row">
                          <dt>{t('ws.assemble.collection')}</dt>
                          <dd>
                            <span>{collection}</span>
                          </dd>
                        </div>
                        <GenerationSummary services={services} slotOverrides={slotOverrides} />
                        {ordered.length > 0 ? (
                          <div className="designer-summary-row is-chips">
                            <dt>{t('ws.assemble.presets')}</dt>
                            <dd>
                              {ordered.map((p, index) => (
                                <span className="designer-summary-chip" key={p.id}>
                                  <span>
                                    {index + 1}. {p.title}
                                  </span>
                                </span>
                              ))}
                            </dd>
                          </div>
                        ) : null}
                      </dl>
                    </section>
                  </aside>
                </div>
              </section>
            )}
          </div>
        )}
      </div>
      <div className="modal-footer designer-footer">
        {serviceNotice ? (
          <div className="designer-service-notice">
            <span id="designer-service-reason" role="status">
              {serviceNotice}
            </span>
            <button
              type="button"
              className="btn ghost"
              disabled={busy}
              onClick={() => changeStep('story', 'service')}
            >
              {t('ws.generation.changeRoute')}
            </button>
          </div>
        ) : null}
        <span className={serviceNotice ? 'sr-only' : 'designer-footer-hint'}>
          {mode === 'canvas'
            ? t('ws.canvas.footer', {
                stories: design.stories.length,
                edges: design.edges.length,
              })
            : t('ws.assemble.stepOf', { n: step + 1, total: steps.length })}
        </span>
        <span className="grow" />
        <button type="button" className="btn ghost" disabled={busy} onClick={close}>
          {t('ws.cancel')}
        </button>
        {mode === 'wizard' && step > 0 ? (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => changeStep(steps[step - 1])}
          >
            <Icon name="arrow" className="is-back" />
            {t('ws.assemble.prev')}
          </button>
        ) : null}
        {mode === 'canvas' || reviewing ? (
          <button
            type="button"
            className="btn"
            aria-describedby={serviceNotice ? 'designer-service-reason' : undefined}
            disabled={
              !source || !serviceReady || busy || (mode === 'canvas' ? !canvasReady : !storyReady)
            }
            onClick={() => void (mode === 'canvas' ? submitCanvas(false) : submit(false))}
          >
            {t(submission === 'later' ? 'config.workflow.trial.pending' : 'ws.generation.later')}
          </button>
        ) : null}
        {mode === 'canvas' ? (
          <button
            type="button"
            className="btn primary"
            disabled={!source || !serviceReady || !readyToStart || !canvasReady || busy}
            title={design.stories.length ? undefined : t('ws.canvas.needStory')}
            onClick={() => void submitCanvas(true)}
          >
            <Icon name="plus" />
            {startLabel}
          </button>
        ) : null}
        {mode === 'canvas' ? null : !reviewing ? (
          <button
            type="button"
            className="btn primary"
            disabled={!source || !storyReady || !serviceReady}
            onClick={() => changeStep(steps[step + 1])}
          >
            <Icon name="arrow" />
            {t('ws.assemble.next')}
          </button>
        ) : (
          <button
            type="button"
            className="btn primary"
            aria-describedby={serviceNotice ? 'designer-service-reason' : undefined}
            disabled={
              !source ||
              !storyReady ||
              !serviceReady ||
              !readyToStart ||
              name.length > 120 ||
              assemble.isPending ||
              busy
            }
            onClick={() => void submit(true)}
          >
            <Icon name="plus" />
            {startLabel}
          </button>
        )}
      </div>
    </dialog>
  );
}
