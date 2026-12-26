import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { isGenerating, needsReview, panelRequests } from '../../api/jobs';
import { useRender } from '../../api/production';
import { renderSelection } from '../../api/renderSelection';
import type { Episode } from '../../api/types';
import { flushEditors } from '../../app/useAutoDraft';
import { confirm } from '../../components/confirm';
import { toast } from '../../components/toast';
import { reviewPath, useRetryError } from '../jobs/jobControls';

/** Stage, keyboard shortcut and selection menus share the same check and submission lock. */
export function useScriptRender(episode: Episode) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const reportError = useRetryError();
  const render = useRender(episode.id, episode.panels);
  const submitting = useRef(false);
  const [isPending, setPending] = useState(false);

  const submit = async (ids: string[]) => {
    if (submitting.current || !ids.length) return;
    submitting.current = true;
    setPending(true);
    try {
      const query = panelRequests(episode.id);
      const seen = qc.getQueryData(query.queryKey);
      const selection = renderSelection(episode, ids, seen);
      if (!selection) return;
      await flushEditors();
      const requests = await qc.fetchQuery(query);
      for (const id of selection.panel_ids) {
        // Only the single-frame stage offers extra candidates alongside a visible request.
        const item = requests[id]?.find((request) => {
          if (needsReview(request)) return true;
          if (!isGenerating(request)) return false;
          return (
            selection.panel_ids.length > 1 ||
            !seen?.[id]?.some((old) => old.jobId === request.jobId && isGenerating(old))
          );
        });
        if (!item) continue;
        const number =
          [...episode.panels]
            .sort((a, b) => a.order - b.order)
            .findIndex((panel) => panel.id === id) + 1;
        const open = await confirm({
          title: t('board.blockedTitle', { n: number }),
          description: t('board.blockedHint', { state: t(`jobs.states.${item.state}`) }),
          confirmLabel: t('jobs.openRelated'),
        });
        if (open) navigate(reviewPath(item.jobId, item.idx));
        return;
      }
      await render.mutateAsync(selection);
      const count = selection.panel_ids.length;
      toast(t(count === 1 ? 'board.queued' : 'script.queued', { count }));
    } catch (error) {
      await reportError(error);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };
  return { isPending, submit };
}
