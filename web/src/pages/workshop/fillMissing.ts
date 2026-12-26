import { api, data } from '../../api/client';
import { trackSubmission } from '../../api/renderReceipts';
import i18n from '../../i18n';
import type { AssemblyIntents } from './assemblyIntent';

const BATCH_SIZE = 512;

export interface FillReceipt {
  queued: number;
  skipped: string[];
  failure?: { error: unknown; batch: string[]; remaining: number };
}

/** Keep the original selection. Even the last blank frame can acquire an image before dispatch. */
export async function fillMissing(
  intents: AssemblyIntents,
  seriesId: string,
  episodeId: string,
  ids: string[],
  candidates: 'configured' | 'one',
  panels?: readonly { id: string; order: number }[],
): Promise<FillReceipt> {
  const result: FillReceipt = { queued: 0, skipped: [] };
  for (let offset = 0; offset < ids.length; offset += BATCH_SIZE) {
    const batch = ids.slice(offset, offset + BATCH_SIZE);
    const intent = `${episodeId}:${offset}`;
    const body = {
      series_id: seriesId,
      panel_ids: batch,
      // The shelf requests one image. The studio honors each frame's settings.
      ...(candidates === 'configured' ? { candidates: null } : {}),
    };
    try {
      const key = intents.keyFor(intent, body);
      const accepted = await trackSubmission(
        { operation: 'render-missing', episodeId, key, ids: batch },
        panels,
        async () => {
          const receipt = data(
            await api.POST('/api/episodes/{episode_id}/render-missing', {
              params: { path: { episode_id: episodeId } },
              body: { ...body, idempotency_key: key },
            }),
          );
          if (
            !Array.isArray(receipt?.panel_ids) ||
            receipt.panel_ids.some((id) => !batch.includes(id)) ||
            (receipt.panel_ids.length
              ? typeof receipt.job_id !== 'string' || !receipt.job_id.trim()
              : receipt.job_id !== null)
          )
            throw new Error(i18n.t('ws.queue.receipt.interrupted'));
          return new Set(receipt.panel_ids);
        },
      );
      result.queued += accepted.size;
      result.skipped.push(...batch.filter((id) => !accepted.has(id)));
      intents.clear(intent);
    } catch (error) {
      // A lost receipt may still mean a live job. Keep the key for an explicit retry.
      result.failure = { error, batch, remaining: ids.length - offset - batch.length };
      break;
    }
  }
  return result;
}
