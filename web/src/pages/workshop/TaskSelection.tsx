import { useTranslation } from 'react-i18next';
import { Icon } from '../../app/icons';
import type { Selection } from '../../app/selection';
import { ActionMenu, type MenuAction } from '../../components/ui';
import type { AssemblyActions } from './assemblyActions';
import { access } from './assemblyTasks';
import { cloneRestriction } from './taskChapter';

export function TaskSelection({
  selection,
  onClear,
  total,
  actions,
  snapshot,
}: {
  selection: Selection;
  onClear: () => void;
  total: number;
  actions: AssemblyActions;
  snapshot: string[] | null;
}) {
  const { t } = useTranslation();
  const { byIds, bulkBusy, controllingAll, act, jobs, run } = actions;
  const ids = snapshot ?? selection.ids;
  const picked = byIds(ids);
  const permissions = picked.map((task) => ({ task, ...access(task) }));
  const ready = permissions.filter((p) => p.canStart);
  const frames = ready.reduce((count, p) => count + p.missingCount, 0);
  const queueable = permissions.filter((p) => p.canQueue);
  const busy = bulkBusy || controllingAll || !!snapshot || act.isPending;
  const all = ids.length === total;
  const reason = cloneRestriction(picked, ids.length);
  const more: MenuAction[] = [];
  for (const control of ['pause', 'resume', 'stop'] as const) {
    const targets = permissions
      .filter((p) =>
        control === 'pause' ? p.canPause : control === 'resume' ? p.canResume : p.canStop,
      )
      .map((p) => p.task);
    if (targets.length)
      more.push({
        label: t(`ws.queue.menu.${control}Many`, { count: targets.length }),
        icon: <Icon name={control === 'resume' ? 'play' : control} sm />,
        danger: control === 'stop',
        onSelect: () =>
          control === 'stop' ? void actions.cancelTasks(targets) : run(jobs(targets, control)),
      });
  }
  more.push(
    {
      label: (
        <span className="production-option-label">
          {t('ws.queue.menu.cloneMany', { count: ids.length })}
          {reason ? <small>{t(reason)}</small> : null}
        </span>
      ),
      icon: <Icon name="copy" sm />,
      disabled: !!reason,
      onSelect: () => void actions.cloneTasks(ids),
    },
    {
      label: t('ws.queue.menu.removeMany', { count: ids.length }),
      icon: <Icon name="trash" sm />,
      danger: true,
      disabled: picked.some((task) => !task.ready || task.album.status !== 'draft'),
      onSelect: () => void actions.removeTasks(ids),
    },
  );
  return (
    <section className="selection-bar production-selection" aria-label={t('ws.queue.pick')}>
      <div className="production-pick-summary">
        <button
          type="button"
          className="btn small"
          disabled={busy}
          onClick={all ? onClear : selection.all}
        >
          {all ? t('classic.shelf.bulkNone') : t('ws.queue.pickAll', { count: total })}
        </button>
        <span role="status">
          <strong className="count">
            {t('classic.shelf.bulkSelected', { count: ids.length })}
          </strong>
          {ids.length ? (
            <small>
              {frames
                ? t('ws.queue.pickReady', { count: ready.length, frames })
                : t('ws.queue.pickNone')}
            </small>
          ) : (
            <small>{t('ws.queue.pickHelp')}</small>
          )}
        </span>
      </div>
      {ids.length ? (
        <div className="production-pick-actions">
          {frames ? (
            <button
              type="button"
              className="btn primary"
              disabled={busy}
              onClick={() => void actions.startMany(ready.map((p) => p.task))}
            >
              <Icon name="play" sm />
              {ready.length > 1
                ? t('ws.queue.pickStartMany', { count: ready.length })
                : t('ws.queue.pickStart', { count: frames })}
            </button>
          ) : null}
          {queueable.length > 1 ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              title={t('ws.queue.menu.sequenceHint', { count: queueable.length })}
              onClick={() => void actions.queueSelection(picked)}
            >
              <Icon name="list" sm />
              {t('ws.queue.menu.sequenceMany', { count: queueable.length })}
            </button>
          ) : null}
          <ActionMenu actions={more} label={t('ws.queue.pickMore')} disabled={busy} />
        </div>
      ) : null}
    </section>
  );
}
