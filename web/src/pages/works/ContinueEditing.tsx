import { useQueryClient } from '@tanstack/react-query';
import { Pencil } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { episodePageQuery, episodeQuery } from '../../api/series';
import { toastError } from '../../components/toast';
import { editorPosition } from '../script/editorPosition';

/** Resolve on click, so a shelf with hundreds of books needs no additional requests. */
export function ContinueEditing({ seriesId, compact }: { seriesId: string; compact?: boolean }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const open = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const last = editorPosition(seriesId);
      if (last) {
        try {
          // Verify ownership and liveness even if this episode is beyond the first page.
          const episode = await qc.fetchQuery({
            ...episodeQuery(last.episodeId),
            staleTime: 0,
            retry: false,
          });
          if (episode.series_id === seriesId) {
            const panel = episode.panels.find((p) => p.id === last.panelId);
            const search = panel ? `?panel=${encodeURIComponent(panel.id)}` : '';
            navigate(`/workshop/assembly/${encodeURIComponent(episode.id)}/script${search}`);
            return;
          }
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 404)) throw error;
        }
      }
      const page = await qc.fetchQuery({ ...episodePageQuery(seriesId), staleTime: 0 });
      const first = page.items[0];
      navigate(
        first
          ? `/workshop/assembly/${encodeURIComponent(first.id)}/script`
          : `/series/${encodeURIComponent(seriesId)}/episodes`,
      );
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      className={compact ? 'btn ghost icon sm' : 'btn ghost sm'}
      title={t('recovery.continueEditing')}
      aria-label={t('recovery.continueEditing')}
      disabled={busy}
      onClick={() => void open()}
    >
      <Pencil size={14} />
      {compact ? null : t('recovery.continueEditing')}
    </button>
  );
}
