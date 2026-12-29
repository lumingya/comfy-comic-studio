import type { TFunction } from 'i18next';
import type { Task } from './assemblyTasks';

export function taskStartLabel(t: TFunction, task: Task, missingCount: number) {
  return task.episode && missingCount > 0 && missingCount < task.episode.panels.length
    ? t('ws.queue.startRemaining', { count: missingCount })
    : t('ws.queue.start');
}
