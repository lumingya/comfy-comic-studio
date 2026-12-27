import { ChevronLeft, ChevronRight, List, ListFilter } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export type Step = 'previous' | 'next';

export function FrameNavigation({
  index,
  count,
  previous,
  next,
  filtered,
  busy,
  advance,
  returnToList,
}: {
  index: number;
  count: number;
  previous?: number;
  next?: number;
  filtered: boolean;
  busy: boolean;
  advance: (step: Step) => void;
  returnToList: () => void;
}) {
  const { t } = useTranslation();
  const ListIcon = filtered ? ListFilter : List;
  return (
    <div className="workshop-frame-navigation">
      <button
        className="btn ghost icon"
        type="button"
        data-step="previous"
        disabled={previous == null || busy}
        aria-label={
          previous != null
            ? t('ws.story.prevFrameAt', { n: previous + 1 })
            : t('ws.story.prevFrame')
        }
        onClick={() => advance('previous')}
      >
        <ChevronLeft size={18} aria-hidden />
      </button>
      <button
        className="btn ghost"
        type="button"
        data-step="list"
        aria-label={t(filtered ? 'ws.story.returnToMatches' : 'ws.story.returnToFrames', {
          n: index + 1,
          total: count,
        })}
        onClick={returnToList}
      >
        <ListIcon size={16} aria-hidden />
        {String(index + 1).padStart(2, '0')} / {count}
      </button>
      <button
        className="btn ghost icon"
        type="button"
        data-step="next"
        disabled={next == null || busy}
        aria-label={
          next != null ? t('ws.story.nextFrameAt', { n: next + 1 }) : t('ws.story.nextFrame')
        }
        onClick={() => advance('next')}
      >
        <ChevronRight size={18} aria-hidden />
      </button>
    </div>
  );
}
