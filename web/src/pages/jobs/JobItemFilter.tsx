import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { JobItem } from '../../api/types';

const groups = [
  'all',
  'savePending',
  'failed',
  'uncertain',
  'sent',
  'skipped',
  'canceled',
  'active',
  'complete',
] as const;
type Group = (typeof groups)[number];

function groupOf(item: JobItem): Group {
  if (item.save_status) return 'savePending';
  if (item.state === 'running' || item.state === 'pending') return 'active';
  if (item.state === 'canceled' && item.sent) return 'sent';
  return item.state;
}

export function JobItemFilter({
  items,
  children,
}: {
  items: JobItem[];
  children: (item: JobItem, parent?: number) => ReactNode;
}) {
  const { t } = useTranslation();
  const [choice, setChoice] = useState<Group>('all');
  const counts = new Map<Group, number>([['all', items.length]]);
  const unfinished = new Set<number>();
  for (const item of items) {
    const group = groupOf(item);
    counts.set(group, (counts.get(group) ?? 0) + 1);
    if (item.state !== 'complete') unfinished.add(item.idx);
  }
  // When the last visible failure gets retried, show the updated queue.
  const active = counts.has(choice) && counts.size > 2 ? choice : 'all';
  if (choice !== active) setChoice(active);
  return (
    <div>
      {counts.size > 2 && (
        <div role="group" aria-label={t('jobs.filterItems')} className="job-item-filter">
          {groups
            .filter((key) => counts.has(key))
            .map((key) => (
              <button
                key={key}
                type="button"
                aria-pressed={active === key}
                onClick={() => setChoice(key)}
              >
                {t(`jobs.categories.${key}`)}{' '}
                <span className={`count-${key}`}>{counts.get(key)}</span>
              </button>
            ))}
        </div>
      )}
      <table className="table">
        <thead>
          <tr>
            <th>#</th>
            <th>{t('jobs.item')}</th>
            <th>{t('jobs.state')}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => {
            if (active !== 'all' && groupOf(item) !== active) return null;
            const dependencies =
              item.state === 'pending'
                ? item.depends_on
                : item.error?.kind === 'dependency_blocked'
                  ? item.error.depends_on
                  : undefined;
            const parent = dependencies?.find((idx) => idx !== item.idx && unfinished.has(idx));
            return children(item, parent);
          })}
        </tbody>
      </table>
    </div>
  );
}
