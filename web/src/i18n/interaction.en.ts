import type { interactionZh } from './interaction';

export const interactionEn: Record<keyof typeof interactionZh, string> = {
  contextStale: 'Work or selection changed. Reopen the action.',
  saveFailedStay: 'Save failed. Your input is retained; retry or cancel leaving.',
  expiryRange: 'Use a whole number from 0 to 36500 days; 0 or blank means no expiry.',
  selected: '{{count}} items selected',
  list: 'Item list',
  cancelTasks: 'Cancel the {{count}} selected tasks?',
  copyFailed: 'Clipboard access is unavailable. Select the text and copy it manually.',
};
