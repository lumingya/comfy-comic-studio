import type { KeyboardEvent } from 'react';

/** Scroll only the inner list, leaving the drawer position and keyboard focus alone. */
export function revealLayout(cards: HTMLElement) {
  const current =
    cards.querySelector('button:focus') ?? cards.querySelector('[aria-pressed="true"]');
  if (!current || !cards.clientHeight) return;
  const view = cards.getBoundingClientRect();
  const card = current.getBoundingClientRect();
  const top = card.top - view.top - 3;
  const bottom = card.bottom - view.top + 3 - cards.clientHeight;
  if (top < 0 || card.height + 6 > cards.clientHeight) cards.scrollTop += Math.floor(top);
  else if (bottom > 0) cards.scrollTop += Math.ceil(bottom);
}

/** Fixed editions and ordinary templates can use different column counts. */
function adjacentRow(cards: HTMLButtonElement[], current: number, direction: number) {
  const frame = cards[current].getBoundingClientRect();
  const center = frame.left + frame.width / 2;
  let target = current;
  let row: number | undefined;
  let distance = Infinity;
  for (let i = current + direction; cards[i]; i += direction) {
    const rect = cards[i].getBoundingClientRect();
    if (Math.abs(rect.top - frame.top) < 1) continue;
    if (row !== undefined && Math.abs(row - rect.top) >= 1) break;
    row = rect.top;
    const gap = Math.abs(rect.left + rect.width / 2 - center);
    if (gap < distance) {
      distance = gap;
      target = i;
    }
  }
  return target;
}

/** Move keyboard focus without submitting a new preview on every arrow press. */
export function navigateTemplates(event: KeyboardEvent<HTMLDivElement>) {
  if (
    event.defaultPrevented ||
    event.nativeEvent.isComposing ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    event.shiftKey
  )
    return;
  if (!(event.target instanceof HTMLButtonElement)) return;
  const cards = Array.from(
    event.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'),
  );
  const current = cards.indexOf(event.target);
  if (current < 0) return;
  let next: number;
  switch (event.key) {
    case 'Home':
      next = 0;
      break;
    case 'End':
      next = cards.length - 1;
      break;
    case 'ArrowLeft':
    case 'ArrowRight':
      next = current + (event.key === 'ArrowRight' ? 1 : -1);
      break;
    case 'ArrowUp':
    case 'ArrowDown':
      next = adjacentRow(cards, current, event.key === 'ArrowDown' ? 1 : -1);
      break;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  cards[next]?.focus();
}
