import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { api, data } from '../../api/client';
import { keys } from '../../api/keys';
import { toast } from '../../components/toast';
import { useRetryError } from '../jobs/jobControls';
import { AssemblyIntents } from '../workshop/assemblyIntent';

/** Filling gaps must stay conditional even if only one panel is selected. */
export function useFillPanels(seriesId: string, episodeId: string) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const intents = useRef(new AssemblyIntents());
  const reportError = useRetryError();
  return useMutation({
    retry: false,
    mutationFn: async (ids: string[]) => {
      let count = 0;
      try {
        for (let offset = 0; offset < ids.length; offset += 512) {
          const intent = `${episodeId}:${offset}`;
          const body = {
            series_id: seriesId,
            panel_ids: ids.slice(offset, offset + 512),
            candidates: null,
          };
          const receipt = data(
            await api.POST('/api/episodes/{episode_id}/render-missing', {
              params: { path: { episode_id: episodeId } },
              body: { ...body, idempotency_key: intents.current.keyFor(intent, body) },
            }),
          );
          count += receipt.panel_ids.length;
          intents.current.clear(intent);
        }
      } catch (error) {
        if (count) toast(t('classic.shelf.resumed', { count }));
        throw error;
      }
      return count;
    },
    onSuccess: (count) => toast(count ? t('classic.shelf.resumed', { count }) : t('board.noGaps')),
    onError: (error) => reportError(error),
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['jobs'] }),
        qc.invalidateQueries({ queryKey: keys.episode(episodeId) }),
      ]),
  });
}
