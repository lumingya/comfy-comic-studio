import { useDesktopSelection, type DesktopContext } from '../../app/useDesktopSelection';
import { Check, Image, Maximize2, Play, RotateCcw, SquareCheck, X } from 'lucide-react';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { isGenerating, usePanelRequests } from '../../api/jobs';
import { useRender } from '../../api/production';
import { renderSelection } from '../../api/renderSelection';
import { useTakeAction, type TakeAction } from '../../api/series';
import type { Take } from '../../api/types';
import { QueryError } from '../../app/errors';
import { useSelection } from '../../app/selection';
import { useUI } from '../../app/ui-store';
import { ContextMenu, useContextMenu, type ContextGroup } from '../../components/ContextMenu';
import { dismissErrorToast, toast, toastError } from '../../components/toast';
import { Empty, Progress, Switch } from '../../components/ui';
import { useEpisodeContext } from '../episode/EpisodePage';
import { useRetryError } from '../jobs/jobControls';
import { rememberEditor } from '../script/editorPosition';
import { BoardRow } from './BoardRow';
import { BoardReview } from './BoardReview';
import { useBoardViewport } from './useBoardViewport';
import { planTakeBatch } from './takeBatch';
import { useFillPanels } from './useFillPanels';
import './board.css';

export default function BoardTab() {
  const { t } = useTranslation();
  const { episode } = useEpisodeContext();
  const showRejected = useUI((state) => state.showRejected);
  const setShowRejected = useUI((state) => state.setShowRejected);
  const { mutate: render, isPending } = useRender(episode.id, episode.panels);
  const fill = useFillPanels(episode.series_id, episode.id, episode.panels);
  const rendering = isPending || fill.isPending;
  const reportError = useRetryError();
  const { mutate: takeAction, mutateAsync: takeActionAsync } = useTakeAction(episode.id);
  const { byPanel, checking, unavailable } = usePanelRequests(episode.id);
  const [params] = useSearchParams();
  const focus = params.get('panel');
  const [zoomId, setZoomId] = useState<string | null>(null);
  const [unadoptedOnly, setUnadoptedOnly] = useState(false);
  const [attentionOnly, setAttentionOnly] = useState(false);

  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const sceneNumbers = useMemo(
    () => new Map(panels.map((panel, i) => [panel.id, i + 1])),
    [panels],
  );
  // Index once per data update, rather than scanning and sorting all candidates per row
  // whenever a selection, context menu or zoom changes. Other variants stay untouched.
  const takeIndex = useMemo(() => {
    // Deleted panels keep their takes for undo and history, but no longer count toward progress.
    const current = new Set(panels.map((panel) => panel.id));
    const byId = new Map<string, Take>();
    const byPanel = new Map<string, Take[]>();
    const adopted = new Set<string>();
    const populated = new Set<string>();
    for (const take of episode.takes) {
      if (take.variant_id || !current.has(take.panel_id)) continue;
      byId.set(take.id, take);
      if (take.status === 'adopted') adopted.add(take.panel_id);
      if (take.status !== 'rejected') populated.add(take.panel_id);
      const group = byPanel.get(take.panel_id);
      if (group) group.push(take);
      else byPanel.set(take.panel_id, [take]);
    }
    for (const group of byPanel.values())
      group.sort((a, b) => b.created_at.localeCompare(a.created_at));
    return { byId, byPanel, adopted, adoptedPanels: adopted.size, populated };
  }, [episode.takes, panels]);
  const attention = useMemo(
    () =>
      new Set(
        panels.filter((p) => byPanel[p.id]?.some((item) => !isGenerating(item))).map((p) => p.id),
      ),
    [byPanel, panels],
  );
  const reviewing = attentionOnly && attention.size > 0;
  useLayoutEffect(() => {
    if (!attention.size) setAttentionOnly(false);
  }, [attention.size]);
  const allRows = useMemo(
    () =>
      panels
        .map((panel, index) => {
          const all = takeIndex.byPanel.get(panel.id) ?? [];
          const takes = showRejected ? all : all.filter((take) => take.status !== 'rejected');
          return { panel, index, takes, hiddenRejected: all.length - takes.length };
        })
        .filter(({ panel }) => !unadoptedOnly || !takeIndex.adopted.has(panel.id)),
    [panels, takeIndex, showRejected, unadoptedOnly],
  );
  const rows = useMemo(
    () => (reviewing ? allRows.filter(({ panel }) => attention.has(panel.id)) : allRows),
    [reviewing, allRows, attention],
  );
  const { adoptedPanels } = takeIndex;
  // Zoom works on ids so the dialog follows live data (adopting shows at once).
  const visible = useMemo(() => rows.flatMap((row) => row.takes), [rows]);
  const visibleIds = useMemo(() => visible.map((tk) => tk.id), [visible]);
  const selection = useSelection(visibleIds);
  const [picking, setPicking] = useState(false);
  const exitSelection = () => {
    setPicking(false);
    selection.clear();
  };
  const [batching, setBatching] = useState(false);
  const lastFailure = useRef<{ action: TakeAction; id: string; error: unknown } | null>(null);
  const menu = useContextMenu<DesktopContext>();
  const desktop = useDesktopSelection({
    itemAttribute: 'data-selection-id',
    selection,
    enabled: !zoomId,
    pinned: picking,
    keepItemFocus: true,
    preserveSelectionOnOpen: true,
    contextOpen: !!menu.state,
    onExit: exitSelection,
    onOpen: setZoomId,
    onDelete: (list) => {
      void actMany(list, 'reject');
    },
    onContext: menu.openAt,
    onCloseContext: menu.close,
  });

  const pickedIds = desktop.snapshot ?? selection.ids;
  const selecting = picking || pickedIds.length > 0;
  const selected = useMemo(() => planTakeBatch(pickedIds, takeIndex.byId), [pickedIds, takeIndex]);
  const takeById = (id: string) => takeIndex.byId.get(id);
  const zoom = zoomId ? takeIndex.byId.get(zoomId) : undefined;
  const zoomPanel = zoom ? panels.findIndex((p) => p.id === zoom.panel_id) : -1;
  const adjacent = (delta: number, candidates = visible) => {
    if (!zoom || !candidates.length) return;
    let index = candidates.indexOf(zoom);
    if (index < 0) {
      // The open image can leave the filter after adoption or rejection. Temporarily
      // include just that image in board order so either direction starts beside it.
      const included = new Set([...candidates, zoom]);
      candidates = panels
        .flatMap(({ id }) => takeIndex.byPanel.get(id) ?? [])
        .filter((take) => included.has(take));
      index = candidates.indexOf(zoom);
    }
    return candidates[(index + delta + candidates.length) % candidates.length];
  };
  const boardRef = desktop.ref;
  const { toolbar, onFocus } = useBoardViewport(boardRef, !!panels.length);
  const revealRow = useRef<HTMLElement | null>(null);
  const showRejectedHere = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      revealRow.current = event.currentTarget.closest('[data-board-panel]');
      setShowRejected(true);
    },
    [setShowRejected],
  );
  useLayoutEffect(() => {
    // The switch reveals every row. Keep focus where the inline button disappeared.
    if (!showRejected || !revealRow.current) return;
    revealRow.current.querySelector<HTMLElement>('[data-selection-open]')?.focus();
    revealRow.current = null;
  }, [showRejected]);
  const closeFocus = useRef<number | null>(null);
  const closeZoom = () => {
    const next = zoom && visible.includes(zoom) ? zoom : adjacent(1);
    closeFocus.current = next ? visible.indexOf(next) : -1;
    setZoomId(null);
  };
  useLayoutEffect(() => {
    const index = closeFocus.current;
    if (zoomId || index === null) return;
    closeFocus.current = null;
    // The native dialog normally restores its trigger. If that card disappeared,
    // resume at the current visible image, its successor, or the empty board.
    if (document.activeElement !== document.body) return;
    const board = boardRef.current;
    const trigger = board?.querySelectorAll<HTMLElement>('[data-selection-open]')[index];
    (trigger ?? board)?.focus();
  }, [zoomId, boardRef]);
  const jumpTo = useCallback(
    (id: string) => {
      const row = Array.from(
        boardRef.current?.querySelectorAll<HTMLElement>('[data-board-panel]') ?? [],
      ).find((el) => el.dataset.boardPanel === id);
      row?.scrollIntoView?.({ block: 'start' });
      row?.focus({ preventScroll: true });
    },
    [boardRef],
  );
  useLayoutEffect(() => {
    if (focus) jumpTo(focus);
  }, [focus, jumpTo]);
  const occupied = (id: string) =>
    byPanel[id]?.some((item) => item.state !== 'failed' && item.state !== 'skipped');
  const unlocked = panels.filter((p) => !p.locked);
  const missing = panels.filter(
    (p) => !p.locked && !takeIndex.populated.has(p.id) && !byPanel[p.id]?.length,
  );

  const run = useCallback(
    (panelIds: string[]) => {
      const selection = renderSelection(episode, panelIds, byPanel);
      if (!selection) return;
      render(selection, {
        onSuccess: () => {
          if (panelIds.length === 1) rememberEditor(episode.series_id, episode.id, panelIds[0]);
          toast(t('board.queued'));
        },
        onError: (error) => reportError(error),
      });
    },
    [render, t, episode, byPanel, reportError],
  );
  const act = useCallback(
    (take: Take, a: TakeAction) =>
      takeAction(
        { takeId: take.id, action: a },
        {
          onSuccess: () => rememberEditor(episode.series_id, episode.id, take.panel_id),
          onError: toastError,
        },
      ),
    [takeAction, episode.series_id, episode.id],
  );
  const clearSelection = selection.clear;
  const openZoom = useCallback(
    (id: string) => {
      clearSelection();
      setZoomId(id);
    },
    [clearSelection],
  );
  const actMany = async (ids: string[], a: TakeAction) => {
    if (batching) return;
    const changes = planTakeBatch(ids, takeIndex.byId)[a];
    if (!changes.length) return;
    setBatching(true);
    let done = 0;
    try {
      for (const take of changes) {
        const previous = lastFailure.current;
        if (previous?.action === a && previous.id === take.id) {
          dismissErrorToast(previous.error);
          lastFailure.current = null;
        }
        await takeActionAsync({ takeId: take.id, action: a });
        done++;
        rememberEditor(episode.series_id, episode.id, take.panel_id);
      }
      toast(t(`board.batch.${a}`, { count: done }));
    } catch (error) {
      if (changes[done]) lastFailure.current = { action: a, id: changes[done].id, error };
      if (ids.length > 1) selection.replace(changes.slice(done).map((take) => take.id));
      toastError(error);
    } finally {
      setBatching(false);
    }
  };
  const menuGroups = (ids: string[]): ContextGroup[] => {
    const one = ids.length === 1 ? takeById(ids[0]) : undefined;
    const n = ids.length;
    const plan = planTakeBatch(ids, takeIndex.byId);
    return [
      {
        heading: n > 1 ? t('board.batch.selected', { count: n }) : undefined,
        items: [
          ...(one
            ? [
                {
                  label: t('board.zoom'),
                  icon: <Maximize2 size={14} />,
                  onSelect: () => setZoomId(one.id),
                },
              ]
            : []),
          {
            label: !plan.adopt.length
              ? t('board.adopted')
              : n > 1
                ? t('board.batch.adoptN', { count: plan.adopt.length })
                : t('board.adopt'),
            hint: plan.repeatedPanel ? t('board.batch.lastPerPanel') : undefined,
            disabled: batching || !plan.adopt.length,
            icon: <Check size={14} />,
            onSelect: () => void actMany(ids, 'adopt'),
          },
          {
            label:
              n > 1 ? t('board.batch.rejectN', { count: plan.reject.length }) : t('board.reject'),
            disabled: batching || !plan.reject.length,
            icon: <X size={14} />,
            danger: true,
            onSelect: () => void actMany(ids, 'reject'),
          },
          {
            label: t('board.restore'),
            icon: <RotateCcw size={14} />,
            onSelect: () => void actMany(ids, 'restore'),
            disabled: batching || !plan.restore.length,
          },
        ],
      },
    ];
  };

  if (!panels.length)
    return (
      <Empty
        icon={<Image size={24} />}
        action={
          <Link className="btn primary" to="../script">
            {t('episode.script')}
          </Link>
        }
      >
        {t('board.noPanels')}
      </Empty>
    );

  return (
    <div className="board">
      {unavailable ? <QueryError error={unavailable.error} onRetry={unavailable.refetch} /> : null}
      <div className="board-production">
        <span className="board-summary small muted">
          {t('series.adoptedOf', { done: adoptedPanels, total: panels.length })}
          <Progress
            value={adoptedPanels / panels.length}
            className={adoptedPanels >= panels.length ? 'done' : ''}
          />
        </span>
        <div className="board-render-actions">
          {reviewing ? (
            <button className="btn" onClick={() => setAttentionOnly(false)}>
              {t('board.showAll')}
            </button>
          ) : (
            <>
              <button
                className="btn"
                disabled={!missing.length || rendering || checking}
                onClick={() => fill.mutate(missing.map((p) => p.id))}
                title={t('board.missingHint')}
              >
                {checking
                  ? t('board.checkRequests')
                  : t('board.renderMissing', { count: missing.length })}
              </button>
              {!unadoptedOnly && (
                <button
                  className="btn primary"
                  disabled={
                    !unlocked.length || rendering || checking || panels.some((p) => occupied(p.id))
                  }
                  onClick={() => run(unlocked.map((p) => p.id))}
                >
                  <Play size={15} /> {t('board.renderAll')}
                </button>
              )}
            </>
          )}
        </div>
      </div>
      <div ref={toolbar} className="board-toolbar" data-selecting={selecting || undefined}>
        {selecting ? (
          <div className="selection-bar" role="status">
            <span className="count">{t('board.batch.selected', { count: pickedIds.length })}</span>
            {selected.repeatedPanel && (
              <span className="board-choice-rule">{t('board.batch.lastPerPanel')}</span>
            )}
            <button
              className="btn ghost sm"
              disabled={batching || !selected.adopt.length}
              onClick={() => void actMany(selection.ids, 'adopt')}
            >
              <Check size={13} />{' '}
              {!pickedIds.length
                ? t('board.adopt')
                : selected.adopt.length
                  ? t('board.batch.adoptN', { count: selected.adopt.length })
                  : t('board.adopted')}
            </button>
            <button
              className="btn ghost sm danger"
              disabled={batching || !selected.reject.length}
              onClick={() => void actMany(selection.ids, 'reject')}
            >
              <X size={13} />{' '}
              {selected.reject.length
                ? t('board.batch.rejectN', { count: selected.reject.length })
                : t('board.reject')}
            </button>
            {selected.restore.length > 0 && (
              <button
                className="btn ghost sm"
                disabled={batching}
                onClick={() => void actMany(selection.ids, 'restore')}
              >
                <RotateCcw size={13} /> {t('board.restore')}
              </button>
            )}
          </div>
        ) : (
          <div className="board-filters">
            <Switch
              checked={showRejected}
              onChange={setShowRejected}
              label={t('board.showRejected')}
            />
            <Switch
              checked={unadoptedOnly}
              onChange={(value) => {
                setUnadoptedOnly(value);
                setAttentionOnly(false);
              }}
              label={t('board.unadoptedOnly')}
            />
            {attention.size > 0 && (
              <button
                type="button"
                className="btn sm board-attention"
                aria-pressed={reviewing}
                onClick={() => {
                  setAttentionOnly(!reviewing);
                  setUnadoptedOnly(false);
                }}
              >
                {t('board.attention', { count: attention.size })}
              </button>
            )}
          </div>
        )}
        {rows.length > 12 ? (
          <select
            className="input board-jump"
            aria-label={t('board.jump')}
            value=""
            onChange={(event) => {
              const id = event.currentTarget.value;
              if (!id) return;
              jumpTo(id);
            }}
          >
            <option value="">{t('board.jump')}</option>
            {rows.map(({ panel, index }) => (
              <option key={panel.id} value={panel.id}>
                {String(index + 1).padStart(2, '0')} ·{' '}
                {(panel.description || panel.dialogues[0]?.text || '').slice(0, 60)}
              </option>
            ))}
          </select>
        ) : null}
        {selecting || visible.length > 1 ? (
          <button
            type="button"
            className="btn sm board-pick"
            onClick={selecting ? exitSelection : () => setPicking(true)}
            aria-pressed={selecting}
          >
            {selecting ? <X size={15} /> : <SquareCheck size={15} />}
            {t(selecting ? 'common.cancel' : 'ws.queue.pick')}
          </button>
        ) : null}
      </div>

      <div
        className="desktop-list"
        ref={desktop.ref}
        tabIndex={-1}
        onFocus={onFocus}
        role="region"
        aria-label={t('interaction.list')}
        onClickCapture={desktop.onClickCapture}
        onContextMenu={desktop.onContextMenu}
        onPointerDown={desktop.onPointerDown}
        onDragStartCapture={desktop.onDragStartCapture}
      >
        <div className="board-rows">
          {unadoptedOnly && !rows.length ? <Empty>{t('board.selectionComplete')}</Empty> : null}
          {rows.map(({ panel, takes, index, hiddenRejected }) => (
            <BoardRow
              key={panel.id}
              panel={panel}
              index={index}
              sceneNumbers={sceneNumbers}
              takes={takes}
              hiddenRejected={hiddenRejected}
              onShowRejected={showRejectedHere}
              pending={byPanel[panel.id] ?? []}
              focused={focus === panel.id}
              selected={selection.set}
              picking={picking}
              contextId={
                menu.state?.payload.focusId &&
                takeById(menu.state.payload.focusId)?.panel_id === panel.id
                  ? menu.state.payload.focusId
                  : undefined
              }
              rendering={rendering || checking || !!byPanel[panel.id]?.some(isGenerating)}
              onRender={run}
              onAction={act}
              onZoom={openZoom}
            />
          ))}
        </div>
      </div>
      {menu.state ? (
        <ContextMenu
          x={menu.state.x}
          y={menu.state.y}
          groups={menuGroups(menu.state.payload.ids)}
          returnFocus={menu.state.payload.target}
          onClose={menu.close}
        />
      ) : null}
      {zoom ? (
        <BoardReview
          take={zoom}
          strip={episode.strip}
          takes={takeIndex.byId}
          panelTakes={(takeIndex.byPanel.get(zoom.panel_id) ?? []).filter(
            (take) => showRejected || take.status !== 'rejected',
          )}
          visible={visible}
          panelNumber={zoomPanel + 1}
          onClose={closeZoom}
          onStep={(delta, candidates) => {
            const next = adjacent(delta, candidates);
            if (next) setZoomId(next.id);
          }}
          onOpen={setZoomId}
          onAction={act}
        />
      ) : null}
    </div>
  );
}
