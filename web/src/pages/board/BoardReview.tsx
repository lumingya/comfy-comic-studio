import {
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Crop,
  Pin,
  RefreshCw,
  Scan,
  X,
} from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';
import { assetUrl } from '../../api/client';
import type { TakeAction } from '../../api/series';
import type { Strip, Take } from '../../api/types';
import { shortcutBlocked } from '../../app/shortcuts';
import { CloudRequestDetails, TakeParameterSummary } from '../../components/CloudRequestDetails';
import { panelPreview } from '../canvas/crop';
import { BoardZoomDialog } from './BoardZoomDialog';
import './board-review.css';
import { SplitCompare } from './SplitCompare';
import { takeStageLabel } from './takeStageLabel';

type ImageStatus = 'loading' | 'ready' | 'failed';

function useReviewImage(
  take: Take | undefined,
  mode: string,
  alt: string,
  frame: ReturnType<typeof panelPreview>,
) {
  const src = take ? assetUrl(take.asset_id) : '';
  const source = `${mode}:${src}`;
  const initial = { source, attempt: 0, refresh: false, status: 'loading' as const };
  const [state, setState] = useState<{
    source: string;
    attempt: number;
    refresh: boolean;
    status: ImageStatus;
  }>(initial);
  if (state.source !== source) setState(initial);

  // A slow request may still complete. Offer a fresh GET without changing the
  // identity used by finish(), or starting another request automatically.
  const [slow, setSlow] = useState<typeof state>();
  useEffect(() => {
    if (!src || state.status !== 'loading') return;
    const timer = window.setTimeout(() => setSlow(state), 10_000);
    return () => window.clearTimeout(timer);
  }, [src, state]);
  const delayed = slow === state;
  const retryLabel = delayed
    ? 'board.slowPreview'
    : state.status === 'failed'
      ? 'board.retryPreview'
      : undefined;

  // Replace the element when browsing. Updating src in place lets the browser keep
  // painting the previous take underneath the next take's title and actions.
  const finish = (status: ImageStatus) =>
    setState((current) => (current === state ? { ...state, status } : current));
  return {
    status: state.status,
    retryLabel,
    retry: () =>
      setState({ ...initial, attempt: state.attempt + 1, refresh: state.refresh || delayed }),
    image: (
      <span
        className="board-review-image"
        style={
          frame && {
            aspectRatio: String(frame.ratio),
            width: `min(100cqw, ${100 * frame.ratio}cqh)`,
          }
        }
      >
        <img
          key={`${source}:${state.attempt}`}
          src={state.refresh ? `${src}?retry=${state.attempt}` : src || undefined}
          style={frame?.imageStyle}
          width={take?.width ?? undefined}
          height={take?.height ?? undefined}
          alt={alt}
          data-status={state.status}
          onLoad={() => finish('ready')}
          onError={() => finish('failed')}
        />
      </span>
    ),
  };
}

// Keep the desired offset from the image center even when a larger viewport
// temporarily clamps the scroll position. Only a new pan changes that offset.
function trackCenter(node: HTMLDivElement, axis: 'scrollLeft' | 'scrollTop') {
  let range = -1;
  let position = 0;
  let offset = 0;
  return (nextRange: number) => {
    if (range !== nextRange) {
      range = nextRange;
      node[axis] = Math.max(0, Math.min(range, range / 2 + offset));
    } else if (node[axis] !== position) {
      offset = node[axis] - range / 2;
    }
    position = node[axis];
  };
}

/** Each full-size image keeps its own focus while resizing or browsing candidates. */
function CompareViewport(props: {
  label: string;
  detail: boolean;
  ready: boolean;
  image: ReactElement;
  onSelect: () => void;
}) {
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !props.detail || !props.ready) return;
    const horizontal = trackCenter(node, 'scrollLeft');
    const vertical = trackCenter(node, 'scrollTop');
    const sync = () => {
      horizontal(node.scrollWidth - node.clientWidth);
      vertical(node.scrollHeight - node.clientHeight);
    };
    sync();
    node.addEventListener('scroll', sync);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    if (observer) observer.observe(node);
    else window.addEventListener('resize', sync);
    return () => {
      node.removeEventListener('scroll', sync);
      observer?.disconnect();
      window.removeEventListener('resize', sync);
    };
  }, [props.detail, props.ready]);

  return (
    <div
      ref={viewport}
      className="board-compare-viewport"
      role="region"
      aria-label={props.label}
      tabIndex={0}
      onPointerDown={props.onSelect}
      onFocus={props.onSelect}
    >
      {props.image}
    </div>
  );
}

/** A comparison pins one take; navigation never compares unrelated panels. */
export function BoardReview(props: {
  take: Take;
  strip: Strip;
  takes: ReadonlyMap<string, Take>;
  panelTakes: Take[];
  visible: readonly Take[];
  panelNumber: number;
  onClose: () => void;
  onStep: (delta: number, candidates?: Take[]) => void;
  onOpen: (id: string) => void;
  onAction: (take: Take, action: TakeAction) => void;
}) {
  const { t } = useTranslation();
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [side, setSide] = useState(1);
  const [detail, setDetail] = useState(false);
  const [showFrame, setShowFrame] = useState(false);
  const [splitMode, setSplitMode] = useState(true);
  const pinned = pinnedId ? props.takes.get(pinnedId) : undefined;
  const selected = side === 0 && pinned ? pinned : props.take;
  const selectedIndex = props.visible.indexOf(selected);
  const total = props.visible.length;
  const mode = !pinned ? 'single' : splitMode ? 'split' : 'side';
  const panel = props.take.panel_id;
  const preview = panelPreview(props.strip.panel_boxes[panel], props.strip.crops[panel]);
  const frame = showFrame ? preview : undefined;
  const reference = useReviewImage(pinned, mode, t('board.compareReference'), frame);
  const candidate = useReviewImage(
    props.take,
    mode,
    pinned ? t('board.compareCandidate') : '',
    frame,
  );
  const selectedReady = (selected === pinned ? reference : candidate).status === 'ready';
  const alternatives = props.panelTakes.filter((take) => take.id !== pinnedId);
  const canStep = pinned
    ? alternatives.some((take) => take.id !== props.take.id)
    : total > (selectedIndex < 0 ? 0 : 1);
  const step = (delta: number) => {
    if (!canStep) return;
    if (!pinned) return props.onStep(delta);
    props.onStep(delta, alternatives);
    setSide(1);
  };
  const pinCandidate = () => {
    if (props.panelTakes.length < 2) return;
    const current = props.panelTakes.findIndex((take) => take.id === props.take.id);
    const next = props.panelTakes[(current + 1) % props.panelTakes.length];
    setPinnedId(props.take.id);
    props.onOpen(next.id);
    setDetail(false);
    setSide(1);
  };
  const compare = () => {
    setDetail(false);
    setSide(1);
    if (pinned) return setPinnedId(null);
    if (props.panelTakes.length < 2) return;
    const adopted = props.panelTakes.find(
      (take) => take.status === 'adopted' && take.id !== props.take.id,
    );
    if (adopted) return setPinnedId(adopted.id);
    pinCandidate();
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        shortcutBlocked(event, document.getElementById('board-zoom')) ||
        event.repeat ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey
      )
        return;
      // At original size the focused viewport retains native arrow-key scrolling.
      if (
        detail &&
        event.target instanceof Element &&
        event.target.closest('.board-compare-viewport') &&
        event.key.startsWith('Arrow')
      )
        return;
      if (splitMode && event.target instanceof HTMLInputElement && event.target.type === 'range')
        return;
      if (
        splitMode &&
        event.target instanceof Element &&
        event.target.closest('.board-split-handle') &&
        ['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)
      )
        return;
      if (event.key === 'ArrowRight') step(1);
      else if (event.key === 'ArrowLeft') step(-1);
      else if (event.key.toLowerCase() === 'c') compare();
      else if (pinned && ['1', '2'].includes(event.key)) setSide(Number(event.key) - 1);
      else if (selectedReady && event.key.toLowerCase() === 'a' && selected.status !== 'adopted')
        props.onAction(selected, 'adopt');
      else if (selectedReady && event.key.toLowerCase() === 'x' && selected.status !== 'rejected')
        props.onAction(selected, 'reject');
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const choice = (take: Take, index: number) => {
    const label = t(index === 0 ? 'board.compareReference' : 'board.compareCandidate');
    const adopted = take.status === 'adopted';
    const preview = index === 0 ? reference : candidate;
    const ready = preview.status === 'ready';
    const action = ready
      ? t(adopted ? 'board.adopted' : 'board.adopt')
      : t(preview.retryLabel ?? 'common.loading');
    return (
      <div className="board-compare-choice" data-selected={side === index}>
        <button type="button" aria-pressed={side === index} onClick={() => setSide(index)}>
          <span className="kbd">{index + 1}</span> {label}
        </button>
        <button
          key={ready ? 'adopt' : 'preview'}
          type="button"
          className={ready && side === index && !adopted ? 'btn sm primary' : 'btn sm ghost'}
          aria-label={`${action} · ${label}`}
          disabled={ready ? adopted : !preview.retryLabel}
          onClick={() => {
            if (!ready) return preview.retry();
            setSide(index);
            props.onAction(take, 'adopt');
          }}
        >
          {ready ? <Check size={14} /> : null} {action}
        </button>
      </div>
    );
  };

  return (
    <BoardZoomDialog
      open
      comparing={!!pinned}
      framed={!!frame}
      titleAction={
        preview && (
          <button
            type="button"
            className="btn ghost sm board-frame-toggle"
            title={t('board.canvasFrameHint')}
            aria-pressed={showFrame}
            onClick={() => {
              setDetail(false);
              setShowFrame(!showFrame);
            }}
          >
            <Crop size={14} /> {t('board.canvasFrame')}
          </button>
        )
      }
      onOpenChange={(open) => !open && props.onClose()}
      title={`${t('script.panelNo', { n: props.panelNumber })}${selectedIndex >= 0 ? ` · ${selectedIndex + 1} / ${total}` : ''}`}
      description={
        <>
          {takeStageLabel(t, selected.stage)} · <TakeParameterSummary take={selected} />
        </>
      }
      footer={
        <>
          {pinned ? (
            <p className="board-compare-hint small muted">{t('board.compareHint')}</p>
          ) : null}
          <div className="board-review-nav">
            <button
              className="btn icon ghost"
              aria-label={t('common.prev')}
              title={`${t('common.prev')} (←)`}
              disabled={!canStep}
              onClick={() => step(-1)}
            >
              <ChevronLeft size={16} />
            </button>
            <button
              className="btn icon ghost"
              aria-label={t('common.next')}
              title={`${t('common.next')} (→)`}
              disabled={!canStep}
              onClick={() => step(1)}
            >
              <ChevronRight size={16} />
            </button>
          </div>
          <button
            className="btn"
            aria-pressed={!!pinned}
            disabled={!pinned && props.panelTakes.length < 2}
            onClick={compare}
          >
            <Columns2 size={15} /> {t(pinned ? 'board.stopComparing' : 'board.compare')}
            <span className="kbd">C</span>
          </button>
          {pinned ? (
            <button
              type="button"
              className="btn ghost icon"
              title={t('board.comparePinCandidate')}
              aria-label={t('board.comparePinCandidate')}
              disabled={props.panelTakes.length < 2}
              onClick={pinCandidate}
            >
              <Pin size={15} />
            </button>
          ) : null}
          {pinned ? (
            <button
              className="btn"
              aria-pressed={splitMode}
              onClick={() => {
                setSplitMode(!splitMode);
                setDetail(false);
              }}
            >
              <Columns2 size={15} />
              {t(splitMode ? 'board.compareSideBySide' : 'board.compareSplit')}
            </button>
          ) : null}
          {pinned && !splitMode ? (
            <button
              className="btn"
              aria-pressed={detail}
              onClick={() => {
                setShowFrame(false);
                setDetail(!detail);
              }}
            >
              <Scan size={15} /> {t('board.compareDetail')}
            </button>
          ) : null}
          <div className="board-review-actions">
            {selected.status === 'rejected' ? (
              <button className="btn" onClick={() => props.onAction(selected, 'restore')}>
                {t('board.restore')}
              </button>
            ) : (
              <button
                className="btn ghost danger"
                disabled={!selectedReady}
                onClick={() => props.onAction(selected, 'reject')}
              >
                <X size={15} /> {t('board.reject')} <span className="kbd">X</span>
              </button>
            )}
            {!pinned ? (
              <button
                className="btn primary"
                disabled={!selectedReady || selected.status === 'adopted'}
                onClick={() => props.onAction(selected, 'adopt')}
              >
                <Check size={15} />
                {selected.status === 'adopted' ? t('board.adopted') : t('board.adopt')}
                {selected.status === 'adopted' ? null : <span className="kbd">A</span>}
              </button>
            ) : null}
          </div>
        </>
      }
    >
      {pinned ? (
        splitMode ? (
          <>
            <div className="board-split-choices">
              {choice(pinned, 0)}
              {choice(props.take, 1)}
            </div>
            <SplitCompare
              frameRatio={frame?.ratio}
              reference={reference.image}
              candidate={candidate.image}
              onSelect={setSide}
            />
          </>
        ) : (
          <div className="board-compare" data-detail={detail || undefined}>
            {[pinned, props.take].map((take, index) => {
              const label = t(index === 0 ? 'board.compareReference' : 'board.compareCandidate');
              const picture = index === 0 ? reference : candidate;
              return (
                <section
                  key={take.id}
                  className="board-compare-side"
                  data-selected={side === index}
                >
                  {choice(take, index)}
                  <CompareViewport
                    label={label}
                    detail={detail}
                    ready={picture.status === 'ready'}
                    image={picture.image}
                    onSelect={() => setSide(index)}
                  />
                </section>
              );
            })}
          </div>
        )
      ) : (
        <div className="zoom">
          {candidate.image}
          {candidate.status !== 'ready' ? (
            <div className="board-preview-status" role="status">
              {candidate.retryLabel ? (
                <button type="button" className="btn" onClick={candidate.retry}>
                  <RefreshCw size={15} /> {t(candidate.retryLabel)}
                </button>
              ) : (
                t('common.loading')
              )}
            </div>
          ) : null}
        </div>
      )}
      <CloudRequestDetails snapshot={selected.cloud_request} />
    </BoardZoomDialog>
  );
}
