import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { isGenerating, needsReview, panelRequests } from '../../api/jobs';
import { useRender } from '../../api/production';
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
      await flushEditors();
      const requests = await qc.fetchQuery(panelRequests(episode.id));
      for (const id of ids) {
        // The single-panel stage explicitly offers more candidates during generation.
        const item = requests[id]?.find(
          (request) => needsReview(request) || (ids.length > 1 && isGenerating(request)),
        );
        if (!item || item.state === 'canceledSent') continue;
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
      await render.mutateAsync({ panel_ids: ids, variant_ids: [null], adopt_first: true });
      toast(t(ids.length === 1 ? 'board.queued' : 'script.queued', { count: ids.length }));
    } catch (error) {
      await reportError(error);
    } finally {
      submitting.current = false;
      setPending(false);
    }
  };
  return { isPending, submit };
}
