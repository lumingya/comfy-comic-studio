import { expect, it } from 'vitest';
import i18n from '../../i18n';
import { scheduledRetry, waitingForReference } from './renderWait';

it('uses the local day and omits invalid or elapsed deadlines', () => {
  const today = new Date(2027, 0, 3, 20, 4);
  const later = new Date(2027, 0, 3, 23, 59);
  const tomorrow = new Date(2027, 0, 4, 0, 0, 5);
  const retry = (date: Date) => scheduledRetry(date.getTime() / 1000, today);
  expect(retry(later)?.label).toContain(
    later.toLocaleString(i18n.language, { timeStyle: 'medium' }),
  );
  expect(retry(tomorrow)?.label).toContain(
    tomorrow.toLocaleString(i18n.language, { dateStyle: 'short', timeStyle: 'medium' }),
  );
  expect(retry(later)?.earliest).toBe(
    '最早 ' + later.toLocaleString(i18n.language, { timeStyle: 'medium' }),
  );
  expect(retry(today)).toBeUndefined();
  expect(scheduledRetry(Infinity, today)).toBeUndefined();
});

it('maps reference ids to the actual scene order without exposing missing ids', () => {
  const scenes = new Map([
    ['z', 6],
    ['y', 2],
    ['x', 3],
  ]);
  expect(waitingForReference(['z', 'y'], scenes, 'x')).toBe('等待第 2、6 幕的参考图');
  expect(waitingForReference(['gone'], scenes, 'x')).toBe('等待参考图');
  expect(waitingForReference(['x'], scenes, 'x')).toBe('等待本幕上一步完成');
  expect(waitingForReference([], scenes, 'x')).toBeUndefined();
});
