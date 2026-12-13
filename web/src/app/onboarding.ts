import type { SeriesCard } from '../api/types';
import { browserStorage } from './browserStorage';

const DISMISSED_KEY = 'mio.quick-start.dismissed';
const INITIALIZED_KEY = 'mio.quick-start.initialized';
const READER_KEY = 'mio.quick-start.reader';

// Stable IDs from the two bundled albums. Other legacy imports also use the series_album_ prefix.
const SAMPLE_IDS = ['series_album_edition_rain_letter', 'series_album_edition_letter'];

export function isSampleAlbum(id: string) {
  return SAMPLE_IDS.includes(id);
}

export function quickStartBook(books: readonly SeriesCard[]) {
  for (const id of SAMPLE_IDS) {
    const sample = books.find((book) => book.id === id && book.adopted_count > 0);
    if (sample) return sample;
  }
  return books.find((book) => book.adopted_count > 0);
}

// Keep sample progress when a creator goes on to read other books.
function readerKey(id: string) {
  return isSampleAlbum(id) ? `${READER_KEY}.${id}` : READER_KEY;
}

export function hasOpenedBook(id: string) {
  return browserStorage.getItem(readerKey(id)) === id;
}

export function rememberOpenedBook(id: string) {
  browserStorage.setItem(readerKey(id), id);
}

/** Treat saved UI preferences without an onboarding marker as an existing workspace. */
export function quickStartDismissed(): boolean {
  try {
    const saved = localStorage.getItem(DISMISSED_KEY);
    if (saved !== null) return saved === 'yes';
    const wasInitialized = localStorage.getItem(INITIALIZED_KEY) === 'yes';
    if (wasInitialized) return false;
    const existingWorkspace = localStorage.getItem('mio.ui') !== null;
    localStorage.setItem(INITIALIZED_KEY, 'yes');
    if (existingWorkspace) localStorage.setItem(DISMISSED_KEY, 'yes');
    return existingWorkspace;
  } catch {
    return false;
  }
}

export function setQuickStartDismissed(dismissed: boolean) {
  try {
    localStorage.setItem(DISMISSED_KEY, dismissed ? 'yes' : 'no');
  } catch {
    // Private browsing can disable storage; the guide still works for this visit.
  }
}
