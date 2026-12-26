import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { keys } from '../../api/keys';
import { toast } from '../../components/toast';
import { useRetryError } from '../jobs/jobControls';
import { AssemblyIntents } from '../workshop/assemblyIntent';
import { fillMissing } from '../workshop/fillMissing';

/** Filling gaps must stay conditional even if only one panel is selected. */
export function useFillPanels(
  seriesId: string,
  episodeId: string,
  panels: readonly { id: string; order: number }[],
) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const intents = useRef(new AssemblyIntents());
  const reportError = useRetryError();
  return useMutation({
    retry: false,
    mutationFn: async (ids: string[]) => {
      const { queued, failure } = await fillMissing(
        intents.current,
        seriesId,
        episodeId,
        ids,
        'configured',
        panels,
      );
      if (failure) {
        if (queued) toast(t('classic.shelf.resumed', { count: queued }));
        throw failure.error;
      }
      return queued;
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
