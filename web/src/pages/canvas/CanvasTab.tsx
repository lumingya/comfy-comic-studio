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
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLayoutStrip, useSaveStrip } from '../../api/production';
import type { LetteringLayer } from '../../api/types';
import { shortcutBlocked } from '../../app/shortcuts';
import { useUnsavedGuard } from '../../app/autosave';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { toast, toastError } from '../../components/toast';
import { ActionMenu, Empty, Field, NumberInput, Select, TextInput } from '../../components/ui';
import { useEpisodeContext } from '../episode/EpisodePage';
import { pickAdopted } from './adopted';
import { LetterInspector } from './LetterInspector';
import { PacingDialog } from './PacingDialog';
import { PanelInspector } from './PanelInspector';
import { usePublishCreationContext } from '../../extensions/creationContext';
import { ReadabilityBadge } from './CanvasReadability';
import {
  alignLetters,
  newLayer,
  selectedLetterIds,
  syncLetterStyle,
  toggleLetter,
} from './canvasTools';
import { LetterTools } from './LetterTools';
import { useAvoidLettering } from './canvasAssist';
import { StripStage, type Selection } from './StripStage';
import { useStripHistory } from './useStripHistory';

type Box = [number, number, number, number];

export default function CanvasTab() {
  useWallpaperOcclusion();
  const { t } = useTranslation();
  const { episode, series } = useEpisodeContext();
  const layout = useLayoutStrip(episode.id);
  const save = useSaveStrip(episode.id);
  const history = useStripHistory(episode.strip, episode.revision);
  const { strip, dirty, change } = history;
  const saving = useRef(false);
  const layingOut = useRef(false);
  const [selection, setSelection] = useState<Selection>(null);
  const [scale, setScale] = useState(0.6);
  const scroll = useRef<HTMLDivElement>(null);
  const zoomAnchor = useRef<number | null>(null);
  const fitted = useRef(false);
  const [pacing, setPacing] = useState(false);
  const avoid = useAvoidLettering(episode.id);
  const revision = useRef(episode.revision);
  revision.current = episode.revision;
  useUnsavedGuard(dirty || save.isPending, true);

  const hasBoxes = Object.keys(strip.panel_boxes).length > 0;
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || fitted.current) return;
    fitted.current = true;
    const { paddingLeft, paddingRight } = getComputedStyle(node);
    const available = node.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    if (available > 0) setScale(Math.max(0.2, Math.min(0.6, available / strip.width)));
  }, [hasBoxes, strip.width]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || zoomAnchor.current === null) return;
    node.scrollTop = Math.max(0, zoomAnchor.current * scale - node.clientHeight / 2);
    zoomAnchor.current = null;
  }, [scale]);
  const zoom = (step: number) => {
    const next = Math.max(0.2, Math.min(1.5, Math.round((scale + step) * 100) / 100));
    if (next === scale) return;
    if (scroll.current && scroll.current.scrollTop > 0)
      zoomAnchor.current = (scroll.current.scrollTop + scroll.current.clientHeight / 2) / scale;
    setScale(next);
  };

  // A new server copy (auto layout, pacing) replaces the canvas — but never unsaved edits.
  useEffect(() => {
    if (!saving.current && !layingOut.current) history.receive(episode.strip, episode.revision);
  }, [episode.strip, episode.revision, save.isPending, layout.isPending]);

  const saveStrip = () => {
    if (saving.current || layingOut.current) return;
    const snapshot = history.snapshot();
    saving.current = true;
    save.mutate(snapshot, {
      onSuccess: (stored) => {
        history.acknowledge(snapshot, stored);
        toast(t('common.saved'));
      },
      onError: toastError,
      onSettled: () => {
        saving.current = false;
      },
    });
  };

  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const images = useMemo(() => pickAdopted(episode.takes), [episode.takes]);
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
    selection?.type === 'letter' ? strip.lettering.find((l) => l.id === selection.id) : undefined;
  const selectedIds = selectedLetterIds(selection).filter((id) =>
    strip.lettering.some((l) => l.id === id),
  );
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
    const layer = newLayer(strip, kind);
    change({ ...strip, lettering: [...strip.lettering, layer] });
    setSelection({ type: 'letter', id: layer.id });
  };

  const autoLayout = (relayout: boolean) => {
    if (dirty || saving.current || layingOut.current) return;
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

  if (!Object.keys(images).length) return <Empty>{t('canvas.noAdopted')}</Empty>;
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
      className="canvas-layout"
      tabIndex={0}
      onKeyDown={(e) => {
        if (
          !shortcutBlocked(e, e.currentTarget, true) &&
          (e.metaKey || e.ctrlKey) &&
          e.key.toLowerCase() === 's'
        ) {
          e.preventDefault();
          if (dirty && !save.isPending && !layout.isPending) saveStrip();
          return;
        }
        if (!shortcutBlocked(e, e.currentTarget) && (e.metaKey || e.ctrlKey) && !e.altKey) {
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
                onSelect: () => setPacing(true),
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
              disabled={scale <= 0.2}
              onClick={() => zoom(-0.1)}
            >
              <ZoomOut size={15} />
            </button>
            <span className="small soft">{Math.round(scale * 100)}%</span>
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
            {dirty ? (
              <span className="small">{t('canvas.unsaved')}</span>
            ) : (
              <ReadabilityBadge episodeId={episode.id} bust={String(episode.revision)} />
            )}
          </div>
          <button
            className="btn primary"
            disabled={!dirty || save.isPending || layout.isPending}
            title="Ctrl+S"
            onClick={saveStrip}
          >
            <Save size={15} /> {t('common.save')}
          </button>
        </div>
      </div>
      <div className="canvas-body">
        <div ref={scroll} className="canvas-scroll">
          <StripStage
            strip={strip}
            panels={panels}
            images={images}
            scale={scale}
            selection={selection}
            onSelect={setSelection}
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
        <aside className="canvas-inspector card">
          {letter ? (
            <>
              <LetterInspector
                letter={letter}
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
                strip={strip}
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
              <Field label={t('canvas.width')}>
                <NumberInput
                  value={strip.width}
                  min={320}
                  max={2400}
                  onChange={(v) => v && change({ ...strip, width: v })}
                />
              </Field>
              <Field label={t('canvas.margin')}>
                <NumberInput
                  value={strip.margin}
                  min={0}
                  max={400}
                  onChange={(v) => change({ ...strip, margin: v ?? 0 })}
                />
              </Field>
              <Field label={t('canvas.background')}>
                <TextInput
                  mono
                  value={strip.background}
                  onChange={(background) => change({ ...strip, background })}
                />
              </Field>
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
      <PacingDialog
        episodeId={episode.id}
        panels={panels}
        open={pacing}
        onOpenChange={setPacing}
        onApplied={(stored) => {
          if (history.receive(stored.strip, stored.revision)) autoLayout(true);
        }}
      />
    </div>
  );
}
