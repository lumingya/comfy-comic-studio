import type { PanelRequest } from '../../api/jobs';
import i18n from '../../i18n';

/** The engine owns the absolute deadline. Show a date as well when it falls on another day. */
export function scheduledRetry(seconds?: number | null, now = new Date()) {
  if (!seconds) return;
  const at = new Date(seconds * 1000);
  if (!(at > now)) return;
  const time = at.toLocaleString(i18n.language, {
    dateStyle: at.toDateString() === now.toDateString() ? undefined : 'short',
    timeStyle: 'medium',
  });
  return {
    dateTime: at.toISOString(),
    label: i18n.t('jobs.retryAt', { time }),
    earliest: i18n.t('jobs.retryEarliest', { time }),
  };
}

export function waitingForReference(
  ids: readonly string[] | undefined,
  scenes: ReadonlyMap<string, number>,
  current: string,
) {
  if (!ids?.length) return;
  const numbers = ids
    .filter((id) => id !== current && scenes.has(id))
    .map((id) => scenes.get(id)!)
    .sort((a, b) => a - b);
  if (!numbers.length)
    return i18n.t(ids.includes(current) ? 'jobs.waitingStep' : 'jobs.waitingReference');
  if (numbers.length === 1) return i18n.t('jobs.waitingScene', { n: numbers[0] });
  return i18n.t('jobs.waitingScenes', {
    scenes: numbers.join(i18n.language.startsWith('zh') ? '、' : ', '),
  });
}

export function isWaiting(item: PanelRequest) {
  return (
    item.state === 'pending' &&
    !!(item.retryAfter || item.error?.message || item.waitingFor?.length)
  );
}
