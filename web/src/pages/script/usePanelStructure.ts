import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { keys } from '../../api/keys';
import {
  refreshPanelStructure,
  useAddPanel,
  useDuplicatePanels,
  useImportPanels,
  useReorderPanels,
} from '../../api/series';
import type { Episode, Panel } from '../../api/types';
import { flushEditors } from '../../app/useAutoDraft';
import { toastError } from '../../components/toast';
import { MAX_FRAMES } from '../workshop/frameBatch';

type Change = 'add' | 'import' | 'copy' | 'reorder' | 'update';
const orderedIds = (ep: Episode) =>
  [...ep.panels].sort((a, b) => a.order - b.order).map((panel) => panel.id);

/** One gesture, one saved draft, one revision. Never replay a gesture against a changed list. */
export function usePanelStructure(
  episode: Episode,
  onCreated: (first: string, count: number) => void,
  storyboard = false,
) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const add = useAddPanel(episode.id);
  const duplicate = useDuplicatePanels(episode.id);
  const insert = useImportPanels(episode.id);
  const reorder = useReorderPanels(episode.id);
  const [pending, setPending] = useState<Change | null>(null);
  const lock = useRef(false);
  const current = useRef<string | null>(episode.id);
  useLayoutEffect(() => {
    current.current = episode.id;
    setPending(null);
    return () => {
      current.current = null;
    };
  }, [episode.id]);
  const here = () => current.current === episode.id;
  const run = async (
    kind: Change,
    write: (latest: Episode) => Promise<Episode | void>,
    count = 0,
    open = true,
  ) => {
    if (lock.current || !here()) return;
    lock.current = true;
    setPending(kind);
    let sent = false;
    try {
      await flushEditors();
      if (!here()) return;
      const latest = qc.getQueryData<Episode>(keys.episode(episode.id)) ?? episode;
      const ids = orderedIds(latest);
      const initial = orderedIds(episode);
      if (ids.length !== initial.length || ids.some((id, i) => id !== initial[i]))
        throw new Error(t('batch.orderChanged'));
      if (storyboard && count > 0 && ids.length + count > MAX_FRAMES) {
        const n = MAX_FRAMES - ids.length;
        throw new Error(t(n > 0 ? 'ws.story.batch.remaining' : 'ws.story.batch.full', { n }));
      }
      sent = true;
      const saved = await write(latest);
      if (!saved) return;
      if (kind !== 'update') refreshPanelStructure(qc, episode.id);
      if (!here()) return;
      if (open && count) {
        const known = new Set(ids);
        const created = orderedIds(saved).filter((id) => !known.has(id));
        if (created.length) onCreated(created[0], created.length);
      }
      return saved;
    } catch (error) {
      if (sent && error instanceof ApiError && error.status === 409) {
        void qc.invalidateQueries({ queryKey: keys.episode(episode.id), exact: true });
      }
      toastError(error);
    } finally {
      lock.current = false;
      if (here()) setPending(null);
    }
  };
  return {
    pending,
    review: () => run('update', async (latest) => latest),
    addPanel: (panel: Partial<Panel>, after: string | null) =>
      run('add', ({ revision }) => add.mutateAsync({ panel, after, revision }), 1),
    duplicatePanels: (panelIds: string[], open = true) =>
      run(
        'copy',
        ({ revision }) => duplicate.mutateAsync({ panelIds, revision }),
        panelIds.length,
        open,
      ),
    importPanels: (
      panels: Record<string, unknown>[],
      after: string | null,
      afterInsert?: (saved: Episode) => Promise<void>,
    ) =>
      run(
        'import',
        async ({ revision }) => {
          const saved = await insert.mutateAsync({ panels, after, revision });
          await afterInsert?.(saved);
          return saved;
        },
        panels.length,
      ),
    reorderPanels: (order: string[]) =>
      run('reorder', ({ revision }) => reorder.mutateAsync({ order, revision })),
    update: (write: (latest: Episode) => Promise<Episode | void>) => run('update', write),
  };
}
