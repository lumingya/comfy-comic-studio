import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useCloneTask } from '../../api/workshop';
import { usePatchSeries } from '../../api/series';
import { Icon } from '../../app/icons';
import { toast, toastError } from '../../components/toast';
import { ActionMenu, type MenuAction } from '../../components/ui';
import { ConcurrencyInput } from './AssemblyToolbar';
import { access, type Task } from './assemblyTasks';
import { cloneRestriction, taskReaderPath } from './taskChapter';
import './AssemblyTaskActions.css';

export interface AssemblyTaskActionsProps {
  task: Task;
  partialStart?: boolean;
  starting: boolean;
  globalConcurrency: number;
  removing: boolean;
  onStart: (only?: string[]) => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onDequeue: () => void;
  onRemove: () => void;
}

export function AssemblyTaskActions({
  task,
  partialStart,
  starting,
  globalConcurrency,
  removing,
  onStart,
  onPause,
  onResume,
  onStop,
  onDequeue,
  onRemove,
}: AssemblyTaskActionsProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { album, episode, state } = task;
  const a = access(task);
  const reader = taskReaderPath(task);
  const readFirst =
    state === 'done' || (!!episode?.panels.length && task.adopted.size === episode.panels.length);
  const patch = usePatchSeries(album.id!);
  const clone = useCloneTask();
  const reason = cloneRestriction([task]);
  const options: MenuAction[] = [
    {
      label: (
        <span className="production-option-label">
          {t('ws.queue.clone')}
          {reason ? <small>{t(reason)}</small> : null}
        </span>
      ),
      icon: <Icon name="copy" sm />,
      disabled: removing || !!reason || clone.isPending,
      onSelect: () =>
        clone.mutate(album.id, {
          onSuccess: (out) => toast(t('ws.queue.cloned', { title: out.series.title })),
          onError: toastError,
        }),
    },
  ];
  if (a.canStop)
    options.push({
      label: t('ws.queue.stop'),
      icon: <Icon name="stop" sm />,
      danger: true,
      disabled: removing,
      onSelect: onStop,
    });
  if (album.status === 'draft')
    options.push({
      label: t('ws.queue.menu.removeOne'),
      icon: <Icon name="trash" sm />,
      danger: true,
      disabled: !task.ready || removing,
      onSelect: onRemove,
    });
  return (
    <div className="production-card-actions">
      {a.canPause ? (
        <button
          key="pause"
          type="button"
          className="btn"
          title={t('ws.queue.pauseHint')}
          disabled={removing}
          onClick={onPause}
        >
          <Icon name="pause" />
          {t('ws.queue.pause')}
        </button>
      ) : a.canResume ? (
        <button
          key="resume"
          type="button"
          className="btn"
          title={t('ws.queue.resumeHint')}
          disabled={starting || removing}
          onClick={onResume}
        >
          <Icon name="play" />
          {t('ws.queue.resume')}
        </button>
      ) : a.busy ? null : a.queued ? (
        // Own keys: the start button must not reuse this node (and its focus) once the card
        // leaves the queue, or a second click / Enter would start the album.
        <button
          key="dequeue"
          type="button"
          className="btn"
          title={t('ws.queue.dequeueHint')}
          disabled={removing}
          onClick={onDequeue}
        >
          <Icon name="close" />
          {t('ws.queue.dequeue')}
        </button>
      ) : readFirst ? (
        <button
          key="read-primary"
          type="button"
          className="btn"
          disabled={!reader}
          onClick={() => reader && navigate(reader)}
        >
          <Icon name="book" />
          {t('ws.queue.read')}
        </button>
      ) : (partialStart || task.ready) && !a.missingCount ? null : (
        <button
          key="start"
          type="button"
          className="btn"
          disabled={!a.canStart || starting || removing}
          onClick={() => onStart()}
        >
          <Icon name="play" />
          {partialStart ||
          (a.canStart && a.missingCount + task.adopted.size < episode!.panels.length)
            ? t('ws.queue.startRemaining', { count: a.missingCount })
            : t('ws.queue.start')}
        </button>
      )}
      <button
        type="button"
        className="btn ghost sm"
        disabled={!episode}
        title={t('ws.queue.candidatesHint')}
        onClick={() => navigate(`/workshop/assembly/${episode!.id}`)}
      >
        <Icon name="image" sm />
        {t('ws.queue.candidates')}
      </button>
      {!readFirst || a.busy || a.queued ? (
        <button
          type="button"
          className="btn ghost sm"
          disabled={!reader}
          onClick={() => reader && navigate(reader)}
        >
          <Icon name="book" sm />
          {t('ws.queue.read')}
        </button>
      ) : null}
      <div className="production-task-options">
        <ConcurrencyInput
          caption={t('ws.queue.concurrency')}
          label={t('ws.queue.concurrencyOf', { title: album.title })}
          hint={t('ws.queue.concurrencyHint', { n: globalConcurrency })}
          value={album.concurrency ?? null}
          placeholder={t('ws.queue.concurrencyGlobal', { n: globalConcurrency })}
          onCommit={(concurrency) => patch.mutate({ concurrency }, { onError: toastError })}
        />
        <ActionMenu
          label={t('ws.queue.taskMore')}
          triggerIcon={<Icon name="more" sm />}
          actions={options}
        />
      </div>
    </div>
  );
}
