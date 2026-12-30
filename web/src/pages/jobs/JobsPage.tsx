import { useDesktopSelection, type DesktopContext } from '../../app/useDesktopSelection';
import { Ban, ListTodo, Pause, Play, RotateCcw } from 'lucide-react';
import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigationType, useSearchParams } from 'react-router-dom';
import { fetchJob, useJobControl, useJobs, useRetryJob, type JobControl } from '../../api/jobs';
import type { Job } from '../../api/types';
import { QueryError } from '../../app/errors';
import { shortDateTime } from '../../app/format';
import { useSelection } from '../../app/selection';
import { usePageTitle } from '../../app/title';
import { ContextMenu, useContextMenu, type ContextGroup } from '../../components/ContextMenu';
import { toast, toastError } from '../../components/toast';
import { ActionMenu, Empty, Loading, Switch } from '../../components/ui';
import { JobDetail } from './JobDetail';
import { RenderReceipts } from './RenderReceipts';
import {
  canRetryItem,
  confirmCancel,
  jobControls,
  jobStatus,
  retryCount,
  useRetryError,
} from './jobControls';
import { retrySelection } from './jobAttempts';
import { QueueSettings } from '../workshop/QueueSettings';
import './jobs.css';

export default function JobsPage() {
  const { t, i18n } = useTranslation();
  const [params, setParams] = useSearchParams();
  const { key } = useLocation();
  const navigation = useNavigationType();
  const previousKey = useRef(key);
  const popFocus = useRef<Element | null>(null);
  // The page survives history navigation even when the job list or detail remounts.
  // Leave initial deep links scroll-only and remember focus before waiting for data.
  useLayoutEffect(() => {
    if (previousKey.current === key) return;
    previousKey.current = key;
    popFocus.current = navigation === 'POP' && params.has('item') ? document.activeElement : null;
  }, [key, navigation, params]);
  const activeOnly = params.get('active') === '1';
  const jobs = useJobs(undefined, activeOnly);
  // Deep links can point to an unresolved job older than the current list window.
  const selected = params.get('job') || jobs.data?.[0]?.id;
  const ids = useMemo(() => (jobs.data ?? []).map((j) => j.id), [jobs.data]);
  const selection = useSelection(ids);
  const menu = useContextMenu<DesktopContext>();
  const control = useJobControl();
  const retry = useRetryJob();
  const retryError = useRetryError();
  const [batchBusy, setBatchBusy] = useState(false);
  const jobOf = (id: string) => jobs.data?.find((j) => j.id === id);
  const desktop = useDesktopSelection({
    itemAttribute: 'data-selection-id',
    selection,
    enabled: true,
    pinned: false,
    contextOpen: !!menu.state,
    onExit: selection.clear,
    onOpen: (id) => set({ job: id, item: null }),
    onDelete: (list) => controlMany(list, 'cancel'),
    onContext: menu.openAt,
    onCloseContext: menu.close,
  });
  const can = (action: JobControl) => (id: string) => jobControls(jobOf(id))[action];

  // Batch controls run one by one; jobs that cannot take the action are skipped, not failed.
  const controlMany = async (list: string[], action: JobControl) => {
    if (batchBusy) return;
    const targets = list.filter(can(action)).map((id) => jobOf(id)!);
    if (!targets.length) return;
    setBatchBusy(true);
    try {
      if (action === 'cancel' && !(await confirmCancel(t, targets))) return;
      for (const j of targets) await control.mutateAsync({ id: j.id, action });
      toast(t(`jobs.batch.${action}`, { count: targets.length }));
    } catch (error) {
      toastError(error);
    } finally {
      setBatchBusy(false);
    }
  };
  const retryMany = async (list: string[]) => {
    if (batchBusy) return;
    const targets = list.map(jobOf).filter((j): j is Job => !!j && retryCount(j) > 0);
    setBatchBusy(true);
    let count = 0;
    try {
      let paused = 0;
      // Freeze every selection before the first retry can affect another job.
      const requests = [];
      for (const { id, updated } of targets) {
        const detail = await fetchJob(id);
        if (updated != null && detail.updated != null && updated !== detail.updated) {
          await jobs.refetch();
          toastError(t('jobs.requestChanged'));
          return;
        }
        const failed = detail.items?.filter(canRetryItem);
        if (failed?.length) requests.push({ id, ...retrySelection(failed) });
      }
      for (const request of requests) {
        const updated = await retry.mutateAsync(request);
        if (updated.state === 'paused' || (updated.paused && updated.state === 'running')) paused++;
        count++;
      }
      toast(
        t(paused ? 'jobs.batch.requeued' : count ? 'jobs.batch.retry' : 'jobs.batch.noFailed', {
          count,
          paused,
        }),
      );
    } catch (error) {
      await retryError(error, count);
    } finally {
      setBatchBusy(false);
    }
  };
  const menuGroups = (list: string[]): ContextGroup[] => [
    {
      heading: list.length > 1 ? t('jobs.batch.selected', { count: list.length }) : undefined,
      items: [
        {
          label: t('jobs.pause'),
          icon: <Pause size={14} />,
          onSelect: () => void controlMany(list, 'pause'),
          disabled: batchBusy || !list.some(can('pause')),
        },
        {
          label: t('jobs.resume'),
          icon: <Play size={14} />,
          onSelect: () => void controlMany(list, 'resume'),
          disabled: batchBusy || !list.some(can('resume')),
        },
        {
          label: t(list.some(can('resume')) ? 'jobs.requeueFailed' : 'jobs.retryFailed', {
            count: list.reduce((sum, id) => sum + retryCount(jobOf(id)), 0),
          }),
          icon: <RotateCcw size={14} />,
          onSelect: () => void retryMany(list),
          disabled: batchBusy || !list.some((id) => retryCount(jobOf(id)) > 0),
        },
      ],
    },
    {
      items: [
        {
          label: t('jobs.cancel'),
          icon: <Ban size={14} />,
          danger: true,
          onSelect: () => void controlMany(list, 'cancel'),
          disabled: batchBusy || !list.some(can('cancel')),
        },
      ],
    },
  ];
  const set = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  usePageTitle(t('jobs.heading'));

  return (
    <div className="page">
      <h1 className="sr-only">{t('jobs.heading')}</h1>
      <RenderReceipts />
      <div className="page-toolbar">
        <Switch
          checked={activeOnly}
          onChange={(v) => set({ active: v ? '1' : null, job: null, item: null })}
          label={t('jobs.activeOnly')}
        />
        <span className="grow" />
        <QueueSettings />
      </div>
      {jobs.error ? <QueryError error={jobs.error} onRetry={jobs.refetch} /> : null}
      {jobs.isLoading ? <Loading /> : null}
      {!jobs.error && jobs.data && !jobs.data.length && !selected ? (
        <Empty
          icon={<ListTodo size={24} />}
          title={t(activeOnly ? 'jobs.noneActive' : 'jobs.none')}
          action={
            activeOnly ? (
              <button className="btn" onClick={() => set({ active: null, job: null })}>
                {t('jobs.showAll')}
              </button>
            ) : (
              <Link className="btn primary" to="/workshop/assembly?new=1">
                {t('jobs.create')}
              </Link>
            )
          }
        />
      ) : null}
      {jobs.data && (jobs.data.length || selected) ? (
        <div className="split jobs-split">
          <div
            className="split-rail desktop-list"
            ref={desktop.ref}
            tabIndex={0}
            role="navigation"
            aria-label={t('interaction.list')}
            onClickCapture={desktop.onClickCapture}
            onContextMenu={desktop.onContextMenu}
            onPointerDown={desktop.onPointerDown}
            onDragStartCapture={desktop.onDragStartCapture}
          >
            {(desktop.snapshot ?? selection.ids).length > 1 ? (
              <div className="selection-bar" role="status">
                <span className="count">
                  {t('jobs.batch.selected', { count: (desktop.snapshot ?? selection.ids).length })}
                </span>
                <span className="grow" />
                <ActionMenu actions={menuGroups(selection.ids).flatMap((group) => group.items)} />
                <button className="btn ghost sm" onClick={selection.clear} title="Esc">
                  {t('common.cancel')}
                </button>
              </div>
            ) : null}
            {jobs.data.map((j) => (
              <button
                key={j.id}
                className={`rail-item job-item ${j.id === selected ? 'active' : ''} ${selection.has(j.id) ? 'checked' : ''} ${menu.state?.payload.focusId === j.id ? 'is-context' : ''}`}
                data-selection-id={j.id}
                data-selection-open
                title={j.title}
                aria-current={j.id === selected ? 'true' : undefined}
                aria-selected={selection.has(j.id) || undefined}
              >
                <span className={`dot state-${jobStatus(j)}`} aria-hidden="true" />
                <span className="job-item-info">
                  <span className="ellipsis">{j.title}</span>
                  <span className="job-item-meta small muted">
                    <span>{t(`jobs.states.${jobStatus(j)}`)}</span>
                    <span>{shortDateTime(j.updated, i18n.language)}</span>
                  </span>
                  <span className="job-item-counts small">
                    {j.uncertain ? (
                      <span className="warn-text">
                        {t('jobs.needsReview', { count: j.uncertain })}
                      </span>
                    ) : null}
                    {j.pending_saves ? (
                      <span className="warn-text">
                        {t('jobs.saveCount', { count: j.pending_saves })}
                      </span>
                    ) : null}
                    {retryCount(j) ? (
                      <span className="danger">
                        {t('jobs.failedCount', { count: retryCount(j) })}
                      </span>
                    ) : null}
                    {j.sent_canceled ? (
                      <span className="warn-text">
                        {t('jobs.sentCount', { count: j.sent_canceled })}
                      </span>
                    ) : null}
                    {j.skipped && j.skipped !== j.total ? (
                      <span className="warn-text">
                        {t('jobs.skippedCount', { count: j.skipped })}
                      </span>
                    ) : null}
                    {j.canceled_count &&
                    (j.canceled_count !== j.total || j.sent_canceled) &&
                    j.canceled_count > (j.sent_canceled ?? 0) ? (
                      <span className="muted">
                        {t('jobs.unsentCount', {
                          count: j.canceled_count - (j.sent_canceled ?? 0),
                        })}
                      </span>
                    ) : null}
                  </span>
                  {j.total ? (
                    <span
                      className="job-progress"
                      style={
                        {
                          '--p': `${Math.round((100 * (j.done ?? 0)) / j.total)}%`,
                        } as CSSProperties
                      }
                    />
                  ) : null}
                </span>
                {j.total ? (
                  <span className={`small mono ${retryCount(j) ? 'danger' : 'muted'}`}>
                    {j.done ?? 0}/{j.total}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
          <section className="split-main">
            {selected ? (
              <JobDetail key={selected} id={selected} busy={batchBusy} popFocus={popFocus} />
            ) : null}
          </section>
        </div>
      ) : null}
      {menu.state ? (
        <ContextMenu
          x={menu.state.x}
          y={menu.state.y}
          groups={menuGroups(menu.state.payload.ids)}
          returnFocus={menu.state.payload.target}
          onClose={menu.close}
        />
      ) : null}
    </div>
  );
}
