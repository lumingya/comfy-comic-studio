import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { browserStorage } from '../../app/browserStorage';
import { toast } from '../../components/toast';
import type { PageProgress, ProductionEpisode } from './taskProgress';

const STORAGE_KEY = 'mio.workshop.seen-render-failures';
const LIMIT = 200;

/** Only dismiss failures with a usable image. A retry of any sibling changes the signature. */
export function retainedFailureKey(episode: ProductionEpisode, pages: Map<string, PageProgress>) {
  const retained = new Set<string>();
  for (const [id, page] of pages) {
    if (page.state !== 'failed') continue;
    if (!page.asset) return;
    retained.add(id);
  }
  if (!retained.size) return;
  const versions = episode.jobs.flatMap((job) =>
    job.items
      .filter(
        (item) =>
          item.state === 'failed' &&
          retained.has(item.panel_id) &&
          pages.get(item.panel_id)?.jobId === job.id,
      )
      .map((item) => JSON.stringify([job.id, item.idx, item.epoch])),
  );
  if (versions.length) return JSON.stringify([episode.id, ...versions.sort()]);
}

function readSeen(): string[] {
  try {
    const stored: unknown = JSON.parse(browserStorage.getItem(STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((s) => typeof s === 'string').slice(-LIMIT) : [];
  } catch {
    return [];
  }
}

/** A local notification preference. Never change the job, its history or any adopted take. */
export function useRetainedFailures() {
  const { t } = useTranslation();
  const [seen, setSeen] = useState(readSeen);
  const update = (key: string, hide: boolean) => {
    const next = readSeen().filter((s) => s !== key);
    if (hide) next.push(key);
    browserStorage.setItem(STORAGE_KEY, JSON.stringify(next.slice(-LIMIT)));
    setSeen((previous) => {
      const keep = previous.filter((s) => s !== key);
      return hide ? [...keep, key].slice(-LIMIT) : keep;
    });
  };
  const dismiss = (key: string) => {
    update(key, true);
    toast(t('ws.queue.fail.dismissed'), {
      action: { label: t('common.undo'), onClick: () => update(key, false) },
    });
  };
  return { seen, dismiss };
}
