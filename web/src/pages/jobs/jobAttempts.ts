import type { JobItem } from '../../api/types';

// A refreshed job can show a new attempt at the very same index.
export function attemptKey(item: JobItem) {
  return `${item.idx}:${item.epoch ?? `attempt-${item.attempts}`}`;
}

export function retrySelection(
  items: readonly { idx: number; epoch?: number | null; state: string }[],
): {
  indexes: number[];
  expected_epochs?: Record<number, number>;
  expected_state?: 'failed' | 'canceled';
} {
  const indexes = items.map((item) => item.idx);
  const epochs: Record<number, number> = {};
  for (const { idx, epoch } of items) {
    if (typeof epoch !== 'number') return { indexes };
    epochs[idx] = epoch;
  }
  const state = items[0]?.state;
  return {
    indexes,
    expected_epochs: epochs,
    expected_state:
      (state === 'failed' || state === 'canceled') && items.every((item) => item.state === state)
        ? state
        : undefined,
  };
}
