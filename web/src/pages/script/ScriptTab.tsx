import { useQueryClient } from '@tanstack/react-query';
import { flushEditors, useAutoDraft } from '../../app/useAutoDraft';
import { EpisodeDraftBoundary, EpisodeDraftGuard, useEpisodeDrafts } from '../../app/episodeDrafts';
import { keys } from '../../api/keys';
import type { Episode } from '../../api/types';
import { useDesktopSelection, type DesktopContext } from '../../app/useDesktopSelection';
import { shortcutBlocked } from '../../app/shortcuts';
import { copyText } from '../../app/clipboard';
import {
  ArrowDown,
  ArrowUp,
  ClipboardCopy,
  Copy,
  Download,
  FileText,
  History,
  ListChecks,
  Lock,
  MoveVertical,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Unlock,
  Upload,
  X,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { api, data } from '../../api/client';
import { useRender } from '../../api/production';
import { useBatchPatchPanels, usePatchEpisode } from '../../api/series';
import type { PromptPreview } from '../../api/types';
import { useSelection } from '../../app/selection';
import { ContextMenu, useContextMenu, type ContextGroup } from '../../components/ContextMenu';
import { toast, toastError } from '../../components/toast';
import { SaveState } from '../../components/SaveState';
import { ActionMenu, Empty, Modal, NumberInput, TextArea } from '../../components/ui';
import { useEpisodeContext } from '../episode/EpisodePage';
import { TransferDialog } from '../longform/TransferDialog';
import { BatchEditDialog } from './BatchEditDialog';
import { PanelEditor } from './PanelEditor';
import { PanelList } from './PanelList';
import { changedReferencePanels } from './lettering';
import { bundlePanels, downloadJson, PanelImportError, parsePanelBundle } from './panelIO';
import { usePublishCreationContext } from '../../extensions/creationContext';
import { useHostSlotMenu } from '../../extensions/hostSlots';
import { StoryImportDialog } from './StoryImportDialog';
import { CheckpointDialog } from '../workshop/CheckpointDialog';
import { PresetSyncDialog } from './PresetSyncDialog';
import { editorPanel, rememberEditor } from './editorPosition';
import { usePanelDeletion } from './usePanelDeletion';
import { usePanelStructure } from './usePanelStructure';
import { ScriptSearchDialog } from './ScriptSearchDialog';
import { focusScriptMatch, type ScriptMatch } from './scriptSearch';

export default function ScriptTab() {
  const { episode } = useEpisodeContext();
  return (
    <EpisodeDraftBoundary key={episode.id}>
      <ScriptEditor />
    </EpisodeDraftBoundary>
  );
}

function Synopsis({ episode }: { episode: Episode }) {
  const { t } = useTranslation();
  const drafts = useEpisodeDrafts();
  const patch = usePatchEpisode(episode.id);
  const draft = useAutoDraft(episode.synopsis ?? '', (synopsis) =>
    drafts.write(episode.revision, (revision) => patch.mutateAsync({ synopsis, revision })),
  );
  useEffect(() => drafts.sync(episode), [drafts, episode]);
  return (
    <details className="synopsis editor-fold">
      <summary className="small muted">
        {t('episode.synopsis')}
        {draft.state !== 'idle' ? <SaveState state={draft.state} /> : null}
      </summary>
      <TextArea
        aria-label={t('episode.synopsis')}
        rows={3}
        value={draft.value}
        onChange={draft.change}
      />
      <EpisodeDraftGuard save={draft} read={() => ({ synopsis: draft.read() })} />
      {draft.state === 'error' ? (
        <button className="btn sm" onClick={() => void draft.flushAll().catch(toastError)}>
          {t('common.retry')}
        </button>
      ) : null}
    </details>
  );
}

function ScriptEditor() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { episode: source, series } = useEpisodeContext();
  const episode = useEpisodeDrafts().editable(source);
  const [params, setParams] = useSearchParams();
  const patchMany = useBatchPatchPanels(episode.id!);
  const render = useRender(episode.id!);
  const [batch, setBatch] = useState<{ initial: Episode; ids: string[] } | null>(null);
  const [storyImportOpen, setStoryImportOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [search, setSearch] = useState<{ initial: Episode; ids: string[]; query: string } | null>(
    null,
  );
  const [jump, setJump] = useState<ScriptMatch | null>(null);
  const editor = useRef<HTMLElement>(null);
  const findOrigin = useRef<HTMLElement>(null);
  const [syncPanels, setSyncPanels] = useState<string[] | null>(null);
  const canSync =
    series.kind === 'album' && !!series.preset_sources?.length && !!episode.panels.length;
  const storyImportTrigger = useRef<HTMLButtonElement>(null);
  const [transfer, setTransfer] = useState<{ episode: Episode; ids: string[] } | null>(null);
  const openTransfer = async (list: string[]) => {
    try {
      await flushEditors();
      setTransfer({
        episode: qc.getQueryData<Episode>(keys.episode(episode.id)) ?? episode,
        ids: list,
      });
    } catch (error) {
      toastError(error);
    }
  };
  const [moveTarget, setMoveTarget] = useState<{ ids: string[]; to: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importAfter = useRef<string | null>(null);

  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const ids = useMemo(() => panels.map((p) => p.id!), [panels]);
  const selection = useSelection(ids);
  const referenceChanges = useMemo(() => changedReferencePanels(episode), [episode]);
  const covers = useMemo(
    () =>
      Object.fromEntries(
        episode.takes
          .filter((take) => take.status === 'adopted' && !take.variant_id)
          .map((take) => [take.panel_id, take.asset_id]),
      ),
    [episode.takes],
  );
  const requestedId = params.get('panel');
  const selectedId = useMemo(
    () => editorPanel(series.id, episode.id, requestedId, ids),
    [series.id, episode.id, requestedId, ids],
  );
  useEffect(() => {
    rememberEditor(series.id, episode.id, selectedId);
  }, [series.id, episode.id, selectedId]);
  const selected = panels.find((p) => p.id === selectedId) ?? null;
  const scopePanels = selection.ids.length ? selection.ids : selectedId ? [selectedId] : [];
  usePublishCreationContext({
    route: 'script',
    series_id: series.id,
    episode_id: episode.id,
    panel_ids: scopePanels,
    revision: episode.revision,
  });
  const select = (id: string | null) => setParams(id ? { panel: id } : {}, { replace: true });
  const structure = usePanelStructure(episode, (id) => {
    selection.clear();
    select(id);
  });
  const { removeSelected: deleteMany, removing } = usePanelDeletion({
    episode,
    activeId: selectedId,
    select,
    clear: selection.clear,
  });
  const busy = removing || !!structure.pending;
  const openFind = (query = '', origin: HTMLElement | null = storyImportTrigger.current) => {
    findOrigin.current = origin;
    void structure.review().then((latest) => {
      if (latest) setSearch({ initial: latest, ids: selection.ids, query });
    });
  };
  useEffect(() => {
    // React Router can commit the new search parameters after the dialog unmounts.
    if (!jump || search || selectedId !== jump.panelId || !editor.current) return;
    const frame = requestAnimationFrame(() => {
      if (editor.current) focusScriptMatch(editor.current, jump);
      setJump(null);
    });
    return () => cancelAnimationFrame(frame);
  }, [jump, search, selectedId]);
  const byId = (list: string[]) =>
    list.map((id) => panels.find((p) => p.id === id)!).filter(Boolean);
  const indexOf = (id: string) => ids.indexOf(id);
  const menu = useContextMenu<DesktopContext>();
  const extensionMenu = useHostSlotMenu(menu.state?.payload.ids);
  const desktop = useDesktopSelection({
    itemAttribute: 'data-selection-id',
    selection,
    enabled: !busy,
    pinned: false,
    contextOpen: !!menu.state,
    onExit: selection.clear,
    onOpen: (id) => select(id),
    onDelete: (list) => {
      void deleteMany(list);
    },
    onContext: menu.openAt,
    onCloseContext: menu.close,
  });
  useEffect(() => {
    if (selectedId && !selection.ids.length) selection.anchorAt(selectedId);
  }, [selectedId, selection.ids.length, selection.anchorAt]);

  const addAfter = () => void structure.addPanel({ description: '' }, selectedId);

  /** Move `list` (kept in order) so its first panel lands at 0-based `to`. */
  const moveTo = (list: string[], to: number) => {
    const moving = new Set(list);
    const rest = ids.filter((id) => !moving.has(id));
    const block = ids.filter((id) => moving.has(id));
    const at = Math.max(0, Math.min(to, rest.length));
    const next = [...rest.slice(0, at), ...block, ...rest.slice(at)];
    if (next.some((id, i) => id !== ids[i])) return structure.reorderPanels(next);
    return Promise.resolve(true);
  };
  const nudge = (list: string[], delta: -1 | 1) => {
    const first = Math.min(...list.map(indexOf));
    const last = Math.max(...list.map(indexOf));
    if (delta < 0 && first === 0) return;
    if (delta > 0 && last === ids.length - 1) return;
    moveTo(list, delta < 0 ? first - 1 : first + 1);
  };

  const setLocked = async (list: string[], locked: boolean) => {
    if (
      await structure.update(({ revision }) =>
        patchMany.mutateAsync({ panelIds: list, changes: { locked }, revision }),
      )
    )
      toast(t(locked ? 'batch.locked' : 'batch.unlocked', { count: list.length }));
  };

  const renderMany = async (list: string[]) => {
    if (render.isPending) return;
    try {
      await flushEditors();
    } catch (error) {
      toastError(error);
      return;
    }
    render.mutate(
      { panel_ids: list, variant_ids: [null], adopt_first: true },
      { onSuccess: () => toast(t('script.queued', { count: list.length })), onError: toastError },
    );
  };

  const copyPrompt = async (id: string) => {
    try {
      await flushEditors();
      const p = data(
        await api.GET('/api/episodes/{episode_id}/panels/{panel_id}/prompt', {
          params: { path: { episode_id: episode.id!, panel_id: id } },
        }),
      ) as unknown as PromptPreview;
      await copyText(p[p.dialect ?? 'tags'].positive);
      toast(t('common.copied'));
    } catch (error) {
      toastError(error);
    }
  };

  const exportMany = async (list: string[]) => {
    try {
      await flushEditors();
      const current = qc.getQueryData<Episode>(keys.episode(episode.id!)) ?? episode;
      const chosen = current.panels.filter((panel) => list.includes(panel.id!));
      downloadJson(`${episode.title || 'panels'}-${list.length}.json`, bundlePanels(chosen));
      toast(t('batch.exported', { count: list.length }));
    } catch (error) {
      toastError(error);
    }
  };

  const onImportFile = async (file: File) => {
    const after = importAfter.current;
    importAfter.current = null;
    try {
      const list = parsePanelBundle(await file.text());
      if (await structure.importPanels(list, after))
        toast(t('batch.imported', { count: list.length }));
    } catch (error) {
      if (error instanceof PanelImportError)
        toastError(new Error(t(`batch.importError.${error.message}`)));
      else toastError(error);
    }
  };
  const onImportStory = async (list: Record<string, unknown>[]) => {
    if (await structure.importPanels(list, selectedId)) {
      setStoryImportOpen(false);
      toast(t('batch.imported', { count: list.length }));
    }
  };
  const pickImport = (after: string | null) => {
    importAfter.current = after;
    fileInput.current?.click();
  };

  const openBatch = async (list: string[]) => {
    try {
      await flushEditors();
      setBatch({
        initial: qc.getQueryData<Episode>(keys.episode(episode.id)) ?? episode,
        ids: list,
      });
    } catch (error) {
      toastError(error);
    }
  };

  // Arrow keys switch the editor; the shared list owns selection, Escape and Delete.
  const onListKey = (e: KeyboardEvent) => {
    if (shortcutBlocked(e, e.currentTarget) || e.isPropagationStopped()) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    if (!selectedId) return;
    const next = ids[indexOf(selectedId) + (e.key === 'ArrowDown' ? 1 : -1)];
    if (!next) return;
    e.preventDefault();
    if (e.shiftKey) selection.click(next, { shiftKey: true });
    else {
      selection.clear();
      selection.anchorAt(next);
    }
    select(next);
  };

  const onRowSelect = (
    id: string,
    mods: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
  ) => {
    const extend = mods.ctrlKey || mods.metaKey || mods.shiftKey;
    if (extend) selection.click(id, mods);
    else {
      selection.clear();
      selection.anchorAt(id);
      select(id);
    }
  };

  const menuGroups = (list: string[]): ContextGroup[] => {
    const n = list.length;
    const one = n === 1 ? byId(list)[0] : null;
    const allLocked = byId(list).every((p) => p.locked);
    return [
      {
        heading: n > 1 ? t('batch.selected', { count: n }) : undefined,
        items: one
          ? [
              {
                label: t('common.edit'),
                icon: <Pencil size={14} />,
                onSelect: () => select(one.id!),
              },
              {
                label: t('batch.edit'),
                icon: <ListChecks size={14} />,
                onSelect: () => void openBatch(list),
              },
            ]
          : [
              {
                label: t('batch.edit'),
                icon: <ListChecks size={14} />,
                onSelect: () => void openBatch(list),
              },
            ],
      },
      {
        items: [
          {
            label: t('batch.moveUp'),
            icon: <ArrowUp size={14} />,
            onSelect: () => nudge(list, -1),
            disabled: indexOf(list[0]) === 0,
          },
          {
            label: t('batch.moveDown'),
            icon: <ArrowDown size={14} />,
            onSelect: () => nudge(list, 1),
            disabled: indexOf(list[n - 1]) === ids.length - 1,
          },
          {
            label: t('batch.moveTo'),
            icon: <MoveVertical size={14} />,
            onSelect: () => setMoveTarget({ ids: list, to: indexOf(list[0]) + 1 }),
          },
          {
            label: one ? t('script.duplicate') : t('batch.duplicate', { count: n }),
            icon: <Copy size={14} />,
            onSelect: () => void structure.duplicatePanels(list),
          },
          {
            label: allLocked ? t('script.unlock') : t('script.lock'),
            icon: allLocked ? <Unlock size={14} /> : <Lock size={14} />,
            onSelect: () => setLocked(list, !allLocked),
          },
          {
            label: t('longform.transfer'),
            icon: <Copy size={14} />,
            onSelect: () => void openTransfer(list),
          },
        ],
      },
      {
        items: [
          {
            label: n === 1 ? t('script.renderOne') : t('batch.render', { count: n }),
            icon: <Play size={14} />,
            onSelect: () => renderMany(list),
          },
          ...(one
            ? [
                {
                  label: t('script.copyPrompt'),
                  icon: <ClipboardCopy size={14} />,
                  onSelect: () => void copyPrompt(one.id!),
                },
              ]
            : []),
          {
            label: t('batch.export', { count: n }),
            icon: <Download size={14} />,
            onSelect: () => exportMany(list),
          },
          {
            label: t('batch.importAfter'),
            icon: <Upload size={14} />,
            onSelect: () => pickImport(list[n - 1]),
          },
        ],
      },
      {
        items: [
          {
            label: n === 1 ? t('script.deletePanel') : t('batch.delete', { count: n }),
            icon: <Trash2 size={14} />,
            danger: true,
            shortcut: 'Del',
            onSelect: () => void deleteMany(list),
          },
        ],
      },
    ];
  };

  const shownSelection = desktop.snapshot ?? selection.ids;
  const multi = shownSelection.length > 1 ? shownSelection : null;
  const openSavedEpisode = async (show: () => void) => {
    if (await structure.review()) show();
  };

  return (
    <div
      className="script-layout"
      inert={busy}
      aria-busy={busy}
      onKeyDown={(e) => {
        if (
          busy ||
          e.repeat ||
          e.altKey ||
          e.shiftKey ||
          !(e.metaKey || e.ctrlKey) ||
          e.keyCode === 229 ||
          shortcutBlocked(e, e.currentTarget, true)
        )
          return;
        if (e.key.toLowerCase() === 's') {
          e.preventDefault();
          void flushEditors().catch(toastError);
          return;
        }
        if (e.key.toLowerCase() !== 'f') return;
        e.preventDefault();
        const control = e.target;
        const selectedText =
          control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement
            ? control.value.slice(control.selectionStart ?? 0, control.selectionEnd ?? 0)
            : '';
        openFind(selectedText.split(/\r?\n/)[0], control instanceof HTMLElement ? control : null);
      }}
    >
      <div
        className="script-rail desktop-list"
        ref={desktop.ref}
        tabIndex={0}
        role="navigation"
        aria-label={t('interaction.list')}
        onKeyDown={onListKey}
        onClickCapture={desktop.onClickCapture}
        onContextMenu={desktop.onContextMenu}
        onPointerDown={desktop.onPointerDown}
        onDragStartCapture={desktop.onDragStartCapture}
      >
        <div className="script-rail-tools">
          <span className="small muted grow">{t('series.panels', { count: panels.length })}</span>
          <button className="btn sm" onClick={addAfter}>
            <Plus size={14} /> {t('script.addPanel')}
          </button>
          <ActionMenu
            triggerRef={storyImportTrigger}
            label={`${t('episode.script')} · ${t('common.more')}`}
            actions={[
              {
                label: t('scriptFind.title'),
                icon: <Search size={14} />,
                onSelect: () => openFind(),
              },
              {
                label: t('ws.story.textImport.open'),
                icon: <FileText size={14} />,
                onSelect: () => setStoryImportOpen(true),
              },
              {
                label: t('batch.import'),
                icon: <Upload size={14} />,
                onSelect: () => pickImport(selectedId),
              },
              ...(canSync
                ? [
                    {
                      label: t('presetSync.title'),
                      icon: <RefreshCw size={14} />,
                      onSelect: () => void openSavedEpisode(() => setSyncPanels(scopePanels)),
                    },
                  ]
                : []),
              {
                label: t('recovery.episodeTitle'),
                icon: <History size={14} />,
                onSelect: () => void openSavedEpisode(() => setHistoryOpen(true)),
              },
            ]}
          />
          <input
            ref={fileInput}
            type="file"
            accept=".json"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (file) void onImportFile(file);
            }}
          />
        </div>
        <Synopsis episode={episode} />
        {multi ? (
          <div className="selection-bar" role="status">
            <span className="count">{t('batch.selected', { count: multi.length })}</span>
            <span className="grow" />
            <button className="btn ghost sm" onClick={() => void openBatch(multi)}>
              <ListChecks size={13} /> {t('batch.edit')}
            </button>
            <ActionMenu
              label={`${t('batch.selected', { count: multi.length })} · ${t('common.more')}`}
              actions={[
                {
                  label: t('batch.duplicate', { count: multi.length }),
                  icon: <Copy size={14} />,
                  onSelect: () => void structure.duplicatePanels(multi),
                },
                {
                  label: t('batch.render', { count: multi.length }),
                  icon: <Play size={14} />,
                  onSelect: () => renderMany(multi),
                },
                {
                  label: t('batch.export', { count: multi.length }),
                  icon: <Download size={14} />,
                  onSelect: () => exportMany(multi),
                },
                {
                  label: t('batch.delete', { count: multi.length }),
                  icon: <Trash2 size={14} />,
                  danger: true,
                  onSelect: () => void deleteMany(multi),
                },
              ]}
            />
            <button
              className="btn ghost icon sm"
              onClick={selection.clear}
              aria-label={t('common.cancel')}
              title={`${t('common.cancel')} (Esc)`}
            >
              <X size={14} />
            </button>
          </div>
        ) : null}
        <PanelList
          panels={panels}
          series={series}
          selected={selectedId}
          checked={selection.set}
          contextId={menu.state?.payload.focusId}
          covers={covers}
          referenceChanges={referenceChanges}
          onSelect={onRowSelect}
          onReorder={(order) => void structure.reorderPanels(order)}
        />
        <p className="small muted" style={{ padding: '10px 4px 0' }}>
          {t('batch.listHint')}
        </p>
      </div>
      <section className="script-main" ref={editor}>
        {selected ? (
          <PanelEditor
            key={selected.id}
            episode={episode}
            series={series}
            panel={selected}
            index={panels.indexOf(selected)}
            onDuplicate={() => void structure.duplicatePanels([selected.id])}
            onDelete={() => void deleteMany([selected.id])}
          />
        ) : (
          <Empty
            action={
              <button className="btn primary" onClick={addAfter}>
                <Plus size={15} /> {t('script.addPanel')}
              </button>
            }
          >
            {t('script.selectPanel')}
          </Empty>
        )}
      </section>
      {menu.state ? (
        <ContextMenu
          x={menu.state.x}
          y={menu.state.y}
          groups={[...menuGroups(menu.state.payload.ids), extensionMenu]}
          returnFocus={menu.state.payload.target}
          onClose={menu.close}
        />
      ) : null}
      {search?.initial.id === episode.id ? (
        <ScriptSearchDialog
          initial={search.initial}
          selected={search.ids}
          initialQuery={search.query}
          returnFocus={findOrigin}
          onClose={() => setSearch(null)}
          onJump={(match) => {
            setSearch(null);
            setJump(match);
            select(match.panelId);
          }}
        />
      ) : null}
      {batch?.initial.id === episode.id ? (
        <BatchEditDialog
          onClose={() => setBatch(null)}
          initial={batch.initial}
          ids={batch.ids}
          series={series}
        />
      ) : null}
      {transfer ? (
        <TransferDialog
          episode={transfer.episode}
          panelIds={transfer.ids}
          onClose={() => setTransfer(null)}
          onDone={selection.clear}
        />
      ) : null}
      {canSync && syncPanels ? (
        <PresetSyncDialog
          key={episode.id}
          series={series}
          episode={episode}
          initialPanelIds={syncPanels}
          onClose={() => setSyncPanels(null)}
        />
      ) : null}
      {historyOpen ? (
        <CheckpointDialog
          seriesId={series.id}
          episodeId={episode.id}
          title={episode.title}
          onClose={() => setHistoryOpen(false)}
        />
      ) : null}
      <StoryImportDialog
        open={storyImportOpen}
        busy={busy}
        characters={series.bible.characters}
        returnFocusRef={storyImportTrigger}
        onOpenChange={setStoryImportOpen}
        onImport={(list) => void onImportStory(list)}
      />
      <Modal
        open={!!moveTarget}
        onOpenChange={(open) => !busy && !open && setMoveTarget(null)}
        title={t('batch.moveTo')}
        description={t('batch.moveHint', { count: moveTarget?.ids.length ?? 0, max: ids.length })}
        footer={
          <>
            <button className="btn ghost" disabled={busy} onClick={() => setMoveTarget(null)}>
              {t('common.cancel')}
            </button>
            <button
              className="btn primary"
              disabled={busy}
              onClick={async () => {
                if (moveTarget && (await moveTo(moveTarget.ids, moveTarget.to - 1)))
                  setMoveTarget(null);
              }}
            >
              {t('common.ok')}
            </button>
          </>
        }
      >
        <NumberInput
          min={1}
          max={ids.length}
          step={1}
          value={moveTarget?.to ?? 1}
          onChange={(to) => setMoveTarget((m) => (m ? { ...m, to: to ?? 1 } : m))}
        />
      </Modal>
    </div>
  );
}
