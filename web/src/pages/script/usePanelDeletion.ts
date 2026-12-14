import { useQueryClient } from '@tanstack/react-query';
import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { keys } from '../../api/keys';
import { undoPanelDeletion, useBatchDeletePanels } from '../../api/series';
import type { Episode } from '../../api/types';
import { flushEditors } from '../../app/useAutoDraft';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';

/** Both editors use the same saved version for deletion and its one-step undo. */
export function usePanelDeletion({
  episode,
  activeId,
  select,
  clear,
  storyboard = false,
}: {
  episode: Episode;
  activeId: string | null | undefined;
  select: (id: string | null) => void;
  clear: () => void;
  storyboard?: boolean;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const remove = useBatchDeletePanels(episode.id);
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const current = useRef<string | null>(episode.id);
  useLayoutEffect(() => {
    current.current = episode.id;
    setBusy(false);
    return () => {
      current.current = null;
    };
  }, [episode.id]);
  const here = () => current.current === episode.id;
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: keys.seriesList() });
    void qc.invalidateQueries({ queryKey: keys.stripReport(episode.id) });
    void qc.invalidateQueries({ queryKey: ['reading-preview', { id: episode.id }] });
  };

  const removeSelected = async (ids: string[]) => {
    if (!ids.length || lock.current) return;
    lock.current = true;
    try {
      const removed = new Set(ids);
      const count = removed.size;
      if (storyboard && count >= episode.panels.length) {
        toastError(new Error(t('ws.story.menu.keepOne')));
        return;
      }
      if (
        (storyboard || count > 1) &&
        !(await confirm({
          title:
            storyboard && count === 1
              ? t('ws.story.removeConfirm')
              : t('batch.deleteTitle', { count }),
          description: storyboard ? t('ws.story.deleteUndoable') : t('batch.deleteHint'),
          confirmLabel: t('common.delete'),
          danger: true,
        }))
      )
        return;
      if (!here()) return;
      setBusy(true);
      await flushEditors();
      if (!here()) return;
      const latest = qc.getQueryData<Episode>(keys.episode(episode.id)) ?? episode;
      const order = [...latest.panels].sort((a, b) => a.order - b.order).map((p) => p.id);
      const panelIds = order.filter((id) => removed.has(id));
      if (count !== panelIds.length) throw new Error(t('batch.selectionChanged'));
      if (storyboard && count >= order.length) throw new Error(t('ws.story.menu.keepOne'));
      const index = order.indexOf(panelIds[0]);
      const focus = activeId && removed.has(activeId) ? activeId : null;
      const anchor = focus ? order.indexOf(focus) : index;
      const next =
        order.slice(anchor + 1).find((id) => !removed.has(id)) ??
        order
          .slice(0, anchor)
          .reverse()
          .find((id) => !removed.has(id)) ??
        null;
      const deleted = await remove.mutateAsync({ panelIds, revision: latest.revision });
      refresh();
      if (here()) {
        clear();
        if (focus) select(next);
      }
      const message = storyboard
        ? t('ws.story.deleted', { count })
        : count === 1
          ? t('script.panelDeleted', { n: index + 1 })
          : t('batch.deleted', { count });
      const offerUndo = () =>
        toast(message, {
          duration: 10_000,
          action: { label: t('common.undo'), onClick: () => void undo() },
        });
      const undo = async () => {
        if (lock.current) {
          offerUndo();
          return;
        }
        lock.current = true;
        let sent = false;
        try {
          if (here()) {
            setBusy(true);
            await flushEditors();
          }
          sent = true;
          await undoPanelDeletion(qc, episode.id, panelIds, deleted.revision);
          refresh();
          if (here() && focus) select(focus);
          toast(t('batch.restored', { count }));
        } catch (error) {
          toastError(error);
          if (!sent || !(error instanceof ApiError) || error.status >= 500) offerUndo();
        } finally {
          lock.current = false;
          if (here()) setBusy(false);
        }
      };
      offerUndo();
    } catch (error) {
      toastError(error);
    } finally {
      lock.current = false;
      if (here()) setBusy(false);
    }
  };
  return { removeSelected, removing: busy };
}
