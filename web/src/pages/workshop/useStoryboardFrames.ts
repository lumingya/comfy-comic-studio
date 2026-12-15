import { arrayMove } from '@dnd-kit/sortable';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { keys } from '../../api/keys';
import { useBatchPatchPanels, usePatchEpisode, usePatchPanel } from '../../api/series';
import type { Episode, PanelOverrides } from '../../api/types';
import { useSelection } from '../../app/selection';
import { flushDraft, flushEditors, type AutosaveController } from '../../app/useAutoDraft';
import { toast, toastError } from '../../components/toast';
import { usePanelDeletion } from '../script/usePanelDeletion';
import { usePanelStructure } from '../script/usePanelStructure';
import type { BatchFramesResult } from './BatchFramesDialog';
import { MAX_FRAMES } from './frameBatch';
import { promptOf } from './storyboardPrompts';

export function useStoryboardFrames(episode: Episode) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const patchBoard = usePatchEpisode(episode.id!);
  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const [activeId, setActiveId] = useState<string | undefined>(panels[0]?.id);
  const active = panels.find((p) => p.id === activeId) ?? panels[0];
  const editorSave = useRef<AutosaveController | null>(null);
  const registerSave = useCallback((save: AutosaveController | null) => {
    editorSave.current = save;
  }, []);
  const choose = async (id: string | undefined) => {
    try {
      if (editorSave.current) await flushDraft(editorSave.current);
      setActiveId(id);
      return true;
    } catch (error) {
      toastError(error);
      return false;
    }
  };
  const panelIds = useMemo(() => panels.map((p) => p.id!), [panels]);
  const selection = useSelection(panelIds);
  const structure = usePanelStructure(
    episode,
    (id) => {
      setActiveId(id);
      selection.clear();
    },
    true,
  );
  const { removeSelected, removing } = usePanelDeletion({
    episode,
    activeId: active?.id,
    clear: selection.clear,
    select: (id) => setActiveId(id ?? undefined),
    storyboard: true,
  });
  const patchOne = usePatchPanel(episode.id!);
  const patchMany = useBatchPatchPanels(episode.id!);
  const basePrompt = () => episode.base_prompt ?? '';
  const copySelected = (ids: string[], open = false) => structure.duplicatePanels(ids, open);
  const changeOrder = async (id: string, to: number) => {
    const from = panelIds.indexOf(id);
    if (from < 0 || to < 0 || to >= panelIds.length || to === from) return;
    await structure.reorderPanels(arrayMove(panelIds, from, to));
  };
  const moveFrame = (id: string, dir: -1 | 1) => changeOrder(id, panelIds.indexOf(id) + dir);
  const dropFrame = (id: string, over: string) => changeOrder(id, panelIds.indexOf(over));
  /** Legacy 插入起手模板: fill the empty prompts among `ids` with the story's starting template. */
  const applyBase = async (ids: string[]) => {
    await structure.update(async (latest) => {
      const base = latest.base_prompt ?? '';
      const blank = latest.panels
        .filter((p) => ids.includes(p.id!) && !promptOf(p).trim())
        .map((p) => p.id!);
      if (!base || !blank.length) return;
      if (blank.length === 1)
        return patchOne.mutateAsync({
          panelId: blank[0],
          revision: latest.revision,
          changes: { overrides: { raw_prompt: base } },
        });
      return patchMany.mutateAsync({
        panelIds: blank,
        revision: latest.revision,
        changes: { overrides: { raw_prompt: base } },
      });
    });
  };
  const [batch, setBatch] = useState(false);
  const [transfer, setTransfer] = useState<{ episode: Episode; ids: string[] } | null>(null);
  const openTransfer = async (ids: string[]) => {
    try {
      await flushEditors();
      setTransfer({ episode: qc.getQueryData<Episode>(keys.episode(episode.id)) ?? episode, ids });
    } catch (error) {
      toastError(error);
    }
  };
  const busy = !!structure.pending || removing;

  /** Legacy workshop-add-frame: a blank 「第 N 幕」 at the end (or right after `anchor`), opened. */
  const addFrame = (anchor: string | null = null) => {
    void structure.addPanel(
      {
        description: t('ws.story.frameN', { n: panels.length + 1 }),
        overrides: { raw_prompt: '' } as PanelOverrides,
      },
      anchor,
    );
  };
  const openBatch = () => {
    if (busy) return;
    if (panels.length >= MAX_FRAMES) toastError(new Error(t('ws.story.batch.full')));
    else setBatch(true);
  };
  /** Legacy workshop-add-frames-confirm: append the batch, optionally remember the template. */
  const addBatch = async ({ frames, remember }: BatchFramesResult) => {
    const done = await structure.importPanels(frames, null, async (ep) => {
      // The template response replaces the whole episode; keep the editor covered until it settles.
      if (remember !== null && remember !== (ep.base_prompt ?? '')) {
        try {
          await patchBoard.mutateAsync({ base_prompt: remember, revision: ep.revision });
        } catch {
          toastError(new Error(t('ws.story.batch.templateSaveFailed')));
        }
      }
    });
    if (done) {
      setBatch(false);
      toast(t('ws.story.batch.done', { n: frames.length }));
    }
  };

  return {
    active,
    panels,
    panelIds,
    basePrompt,
    selection,
    registerSave,
    choose,
    removeSelected,
    copySelected,
    moveFrame,
    applyBase,
    transfer,
    setTransfer,
    openTransfer,
    addFrame,
    batch,
    setBatch: (open: boolean) => {
      if (!busy) setBatch(open);
    },
    openBatch,
    addBatch,
    busy,
    dropFrame,
  };
}
