import { api, data } from '../../api/client';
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
      const receipt = data(
        await api.POST('/api/episodes/{episode_id}/render-missing', {
          params: { path: { episode_id: episodeId } },
          body: { ...body, idempotency_key: intents.keyFor(intent, body) },
        }),
      );
      const accepted = new Set(receipt.panel_ids);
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
