import { memo, useId, type MouseEventHandler } from 'react';
import { Play } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { isGenerating, needsReview, type PanelRequest } from '../../api/jobs';
import type { TakeAction } from '../../api/series';
import type { Panel, Take } from '../../api/types';
import { PendingCard, TakeCard } from './TakeCard';
import { PanelRequestNotices } from '../jobs/PanelRequestNotices';
import { isWaiting } from '../jobs/renderWait';

interface Props {
  panel: Panel;
  index: number;
  sceneNumbers: ReadonlyMap<string, number>;
  takes: Take[];
  hiddenRejected: number;
  onShowRejected: MouseEventHandler<HTMLButtonElement>;
  pending: PanelRequest[];
  focused: boolean;
  selected: ReadonlySet<string>;
  picking: boolean;
  contextId?: string;
  rendering: boolean;
  onRender: (ids: string[]) => void;
  onAction: (take: Take, action: TakeAction) => void;
  onZoom: (id: string) => void;
}

/** Keep the complete board mounted for marquee/range selection and cross-panel browsing. */
export const BoardRow = memo(function BoardRow(props: Props) {
  const { t } = useTranslation();
  const hiddenCountId = useId();
  const { panel, index, takes, pending, selected, contextId, onAction, onZoom } = props;
  const live = pending.filter((item) => isGenerating(item) && !isWaiting(item));
  const canceled = pending.some((item) => item.state === 'canceledSent');
  return (
    <section
      className="board-row"
      data-board-panel={panel.id}
      tabIndex={-1}
      aria-current={props.focused || undefined}
    >
      <header className="board-row-head">
        <div className="board-row-title">
          <span className="panel-no mono">{String(index + 1).padStart(2, '0')}</span>
          <div>
            {panel.shot ? <span className="chip">{t(`script.shots.${panel.shot}`)}</span> : null}{' '}
            {panel.description || panel.dialogues[0]?.text}
          </div>
        </div>
        <div className="board-row-actions">
          <Link className="btn ghost sm" to={`../script?panel=${panel.id}`}>
            {t('common.edit')}
          </Link>
          {!pending.some(needsReview) && (
            <button
              className="btn sm"
              disabled={props.rendering}
              onClick={() => props.onRender([panel.id])}
            >
              <Play size={13} /> {t(canceled ? 'ws.queue.resendOne' : 'board.render')}
            </button>
          )}
        </div>
      </header>
      <PanelRequestNotices items={pending} sceneNumbers={props.sceneNumbers} panelId={panel.id} />
      {!!(live.length || takes.length || !pending.length) && (
        <div className="take-strip">
          {live.map((item) => (
            <PendingCard key={`${item.jobId}:${item.idx}`} item={item} />
          ))}
          {takes.map((take) => (
            <TakeCard
              key={take.id}
              take={take}
              checked={selected.has(take.id)}
              picking={props.picking}
              context={contextId === take.id}
              onAction={onAction}
              onZoom={onZoom}
            />
          ))}
          {!takes.length && !pending.length ? (
            <div className="take empty small muted">
              {props.hiddenRejected ? (
                <>
                  <span id={hiddenCountId}>
                    {t('board.hiddenRejected', { count: props.hiddenRejected })}
                  </span>
                  <button
                    type="button"
                    className="btn sm"
                    aria-describedby={hiddenCountId}
                    onClick={props.onShowRejected}
                  >
                    {t('board.showRejected')}
                  </button>
                </>
              ) : (
                t('board.noTakes')
              )}
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}, sameRow);

function sameRow(previous: Props, next: Props) {
  if (
    previous.panel !== next.panel ||
    previous.index !== next.index ||
    previous.focused !== next.focused ||
    previous.picking !== next.picking ||
    previous.takes !== next.takes ||
    previous.hiddenRejected !== next.hiddenRejected ||
    previous.onShowRejected !== next.onShowRejected ||
    previous.contextId !== next.contextId ||
    previous.rendering !== next.rendering ||
    previous.onRender !== next.onRender ||
    previous.onAction !== next.onAction ||
    previous.onZoom !== next.onZoom
  )
    return false;
  if (
    previous.selected !== next.selected &&
    next.takes.some((take) => previous.selected.has(take.id) !== next.selected.has(take.id))
  )
    return false;
  // The live-job hook reconstructs these small records on every render. Compare their
  // displayed values; each PendingCard subscribes to its own preview/progress independently.
  return (
    previous.pending.length === next.pending.length &&
    previous.pending.every((item, index) => {
      const other = next.pending[index];
      return (
        item.jobId === other.jobId &&
        item.idx === other.idx &&
        item.state === other.state &&
        item.retryAfter === other.retryAfter &&
        item.waitingFor?.length === other.waitingFor?.length &&
        (!item.waitingFor?.length ||
          (previous.sceneNumbers === next.sceneNumbers &&
            item.waitingFor.every((id, i) => id === other.waitingFor?.[i]))) &&
        item.error?.message === other.error?.message &&
        item.error?.kind === other.error?.kind
      );
    })
  );
}
