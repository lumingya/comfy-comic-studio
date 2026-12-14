import { browserStorage } from '../../app/browserStorage';
import type { Edition } from '../../api/edition';

const LOOK_KEY = 'mio.reader.look';

/** Page layouts display optional text only in the single-image viewer. */
export function showsImageText(edition?: Edition | null) {
  return !edition || edition.actions.includes('zoom');
}

/** The ID follows the work. Layout and permissions always come from the current catalog. */
export function readLook(seriesId: string | undefined) {
  return (
    (seriesId && browserStorage.getItem(`${LOOK_KEY}.${seriesId}`)) ||
    browserStorage.getItem(LOOK_KEY)
  );
}

export function saveLook(seriesId: string | undefined, id: string) {
  if (seriesId) browserStorage.setItem(`${LOOK_KEY}.${seriesId}`, id);
}

export function replaceMissingLook(
  seriesId: string | undefined,
  removed: string,
  fallback: string,
) {
  saveLook(seriesId, fallback);
  if (browserStorage.getItem(LOOK_KEY) === removed) browserStorage.setItem(LOOK_KEY, fallback);
}
