import { arrayMove } from '@dnd-kit/sortable';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { keys } from '../../api/keys';
import { useBatchPatchPanels, usePatchEpisode, usePatchPanel } from '../../api/series';
import type { Episode, PanelOverrides } from '../../api/types';
import { browserStorage } from '../../app/browserStorage';
import { useSelection } from '../../app/selection';
import { flushDraft, flushEditors, type AutosaveController } from '../../app/useAutoDraft';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { usePanelDeletion } from '../script/usePanelDeletion';
import { usePanelStructure } from '../script/usePanelStructure';
import type { BatchFramesResult } from './BatchFramesDialog';
import { MAX_FRAMES } from './frameBatch';
import { negativeOf, promptOf } from './storyboardPrompts';
import { useFrameFilter } from './useFrameFilter';

type FramePosition = { episodeId: string; panelId: string; index: number };
export type FramePositionRef = RefObject<FramePosition | null>;

function readPosition(episodeId: string, position?: FramePositionRef): FramePosition | null {
  if (position?.current?.episodeId === episodeId) return position.current;
  try {
    const saved = JSON.parse(browserStorage.getItem(`mio.workshop.frame.${episodeId}`) ?? 'null');
    if (
      saved?.episodeId === episodeId &&
      typeof saved.panelId === 'string' &&
      Number.isSafeInteger(saved.index) &&
      saved.index >= 0
    )
      return saved;
  } catch {
    // Invalid browser preferences must not prevent opening a storyboard.
  }
  return null;
}

export function useStoryboardFrames(
  episode: Episode,
  position: FramePositionRef | undefined,
  onCreated: (id: string) => void,
  initialPanelId?: string,
) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const patchBoard = usePatchEpisode(episode.id!);
  const panels = useMemo(
    () => [...episode.panels].sort((a, b) => a.order - b.order),
    [episode.panels],
  );
  const [initial] = useState(() =>
    position && !initialPanelId ? readPosition(episode.id, position) : null,
  );
  const [activeId, setActiveId] = useState<string | undefined>(
    initialPanelId ?? initial?.panelId ?? panels[0]?.id,
  );
  const lastIndex = useRef(initial?.index ?? 0);
  const found = panels.findIndex((p) => p.id === activeId);
  const index = found >= 0 ? found : Math.min(lastIndex.current, panels.length - 1);
  const active = panels[index];
  useLayoutEffect(() => {
    if (!active) return;
    lastIndex.current = index;
    if (!position) return;
    const next = { episodeId: episode.id, panelId: active.id, index };
    position.current = next;
    browserStorage.setItem(`mio.workshop.frame.${episode.id}`, JSON.stringify(next));
  }, [episode.id, active?.id, index, position]);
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
  const filter = useFrameFilter(panels);
  const selection = useSelection(filter.ids);
  const structure = usePanelStructure(
    episode,
    (id) => {
      onCreated(id);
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
      const wanted = new Set(ids);
      const blank = latest.panels.filter((p) => wanted.has(p.id) && !promptOf(p).trim());
      if (!base || !blank.length) return;
      if (blank.length === 1)
        return patchOne.mutateAsync({
          panelId: blank[0].id,
          revision: latest.revision,
          changes: {
            overrides:
              blank[0].overrides.raw_prompt == null
                ? { append_prompt: base }
                : { raw_prompt: base },
          },
        });
      return patchMany.mutateAsync({
        panelIds: blank.map((p) => p.id),
        revision: latest.revision,
        changes: {},
        promptEdit: { mode: 'replace', positive: base },
      });
    });
  };
  const applyNegative = (sourceId: string, value: string) => {
    void structure.update(async (latest) => {
      const source = latest.panels.find((p) => p.id === sourceId);
      if (!source || negativeOf(source) !== value) throw new Error(t('ws.story.negativeChanged'));
      const targets = latest.panels.filter((p) => negativeOf(p) !== value);
      if (!targets.length) {
        toast(t('ws.story.negativeSame'));
        return;
      }
      const overwritten = targets.filter((p) => negativeOf(p).trim()).length;
      const clear = !value.trim();
      if (
        overwritten &&
        !(await confirm({
          title: t(clear ? 'ws.story.negativeClear' : 'ws.story.negativeReplace', {
            n: overwritten,
          }),
          description: t('ws.story.negativeImpact', { n: targets.length }),
          confirmLabel: t(clear ? 'common.clear' : 'common.apply'),
          danger: clear,
        }))
      )
        return;
      const saved = await patchMany.mutateAsync({
        panelIds: targets.map((p) => p.id),
        changes: {},
        promptEdit: { mode: 'replace', negative: value },
        revision: latest.revision,
      });
      toast(t('ws.story.negativeAllDone', { n: latest.panels.length }));
      return saved;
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
    filter,
    basePrompt,
    selection,
    registerSave,
    choose,
    removeSelected,
    copySelected,
    moveFrame,
    applyBase,
    applyNegative,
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
