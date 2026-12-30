import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { useSelection } from '../../app/selection';
import type { DesktopContext } from '../../app/useDesktopSelection';
import { ContextMenu, useContextMenu } from '../../components/ContextMenu';
import { useProfiles } from '../../api/system';
import { useQueue } from '../../api/workshop';
import type { SeriesCard, RenderProfile } from '../../api/types';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { Loading } from '../../components/ui';
import AssembleDialog from './AssembleDialog';
import { WorkshopFrame } from './WorkshopPage';
import { overridesSummary, pageNumbers, paging } from './queueView';
import { assemblyQueueState, useAssemblyTasks } from './assemblyTasks';
import { useAssemblyActions } from './assemblyActions';
import { onTaskFocus, useAssemblyInteraction } from './assemblyInteraction';
import { useAssemblyMenus } from './assemblyMenus';
import { AssemblyToolbar } from './AssemblyToolbar';
import { AssemblyTaskCard } from './AssemblyTaskCard';
import { TaskSelection } from './TaskSelection';
import { TaskStartReport } from './TaskStartReport';
import { RenderReceipts } from '../jobs/RenderReceipts';
import './assembly-queue.css';

export type { Task } from './assemblyTasks';
type MenuPayload = DesktopContext;

/** 装配与队列: assembled albums waiting for 「开始生成」, with progress and partial reruns. */
export default function AssemblyTab() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const [openedHere, setOpen] = useState(false);
  const open = openedHere || params.has('story') || params.has('new');
  const queueQ = useQueue();
  const queue = queueQ.data;
  const { tasks, isLoading, error, retry } = useAssemblyTasks(queue);
  const loadError = error || queueQ.error;
  const loadingList = isLoading || (!tasks.length && queueQ.isLoading);
  const empty = !tasks.length && !loadingList && !loadError && !queue?.fault;
  const profiles = useProfiles();
  const taskIds = useMemo(() => tasks.map((task) => task.album.id!), [tasks]);
  const selection = useSelection(taskIds);
  const [picking, setPicking] = useState(false);
  const selecting = picking || !!selection.ids.length;
  const exitSelection = () => {
    setPicking(false);
    selection.clear();
  };
  const menu = useContextMenu<MenuPayload>();
  const actions = useAssemblyActions(tasks, queue, selection);
  const {
    starting,
    bulkBusy,
    controllingAll,
    startTask,
    jobs,
    run,
    dequeue,
    cancelTasks,
    removeTasks,
  } = actions;
  const { page, goToPage, drag, desktop, onContextMenu, onGripDown, toggleTask, clearSelection } =
    useAssemblyInteraction(
      tasks,
      taskIds,
      selection,
      menu,
      actions,
      params.get('task') ?? '',
      picking,
      exitSelection,
    );
  const menuGroups = useAssemblyMenus(tasks, queue, selection, actions, setOpen);
  const { globalConcurrency } = assemblyQueueState(tasks, queue);
  const profileOf = (album: SeriesCard) => {
    if (album.generation?.profile) return album.generation.profile as unknown as RenderProfile;
    const list = profiles.data ?? [];
    return (
      list.find((profile) => profile.id === album.default_profile_id) ??
      list.find((profile) => profile.id === 'profile_default') ??
      list[0]
    );
  };

  const view = paging(tasks.length, page);
  const shown = tasks.slice(view.start, view.end);
  const pageLabel = t('ws.queue.pager.label', { current: view.index + 1, total: view.pages });

  return (
    <WorkshopFrame
      tab="assembly"
      onFocusCapture={onTaskFocus}
      actions={
        !empty && (
          <>
            {tasks.length ? (
              <button
                type="button"
                className="btn"
                aria-pressed={selecting}
                onClick={selecting ? exitSelection : () => setPicking(true)}
              >
                <Icon name={selecting ? 'close' : 'check'} />
                {t(selecting ? 'ws.queue.pickExit' : 'ws.queue.pick')}
              </button>
            ) : null}
            <button
              type="button"
              className="btn"
              aria-haspopup="dialog"
              onClick={() => setOpen(true)}
            >
              <Icon name="plus" />
              {t('ws.queue.new')}
            </button>
          </>
        )
      }
    >
      <AssemblyToolbar
        tasks={tasks}
        queue={queue}
        actions={actions}
        selecting={selecting && !!tasks.length}
        listKnown={!!tasks.length || empty}
      />
      <RenderReceipts
        titles={
          new Map(
            tasks.flatMap(({ album, chapters }) =>
              (chapters ?? []).map(
                ({ episode }) =>
                  [episode.id, [album.title, episode.title].filter(Boolean).join(' · ')] as const,
              ),
            ),
          )
        }
      />
      {(selecting || desktop.snapshot?.length) && tasks.length ? (
        <TaskSelection
          selection={selection}
          onClear={clearSelection}
          total={tasks.length}
          actions={actions}
          snapshot={desktop.snapshot}
        />
      ) : null}
      {actions.report.length ? (
        <TaskStartReport report={actions.report} onClose={actions.closeReport} />
      ) : null}
      {queue?.fault ? (
        <div className="eco-safety danger" role="alert">
          <Icon name="disk" />
          <p>{t('ws.queue.storage', { message: queue.fault })}</p>
        </div>
      ) : null}
      {loadError ? (
        <QueryError
          error={loadError}
          onRetry={() => {
            retry();
            void queueQ.refetch();
          }}
        />
      ) : null}
      {loadingList ? (
        <Loading />
      ) : tasks.length ? (
        <div
          className="production-cards desktop-list"
          ref={desktop.ref}
          tabIndex={-1}
          role="region"
          aria-label={t('interaction.list')}
          onClickCapture={desktop.onClickCapture}
          onContextMenu={onContextMenu}
          onPointerDown={desktop.onPointerDown}
          onDragStartCapture={desktop.onDragStartCapture}
        >
          {shown.map((task) => {
            const profile = profileOf(task.album);
            return (
              <AssemblyTaskCard
                key={task.album.id}
                task={task}
                selected={selection.has(task.album.id!)}
                onToggle={selecting ? () => toggleTask(task.album.id!) : undefined}
                context={menu.state?.payload.focusId === task.album.id}
                profileName={profile?.name}
                overrides={(profile?.draft ?? [])
                  .filter((s) => s.enabled !== false)
                  .flatMap((s) => overridesSummary((s.overrides ?? {}) as Record<string, unknown>))}
                globalConcurrency={globalConcurrency}
                notice={queue?.notices?.[task.album.id!]}
                starting={starting.has(task.album.id!)}
                dragging={drag?.id === task.album.id}
                drop={drag?.target === task.album.id ? (drag.after ? 'after' : 'before') : null}
                onGripDown={(e) => onGripDown(e, task)}
                onStart={(only) => void startTask(task, only)}
                onPause={() => run(jobs([task], 'pause'))}
                onResume={() => run(jobs([task], 'resume'))}
                onStop={() => void cancelTasks([task])}
                onDequeue={() => dequeue(task)}
                onRemove={() => void removeTasks([task.album.id!])}
                removing={bulkBusy || controllingAll || actions.act.isPending}
              />
            );
          })}
        </div>
      ) : empty ? (
        <section className="eco-empty production-empty" aria-labelledby="production-empty-title">
          <Icon name="list" />
          <h2 id="production-empty-title">{t('ws.queue.empty')}</h2>
          <p>{t('ws.queue.emptyHint')}</p>
          <button
            type="button"
            className="btn primary"
            aria-haspopup="dialog"
            onClick={() => setOpen(true)}
          >
            <Icon name="plus" />
            {t('ws.queue.new')}
          </button>
        </section>
      ) : null}
      {view.pages > 1 ? (
        <nav className="production-pager" aria-label={pageLabel}>
          <button
            type="button"
            className="btn ghost small"
            disabled={view.index === 0}
            onClick={() => goToPage(view.index - 1)}
          >
            {t('ws.queue.pager.prev')}
          </button>
          <div className="production-pager-numbers">
            {pageNumbers(view.index, view.pages).map((i, k) =>
              i === null ? (
                <span key={`gap${k}`} className="production-pager-gap">
                  …
                </span>
              ) : (
                <button
                  key={i}
                  type="button"
                  className={`production-pager-number ${i === view.index ? 'active' : ''}`}
                  aria-current={i === view.index ? 'page' : undefined}
                  onClick={() => i !== view.index && goToPage(i)}
                >
                  {i + 1}
                </button>
              ),
            )}
          </div>
          <button
            type="button"
            className="btn ghost small"
            disabled={view.index === view.pages - 1}
            onClick={() => goToPage(view.index + 1)}
          >
            {t('ws.queue.pager.next')}
          </button>
          <span className="production-pager-summary">
            {pageLabel} · {view.end - view.start > 1 ? `${view.start + 1}–${view.end}` : view.end} /{' '}
            {tasks.length}
          </span>
        </nav>
      ) : null}
      {drag ? (
        <div
          className="production-drag-ghost"
          aria-hidden="true"
          style={{ transform: `translate(${drag.x + 14}px, ${drag.y + 12}px)` }}
        >
          <Icon name="grip" sm /> {drag.title}
        </div>
      ) : null}
      {menu.state ? (
        <ContextMenu
          x={menu.state.x}
          y={menu.state.y}
          returnFocus={menu.state.payload.target}
          onClose={menu.close}
          groups={menuGroups(menu.state.payload)}
        />
      ) : null}
      {open ? (
        <AssembleDialog
          initialStory={params.get('story') ?? undefined}
          onClose={() => {
            setOpen(false);
            if (params.has('story') || params.has('new') || params.has('kit')) {
              params.delete('story');
              params.delete('new');
              params.delete('kit');
              setParams(params, { replace: true });
            }
          }}
        />
      ) : null}
    </WorkshopFrame>
  );
}
