import { useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useRetryJob } from '../../api/jobs';
import { sentFrames, useRender } from '../../api/production';
import { usePatchSeries } from '../../api/series';
import { Icon } from '../../app/icons';
import { toastError } from '../../components/toast';
import { InlineTitle } from '../../components/ui';
import { reviewPath, useRetryError } from '../jobs/jobControls';
import { scheduledRetry } from '../jobs/renderWait';
import {
  errorCategory,
  failureSummary,
  isPaused,
  pageProgress,
  pendingSaves,
  type PageProgress,
} from './taskProgress';
import type { OverridePart } from './queueView';
import { access, type Task } from './assemblyTasks';
import { AssemblyTaskActions, type AssemblyTaskActionsProps } from './AssemblyTaskActions';
import { AssemblyTaskPages } from './AssemblyTaskPages';

function OverridesSummary({ parts }: { parts: OverridePart[] }) {
  const { t } = useTranslation();
  if (!parts.length) return null;
  return (
    <p className="production-overrides">
      {parts.map((p, i) => (
        <span key={i} title={p.title || undefined}>
          <i>
            {t(`ws.queue.ov.${p.kind}`)}
            {p.key ? ` #${p.key}` : ''}
          </i>
          {p.kind === 'noLora' ? t('ws.queue.ov.none') : p.name}
          {p.kind === 'lora' ? <b>×{p.strength}</b> : null}
        </span>
      ))}
    </p>
  );
}

export function AssemblyTaskCard({
  task,
  selected,
  onToggle,
  context,
  profileName,
  overrides,
  globalConcurrency,
  notice,
  starting,
  dragging,
  drop,
  removing,
  onGripDown,
  onStart,
  onPause,
  onResume,
  onStop,
  onDequeue,
  onRemove,
}: {
  task: Task;
  selected?: boolean;
  onToggle?: () => void;
  context?: boolean;
  profileName?: string;
  overrides: OverridePart[];
  notice?: string;
  dragging: boolean;
  drop: 'before' | 'after' | null;
  onGripDown: (e: ReactPointerEvent<HTMLElement>) => void;
} & AssemblyTaskActionsProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { album, episode, adopted, state } = task;
  const a = access(task);
  const render = useRender(episode?.id ?? '', episode?.panels);
  const patch = usePatchSeries(album.id!);
  const retry = useRetryJob();
  const retryError = useRetryError();
  const [retrying, setRetrying] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const panels = useMemo(
    () => [...(episode?.panels ?? [])].sort((a, b) => a.order - b.order),
    [episode?.panels],
  );
  const checking = !task.ready;
  const pages = pageProgress(episode, task.recent);
  const unresolved = [...pages.values()].find((page) => page.state === 'uncertain');
  const waiting = [...pages.values()]
    .filter((page) => page.state === 'queued' && (page.retryMessage || page.retryAfter))
    .sort((a, b) => (a.retryAfter ?? Infinity) - (b.retryAfter ?? Infinity));
  const nextRetry = scheduledRetry(waiting[0]?.retryAfter);
  const blocked = !unresolved && task.jobs.find((job) => job.state === 'blocked');
  const reviewLink =
    unresolved?.jobId && unresolved.idx != null
      ? reviewPath(unresolved.jobId, unresolved.idx)
      : null;
  const failure = task.failuresSeen ? null : failureSummary(pages, task.recent, task.pendingPanels);
  const retained = panels.flatMap((panel, i) => {
    const page = pages.get(panel.id);
    return page?.state === 'failed' && page.asset ? [i + 1] : [];
  });
  const retainedOnly = !!failure && retained.length === failure.count;
  const failureLink =
    failure?.jobId && failure.idx != null ? reviewPath(failure.jobId, failure.idx) : null;
  const paused = task.jobs.filter((job) => isPaused(job) && job.state !== 'blocked');
  const pausedItems = paused.reduce(
    (sum, job) => sum + job.items.filter((item) => item.state === 'pending').length,
    0,
  );
  const pauseReason = paused.find((job) => job.error)?.error;
  const queueOnly = failure?.retries.every((group) => paused.some((job) => job.id === group.id));
  const pageOf = (id: string): PageProgress => pages.get(id) ?? { state: 'standby' };
  // Keep explicit reruns and blanks in one dependency graph, but never redraw a blank
  // that another window has filled. A selection of only blanks shares the queue receipt.
  const rerun = (ids: string[]) => {
    if (starting || removing || retrying || render.isPending || checking || a.queued || !ids.length)
      return;
    const selected = new Set(ids);
    const blank = panels
      .filter((panel) => {
        if (!selected.has(panel.id) || panel.asset_id || panel.has_candidate || panel.locked)
          return false;
        const page = pageOf(panel.id);
        return (
          page.state === 'standby' ||
          (page.state === 'paused' && page.error?.kind === 'dependency_blocked')
        );
      })
      .map((panel) => panel.id);
    if (blank.length === ids.length) {
      onStart(ids);
      return;
    }
    render.mutate(
      {
        panel_ids: ids,
        adopt_first: true,
        ...(blank.length ? { expected_blank_ids: blank } : {}),
      },
      { onError: (error) => retryError(error) },
    );
  };
  const retryFailed = async () => {
    if (
      !failure?.retries.length ||
      checking ||
      retrying ||
      starting ||
      render.isPending ||
      !episode
    )
      return;
    setRetrying(true);
    let submitted = 0;
    try {
      for (const group of failure.retries) {
        await retry.mutateAsync(group);
        submitted++;
      }
    } catch (error) {
      await retryError(error, submitted);
    } finally {
      setRetrying(false);
    }
  };
  const category = failure ? errorCategory(failure.kind) : 'other';
  const sent = panels.flatMap((panel, index) =>
    pages.get(panel.id)?.state === 'canceledSent' ? [index + 1] : [],
  );
  const saves = pendingSaves(panels, pages);
  const badge = unresolved
    ? 'uncertain'
    : saves.length
      ? 'savePending'
      : sent.length && state === 'standby'
        ? 'canceledSent'
        : state;
  const rejected = panels.find((panel) => {
    const page = pages.get(panel.id);
    return (
      page?.error?.kind === 'content_filter' &&
      page.state === 'failed' &&
      page.jobId === failure?.jobId &&
      page.idx === failure?.idx &&
      !panel.locked
    );
  });
  const settingsTab =
    category === 'workflow'
      ? 'workflows'
      : category === 'channel' || category === 'rate'
        ? 'channels'
        : 'instances';
  const classes = [
    'production-card',
    state === 'failed' ? 'has-failure' : '',
    state === 'running' ? 'is-running' : '',
    state === 'paused' ? 'is-held' : '',
    a.queued ? 'is-queued' : '',
    selected ? 'is-selected' : '',
    context ? 'is-context' : '',
    dragging ? 'is-dragging' : '',
    drop ? 'is-drop-target' : '',
    drop === 'after' ? 'is-drop-after' : '',
  ];
  return (
    <article
      className={classes.filter(Boolean).join(' ')}
      data-production-task={album.id}
      data-selection-id={album.id}
      tabIndex={0}
      aria-selected={selected || undefined}
    >
      <header>
        <div
          className="production-card-title"
          onPointerDown={(event) => {
            if (
              onToggle ||
              event.pointerType !== 'mouse' ||
              !(event.target instanceof Element) ||
              event.target.closest('input,textarea,select,button,a,[contenteditable]')
            )
              return;
            onGripDown(event);
          }}
        >
          {onToggle ? (
            <label className="production-select-task">
              <input
                type="checkbox"
                checked={!!selected}
                onChange={onToggle}
                aria-label={t('ws.queue.pickTask', { title: album.title })}
              />
            </label>
          ) : (
            <button
              type="button"
              className="production-grip"
              tabIndex={-1}
              aria-hidden="true"
              title={t('ws.queue.grip')}
              onPointerDown={onGripDown}
            >
              <Icon name="grip" />
            </button>
          )}
          {task.pendingPanels?.size && (badge === 'done' || badge === 'standby') ? (
            <span className="production-state receipt-badge">{t('ws.queue.receipt.pending')}</span>
          ) : (
            <span className={`production-state state-${badge}`}>
              {blocked
                ? t('jobs.states.blocked')
                : badge === 'failed' && retainedOnly
                  ? t('ws.queue.fail.retainedBadge')
                  : t(`ws.queue.state.${badge}`)}
            </span>
          )}
          {a.queued ? (
            <span className="production-flag flag-queued">
              {t('ws.queue.queuedAt', { n: task.position })}
            </span>
          ) : null}
          {renaming ? (
            <InlineTitle
              autoFocus
              onCancel={() => {
                setRenaming(false);
                renameButton.current?.focus({ preventScroll: true });
              }}
              onFinish={() => setRenaming(false)}
              value={album.title}
              label={t('ws.queue.rename')}
              onSave={async (title) => {
                await patch.mutateAsync({ title }, { onError: toastError });
                setRenaming(false);
              }}
            />
          ) : (
            <h2>{album.title}</h2>
          )}
          <button
            ref={renameButton}
            type="button"
            className="ibtn production-rename"
            title={t('ws.queue.rename')}
            aria-label={t('ws.queue.renameOf', { title: album.title })}
            onClick={() => setRenaming(true)}
          >
            <Icon name="edit" sm />
          </button>
        </div>
        <div className="production-count">
          {retained.length > 0 && !task.failuresSeen ? (
            <span className="production-count-adopted">{t('ws.queue.adopted')}</span>
          ) : null}
          <b>{adopted.size}</b>
          <span>{t('ws.queue.ofFrames', { count: panels.length })}</span>
        </div>
      </header>
      <p className="production-meta">
        {task.chapters && task.chapters.length > 1 ? (
          <select
            className="input"
            aria-label={t('longform.episode')}
            value={episode?.id}
            disabled={retrying || starting || render.isPending}
            onChange={(event) => task.selectChapter?.(event.target.value)}
          >
            {task.chapters.map((chapter, i) => (
              <option key={chapter.episode.id} value={chapter.episode.id}>
                {t('series.episodeNo', { n: i + 1 })} · {chapter.episode.title} ·{' '}
                {t(`ws.queue.state.${chapter.uncertain ? 'uncertain' : chapter.state}`)}{' '}
                {chapter.adopted.size}/{chapter.episode.panels.length}
              </option>
            ))}
          </select>
        ) : (
          <span>{t('ws.queue.metaStory', { title: episode?.title ?? '…' })}</span>
        )}
        {album.presets.length ? (
          <span>
            {t('ws.queue.metaPresets', { titles: album.presets.map((p) => p.title).join('、') })}
          </span>
        ) : null}
        <span>{t('ws.queue.metaProfile', { name: profileName ?? 'ComfyUI' })}</span>
      </p>
      <OverridesSummary parts={overrides} />
      {waiting.length > 0 && (
        <div className="production-notice" role="status">
          {t('jobs.retryPending', { count: waiting.length })}
          {nextRetry && (
            <>
              {' '}
              · <time dateTime={nextRetry.dateTime}>{nextRetry.earliest}</time>
            </>
          )}
          {waiting[0].retryMessage && <> · {waiting[0].retryMessage}</>}{' '}
          <button
            className="btn ghost sm"
            type="button"
            onClick={() => navigate(reviewPath(waiting[0].jobId!, waiting[0].idx!))}
          >
            {t('ws.queue.fail.details')}
          </button>
        </div>
      )}
      <div className={`production-strip ${panels.length > 48 ? 'dense' : ''}`} aria-hidden="true">
        {panels.map((p) => (
          <i
            key={p.id}
            className={`seg-${task.pendingPanels?.has(p.id) ? 'receipt' : task.failuresSeen && pageOf(p.id).state === 'failed' ? 'done' : pageOf(p.id).state}`}
          />
        ))}
      </div>
      {notice ? (
        <p className="production-notice" role="status">
          {t('ws.queue.notStarted', { message: notice })}
        </p>
      ) : null}
      {sent.length ? (
        <div className="production-sent-warning" role="status">
          <Icon name="help" />
          <div>
            <strong>{t('ws.queue.sentWarning', { frames: sentFrames(sent) })}</strong>
            <p>{t('ws.queue.sentHint')}</p>
          </div>
        </div>
      ) : task.stopped && !failure && !unresolved && !saves.length ? (
        <p className="production-notice" role="status">
          {t('ws.queue.stopped')}
        </p>
      ) : null}
      {saves.length > 0 && (
        <div className="production-sent-warning production-save-notice" role="status">
          <Icon name="disk" />
          <div>
            <strong>
              {t('ws.queue.saveWarning', { frames: sentFrames(saves.map((s) => s.frame)) })}
            </strong>
            <p>{t('ws.queue.saveHint')}</p>
          </div>
          <button
            type="button"
            className="btn sm"
            onClick={() => navigate(reviewPath(saves[0].jobId, saves[0].idx))}
          >
            {t('ws.queue.openSave')}
          </button>
        </div>
      )}
      {blocked ? (
        <div className="production-error-panel" role="alert">
          <p className="production-error">{blocked.error || t('longform.blocked')}</p>
          <button
            type="button"
            className="btn small"
            onClick={() => navigate(`/jobs?job=${blocked.id}`)}
          >
            <Icon name="help" sm />
            {t('ws.queue.fail.details')}
          </button>
        </div>
      ) : null}
      {reviewLink ? (
        <div className="production-error-panel" role="alert">
          <p className="production-error">{t('jobs.resolveHint')}</p>
          <div className="production-error-actions">
            <button type="button" className="btn small" onClick={() => navigate(reviewLink)}>
              <Icon name="help" sm />
              {t('ws.queue.fail.review')}
            </button>
          </div>
        </div>
      ) : null}
      {pausedItems > 0 && (
        <div className="production-pause-note" role="status">
          <Icon name="pause" sm />
          <div>
            {pauseReason && pauseReason !== failure?.message && <span>{pauseReason}</span>}
            <strong>
              {t(a.canResume ? 'ws.queue.pausedItems' : 'ws.queue.pausedPart', {
                count: pausedItems,
              })}
            </strong>
            {!a.canResume && (
              <button
                className="btn ghost sm"
                type="button"
                onClick={() => navigate(`/jobs?job=${paused[0].id}`)}
              >
                {t('ws.queue.fail.details')}
              </button>
            )}
          </div>
        </div>
      )}
      <AssemblyTaskActions
        task={task}
        partialStart={!!sent.length || !!saves.length}
        starting={starting || checking || !!unresolved || retrying || render.isPending}
        globalConcurrency={globalConcurrency}
        removing={removing}
        onStart={onStart}
        onPause={onPause}
        onResume={onResume}
        onStop={onStop}
        onDequeue={onDequeue}
        onRemove={onRemove}
      />
      {failure ? (
        <div className="production-error-panel" role="alert" data-error-kind={category}>
          <p className="production-error-head">
            <strong>
              {retainedOnly
                ? t('ws.queue.fail.retainedTitle', { frames: sentFrames(retained) })
                : t(`ws.queue.fail.${category}`)}
            </strong>
            {retainedOnly ? (
              <span className="production-kept">{t('ws.queue.keptOriginal')}</span>
            ) : (
              <span>{t('ws.queue.fail.count', { count: failure.count })}</span>
            )}
          </p>
          <p className="production-error">{failure.message || t('ws.queue.fail.noReason')}</p>
          {retained.length > 0 && !retainedOnly ? (
            <p className="production-retained-note">
              {t('ws.queue.fail.retainedHint', { frames: sentFrames(retained) })}
            </p>
          ) : null}
          <div className="production-error-actions">
            {rejected && episode ? (
              <button
                type="button"
                className="btn small"
                onClick={() =>
                  navigate(`/workshop/assembly/${episode.id}/script?panel=${rejected.id}`)
                }
              >
                <Icon name="edit" sm />
                {t('ws.queue.pageEdit')}
              </button>
            ) : null}
            {failure.retries.length > 0 && (
              <button
                type="button"
                className="btn small"
                title={t('ws.queue.fail.retryHint')}
                disabled={checking || starting || render.isPending || retrying || !episode}
                onClick={retryFailed}
              >
                <Icon name="refresh" sm />
                {t(
                  queueOnly
                    ? 'ws.queue.fail.requeue'
                    : rejected
                      ? 'ws.queue.fail.retryOriginal'
                      : 'ws.queue.fail.retry',
                )}
              </button>
            )}
            {failureLink ? (
              <button type="button" className="btn small" onClick={() => navigate(failureLink)}>
                <Icon name="list" sm />
                {t('ws.queue.fail.open')}
              </button>
            ) : null}
            {!rejected && category !== 'other' ? (
              <button
                type="button"
                className="btn small ghost"
                onClick={() => navigate(`/engine?tab=${settingsTab}`)}
              >
                <Icon name="settings" sm />
                {t(`ws.queue.fail.${settingsTab}`)}
              </button>
            ) : null}
            {task.dismissFailure ? (
              <button
                type="button"
                className="btn small ghost production-dismiss-failure"
                disabled={checking || starting || render.isPending || retrying}
                onClick={task.dismissFailure}
              >
                <Icon name="check" sm />
                {t('ws.queue.fail.dismiss')}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      <AssemblyTaskPages
        key={episode?.id}
        task={task}
        panels={panels}
        pages={pages}
        openOnFailure={
          !!task.pendingPanels?.size ||
          (!!failure && !retainedOnly) ||
          !!unresolved ||
          !!blocked ||
          !!sent.length ||
          !!saves.length ||
          [...pages.values()].some((p) => p.resumable)
        }
        rerunning={starting || removing || render.isPending || retrying || checking || a.queued}
        onRerun={rerun}
      />
    </article>
  );
}
