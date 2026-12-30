import {
  LayoutGrid,
  LayoutTemplate,
  Plus,
  Redo2,
  Save,
  Sparkles,
  Type,
  Undo2,
  Wand2,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { useLayoutStrip, useSaveStrip } from '../../api/production';
import type { LetteringLayer } from '../../api/types';
import { shortcutBlocked } from '../../app/shortcuts';
import { useUnsavedGuard } from '../../app/autosave';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { dismissErrorToast, toast, toastError } from '../../components/toast';
import { ActionMenu, Empty, Field, restoreDialogFocus, Select } from '../../components/ui';
import { useEpisodeContext } from '../episode/EpisodePage';
import { pickAdopted, visibleStrip } from './adopted';
import { CanvasBackgroundField, CanvasNumberField } from './CanvasFields';
import { LetterInspector } from './LetterInspector';
import { PacingDialog } from './PacingDialog';
import { PanelInspector } from './PanelInspector';
import { usePublishCreationContext } from '../../extensions/creationContext';
import { ReadabilityBadge } from './CanvasReadability';
import {
  type CanvasSelection,
  alignLetters,
  newLayer,
  recoverLetter,
  selectedLetterIds,
  syncLetterStyle,
  toggleLetter,
} from './canvasTools';
import { LetterTools } from './LetterTools';
import { useAvoidLettering } from './canvasAssist';
import { StripStage, type Selection } from './StripStage';
import { StripReviewDialog } from './StripReviewDialog';
import { useCanvasZoom } from './useCanvasZoom';
import { useInspectorEdits } from './useInspectorEdits';
import { useStripHistory } from './useStripHistory';

type Box = [number, number, number, number];

export default function CanvasTab() {
  useWallpaperOcclusion();
  const { t } = useTranslation();
  const { episode, series } = useEpisodeContext();
  const layout = useLayoutStrip(episode.id);
  const save = useSaveStrip(episode.id);
  const history = useStripHistory(episode.strip, episode.revision, episode.takes);
  const { strip, dirty, takes } = history;
  const saved = !dirty && save.isSuccess;
  const canvas = useRef<HTMLDivElement>(null);
  const saveButton = useRef<HTMLButtonElement>(null);
  const saving = useRef(false);
  const saveError = useRef<unknown>(null);
  const layingOut = useRef(false);
  const [picked, setSelection] = useState<Selection>(null);
  // A tap or long press suppresses native mouse focus. Wait for a stage selection
  // so swiping can still scroll, and blur the old field before its inspector changes.
  const selectOnStage = useCallback((target: Selection) => {
    canvas.current?.focus({ preventScroll: true });
    setSelection(target);
  }, []);
  const visible = useMemo(() => visibleStrip(strip, takes), [strip, takes]);
  const visibleIds = useMemo(
    () => new Set(visible.lettering.map((l) => l.id)),
    [visible.lettering],
  );
  const selectedIds = selectedLetterIds(picked).filter((id) => visibleIds.has(id));
  const selection: Selection =
    picked?.type !== 'letter'
      ? picked
      : selectedIds.length
        ? { type: 'letter', id: selectedIds[0], ids: selectedIds }
        : null;
  const { inspectorEvents, change } = useInspectorEdits(history.change, selection?.id);
  const inspector = useRef<HTMLElement>(null);
  const inserting = useRef(false);
  const [pacing, setPacing] = useState(false);
  const [conflict, setConflict] = useState<number>();
  const [reviewOpener, setReviewOpener] = useState<Element | null>(null);
  const needsReview = dirty && conflict !== undefined && conflict === history.baseRevision;
  const avoid = useAvoidLettering(episode.id);
  const revision = useRef(episode.revision);
  revision.current = episode.revision;
  useUnsavedGuard(dirty || save.isPending, true);

  const hasBoxes = Object.keys(strip.panel_boxes).length > 0;

  // A new server copy (auto layout, pacing) replaces the canvas — but never unsaved edits.
  useEffect(() => {
    if (!saving.current && !layingOut.current)
      history.receive(episode.strip, episode.revision, episode.takes);
  }, [episode.strip, episode.revision, episode.takes, save.isPending, layout.isPending]);

  const focusInvalidField = () => {
    const field = inspector.current?.querySelector<HTMLInputElement>('input[aria-invalid="true"]');
    field?.focus();
    return Boolean(field);
  };

  const clearSaveNotice = () => {
    dismissErrorToast(saveError.current);
    saveError.current = null;
  };

  const saveStrip = () => {
    if (saving.current || layingOut.current || focusInvalidField()) return;
    if (needsReview) {
      setReviewOpener(document.activeElement ?? canvas.current);
      return;
    }
    const snapshot = history.snapshot();
    saving.current = true;
    // The pending mutation can disable Save after the click's animation frame.
    // Leave keyboard saves in their input and never take focus back on completion.
    if (document.activeElement === saveButton.current)
      canvas.current?.focus({ preventScroll: true });
    save.mutate(snapshot, {
      onSuccess: (stored) => {
        clearSaveNotice();
        history.acknowledge(snapshot, stored);
      },
      onError: (error) => {
        clearSaveNotice();
        if (error instanceof ApiError && error.status === 409) {
          setConflict(snapshot.baseRevision);
        } else {
          toastError(error);
          saveError.current = error;
        }
      },
      onSettled: () => {
        saving.current = false;
      },
    });
  };

  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const images = useMemo(() => pickAdopted(takes), [takes]);
  const panelId =
    selection?.type === 'panel' && strip.panel_boxes[selection.id] ? selection.id : null;
  usePublishCreationContext({
    route: 'canvas',
    series_id: series.id,
    episode_id: episode.id,
    panel_ids: panelId ? [panelId] : [],
    revision: episode.revision,
  });
  const letter =
    selection?.type === 'letter' ? visible.lettering.find((l) => l.id === selection.id) : undefined;
  const focusBox = panelId
    ? strip.panel_boxes[panelId]
    : selectedIds.length === 1
      ? letter?.box
      : undefined;
  const { setViewport, visibleBox, reveal, scale, zoom, resetZoom, minScale } = useCanvasZoom(
    strip.width,
    focusBox,
  );
  const recovered = letter && recoverLetter(strip, letter);
  const avoidSelected = () => {
    if (saving.current || layingOut.current || avoid.isPending) return;
    const snapshot = history.snapshot();
    const ids = snapshot.strip.lettering
      .filter((l) => selectedIds.includes(l.id) && (l.kind === 'speech' || l.kind === 'thought'))
      .map((l) => l.id);
    if (!ids.length) return;
    avoid.mutate(
      { base_revision: snapshot.baseRevision, strip: snapshot.strip, layer_ids: ids },
      {
        onSuccess: (preview) => {
          if (
            history.current() !== snapshot.strip ||
            history.snapshot().baseRevision !== snapshot.baseRevision ||
            revision.current !== preview.revision
          ) {
            toast(t('canvas.avoidStale'));
            return;
          }
          change(preview.strip);
          if (preview.unresolved.length)
            toast(t('canvas.avoidUnresolved', { count: preview.unresolved.length }));
        },
        onError: toastError,
      },
    );
  };
  const editLetter = (id: string, patch: Partial<LetteringLayer>) =>
    change({
      ...strip,
      lettering: strip.lettering.map((l) => (l.id === id ? { ...l, ...patch } : l)),
    });
  const addLayer = (kind: 'caption' | 'sfx') => {
    const layer = newLayer(visible, kind, visibleBox(), panelId);
    inserting.current = true;
    change({ ...strip, lettering: [...strip.lettering, layer] });
    setSelection({ type: 'letter', id: layer.id });
  };
  const locate = (target: CanvasSelection, box: readonly number[]) => {
    setSelection(target);
    reveal(box);
    if (inspector.current) {
      inspector.current.scrollTop = 0;
      inspector.current.focus({ preventScroll: true });
    }
  };

  const autoLayout = (relayout: boolean) => {
    if (dirty || saving.current || layingOut.current || focusInvalidField()) return;
    const snapshot = history.snapshot();
    layingOut.current = true;
    layout.mutate(
      { relayout_lettering: relayout, baseRevision: snapshot.baseRevision },
      {
        onSuccess: (stored) => {
          history.acknowledge(snapshot, stored);
          toast(t('canvas.laidOut'));
        },
        onError: toastError,
        onSettled: () => {
          layingOut.current = false;
        },
      },
    );
  };

  if (!Object.keys(images).length && !dirty && !save.isPending)
    return <Empty>{t('canvas.noAdopted')}</Empty>;
  if (!hasBoxes)
    return (
      <Empty
        action={
          <button className="btn primary" onClick={() => autoLayout(true)}>
            <LayoutTemplate size={15} /> {t('canvas.autoLayout')}
          </button>
        }
      >
        {t('canvas.needLayout')}
      </Empty>
    );

  return (
    <div
      ref={canvas}
      className="canvas-layout"
      tabIndex={0}
      onClickCapture={(event) => {
        // The last undo/redo step disables its own button. Inspector actions can also
        // remove themselves. Chrome then sends the next shortcut to the document body.
        const scope = event.currentTarget;
        const button = (event.target as Element).closest('button');
        if (!button || !scope.contains(button) || document.activeElement !== button) return;
        requestAnimationFrame(() => {
          if (
            scope.isConnected &&
            (!button.isConnected || button.disabled) &&
            (document.activeElement === document.body || document.activeElement === button)
          )
            scope.focus({ preventScroll: true });
        });
      }}
      onKeyDown={(e) => {
        if (
          e.key === 'Escape' &&
          (letter || panelId || e.repeat) &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          e.nativeEvent.keyCode !== 229 &&
          !shortcutBlocked(e, e.currentTarget, true)
        ) {
          // An active gesture or an invalid field consumes Escape first. Keep
          // the reader open until a fresh press with no canvas selection.
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) {
            setSelection(null);
            e.currentTarget.focus({ preventScroll: true });
          }
          return;
        }
        if (
          !shortcutBlocked(e, e.currentTarget, true) &&
          !e.altKey &&
          !e.shiftKey &&
          e.nativeEvent.keyCode !== 229 &&
          (e.metaKey || e.ctrlKey) &&
          e.key.toLowerCase() === 's'
        ) {
          e.preventDefault();
          if (!e.repeat && dirty && !save.isPending && !layout.isPending) saveStrip();
          return;
        }
        if (
          !shortcutBlocked(e, e.currentTarget) &&
          e.nativeEvent.keyCode !== 229 &&
          (e.metaKey || e.ctrlKey) &&
          !e.altKey
        ) {
          const key = e.key.toLowerCase();
          if (key === 'z' || key === 'y') {
            e.preventDefault();
            if (key === 'y' || e.shiftKey) history.redo();
            else history.undo();
          }
        }
      }}
    >
      <div className="canvas-toolbar">
        <div className="strip-tools">
          <div className="strip-history">
            <button
              className="btn ghost icon"
              aria-label={t('canvas.undo')}
              title={t('canvas.undoHint')}
              disabled={!history.canUndo}
              onClick={history.undo}
            >
              <Undo2 size={15} />
            </button>
            <button
              className="btn ghost icon"
              aria-label={t('canvas.redo')}
              title={t('canvas.redoHint')}
              disabled={!history.canRedo}
              onClick={history.redo}
            >
              <Redo2 size={15} />
            </button>
          </div>
          <ActionMenu
            triggerIcon={<LayoutTemplate size={15} />}
            label={t('canvas.autoLayout')}
            disabled={dirty || save.isPending || layout.isPending}
            title={dirty ? t('canvas.saveBeforeLayout') : undefined}
            actions={[
              {
                label: t('pacing.open'),
                icon: <Wand2 size={15} />,
                onSelect: () => {
                  if (!focusInvalidField()) setPacing(true);
                },
              },
              {
                label: t('canvas.relayoutPanels'),
                icon: <LayoutGrid size={15} />,
                onSelect: () => autoLayout(false),
              },
              {
                label: t('canvas.relayoutAll'),
                icon: <LayoutTemplate size={15} />,
                onSelect: () => autoLayout(true),
              },
            ]}
          />
          <ActionMenu
            triggerIcon={<Plus size={15} />}
            label={t('canvas.insert')}
            onCloseAutoFocus={(event) => {
              if (!inserting.current) return;
              inserting.current = false;
              const pane = inspector.current;
              const field = pane?.querySelector('textarea');
              if (!pane || !field) return;
              event.preventDefault();
              pane.scrollTop = 0;
              field.focus({ preventScroll: true });
              field.select();
            }}
            actions={[
              {
                label: t('canvas.addText'),
                icon: <Type size={15} />,
                onSelect: () => addLayer('caption'),
              },
              {
                label: t('canvas.addSfx'),
                icon: <Sparkles size={15} />,
                onSelect: () => addLayer('sfx'),
              },
            ]}
          />
        </div>
        <div className="strip-view">
          <div className="strip-zoom">
            <button
              className="btn ghost icon"
              aria-label={t('canvas.zoomOut')}
              title={t('canvas.zoomOut')}
              disabled={scale <= minScale}
              onClick={() => zoom(-0.1)}
            >
              <ZoomOut size={15} />
            </button>
            <button
              type="button"
              className="btn ghost sm strip-zoom-reset"
              title={t('canvas.autoZoom')}
              aria-label={t('canvas.resetZoom', { percent: Math.round(scale * 100) })}
              onClick={resetZoom}
            >
              {Math.round(scale * 100)}%
            </button>
            <button
              className="btn ghost icon"
              aria-label={t('canvas.zoomIn')}
              title={t('canvas.zoomIn')}
              disabled={scale >= 1.5}
              onClick={() => zoom(0.1)}
            >
              <ZoomIn size={15} />
            </button>
          </div>
          <div className="strip-status" role="status">
            {needsReview ? (
              <span className="small">{t('canvas.saveConflict')}</span>
            ) : save.isPending ? (
              <span className="small">{t('common.saving')}</span>
            ) : dirty ? (
              <span className="small">{t('canvas.unsaved')}</span>
            ) : (
              <ReadabilityBadge
                episodeId={episode.id}
                revision={history.baseRevision}
                seriesId={series.id}
                seriesRevision={series.revision}
                strip={visible}
                panels={panels}
                onLocate={locate}
                onRestore={(preview) => {
                  const current = history.snapshot();
                  if (
                    current.baseRevision !== preview.revision ||
                    current.strip !== strip ||
                    revision.current > preview.revision ||
                    saving.current ||
                    layingOut.current
                  ) {
                    toast(t('canvas.restoreStale'));
                    return;
                  }
                  const lettering = strip.lettering.slice();
                  lettering.splice(preview.index, 0, preview.layer);
                  change({ ...strip, lettering });
                  locate({ type: 'letter', id: preview.layer.id }, preview.layer.box);
                  if (preview.needs_adjustment) toast(t('canvas.restoreAdjust'));
                }}
              />
            )}
          </div>
          <button
            ref={saveButton}
            className="btn primary"
            aria-live="polite"
            aria-busy={save.isPending}
            aria-haspopup={needsReview ? 'dialog' : undefined}
            disabled={!dirty || save.isPending || layout.isPending}
            title="Ctrl+S"
            onClick={saveStrip}
          >
            {!saved && !needsReview && <Save size={15} />}
            {needsReview ? t('draftReview.open') : t(saved ? 'common.saved' : 'common.save')}
          </button>
        </div>
      </div>
      <div className="canvas-body">
        <div ref={setViewport} className="canvas-scroll">
          <StripStage
            strip={visible}
            episodeTitle={episode.title}
            seriesTitle={series.title}
            panels={panels}
            images={images}
            scale={scale}
            selection={selection}
            onSelect={selectOnStage}
            onPanelBox={(id, box: Box, crop?: Box) =>
              change({
                ...strip,
                manual: true,
                panel_boxes: { ...strip.panel_boxes, [id]: box },
                crops: crop ? { ...strip.crops, [id]: crop } : strip.crops,
              })
            }
            onLetter={(id, patch) => editLetter(id, { ...patch, locked: true })}
          />
        </div>
        <aside
          {...inspectorEvents}
          ref={inspector}
          className="canvas-inspector card"
          tabIndex={-1}
          aria-label={t('canvas.properties')}
        >
          {letter ? (
            <>
              {recovered ? (
                <button
                  className="btn sm strip-recover"
                  onClick={() => {
                    editLetter(letter.id, recovered);
                    reveal(recovered.box);
                  }}
                >
                  {letter.box[2] - letter.box[0] > strip.width ||
                  letter.box[3] - letter.box[1] > strip.height
                    ? t('canvas.shrinkIntoView')
                    : t('canvas.moveIntoView')}
                </button>
              ) : null}
              <LetterInspector
                key={letter.id}
                letter={letter}
                stripWidth={strip.width}
                series={series}
                onEdit={(patch) => editLetter(letter.id, patch)}
                onDelete={() => {
                  change({
                    ...strip,
                    lettering: strip.lettering.filter((l) => l.id !== letter.id),
                  });
                  setSelection(null);
                }}
              />
              <LetterTools
                strip={visible}
                selected={selectedIds}
                onToggle={(id) => setSelection(toggleLetter(selection, id, true))}
                onAlign={(alignment) => change(alignLetters(strip, selectedIds, alignment))}
                onSync={() => change(syncLetterStyle(strip, selectedIds, letter))}
                onAvoid={avoidSelected}
                avoiding={avoid.isPending}
                disabled={save.isPending || layout.isPending}
              />
            </>
          ) : panelId ? (
            <PanelInspector
              key={panelId}
              assetId={images[panelId]}
              box={strip.panel_boxes[panelId] as Box}
              crop={strip.crops[panelId] as Box | undefined}
              onCrop={(crop) => {
                const crops = { ...strip.crops };
                if (crop) crops[panelId] = crop;
                else delete crops[panelId];
                change({ ...strip, crops });
              }}
              onBack={() => setSelection(null)}
            />
          ) : (
            <div className="col" style={{ gap: 12 }}>
              <h2 style={{ margin: 0 }}>{t('canvas.strip')}</h2>
              <p className="canvas-touch-hint small muted">{t('canvas.touchHint')}</p>
              <CanvasNumberField
                label={t('canvas.width')}
                value={strip.width}
                min={320}
                max={2400}
                onChange={(width) => change({ ...strip, width })}
              />
              <CanvasNumberField
                label={t('canvas.margin')}
                value={strip.margin}
                min={0}
                max={400}
                onChange={(margin) => change({ ...strip, margin })}
              />
              <CanvasBackgroundField
                value={strip.background}
                onChange={(background) => change({ ...strip, background })}
              />
              <Field
                label={t('canvas.direction')}
                hint={strip.text_direction === 'vertical' ? t('canvas.directionHint') : undefined}
              >
                <Select
                  value={strip.text_direction}
                  options={(['horizontal', 'vertical'] as const).map((d) => ({
                    value: d,
                    label: t(`canvas.directions.${d}`),
                  }))}
                  onChange={(text_direction) => change({ ...strip, text_direction })}
                />
              </Field>
            </div>
          )}
        </aside>
      </div>
      {reviewOpener && needsReview ? (
        <StripReviewDialog
          episode={episode}
          series={series}
          baseTakes={takes}
          base={history.saved}
          revision={history.baseRevision}
          draft={strip}
          onClose={() => setReviewOpener(null)}
          onCloseAutoFocus={() => {
            // Accepting a revision can remove the inspector or disable the review button.
            const canReturn =
              canvas.current?.contains(reviewOpener) && !reviewOpener.matches(':disabled');
            restoreDialogFocus(canReturn ? reviewOpener : canvas.current);
          }}
          onResolved={(previous, stored, version) => {
            clearSaveNotice();
            history.acceptReview(previous, stored, version);
            setConflict(undefined);
            setReviewOpener(null);
            setSelection(null);
          }}
        />
      ) : null}
      <PacingDialog
        episodeId={episode.id}
        panels={panels}
        open={pacing}
        onOpenChange={setPacing}
        onApplied={(stored) => {
          if (history.receive(stored.strip, stored.revision, stored.takes)) autoLayout(true);
        }}
      />
    </div>
  );
}
