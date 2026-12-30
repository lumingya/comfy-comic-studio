import { browserStorage } from '../../app/browserStorage';
import type { AlbumControl, AlbumInitialView, AlbumPresentation } from '../../api/open';
import type { NativeLayout } from './readingStage';

const LOOK_KEY = 'mio.reader.look';

/** The same author declaration governs the drawer, previews and export requests. */
export function exportControls(template?: AlbumPresentation) {
  const edition = template?.edition;
  const allows = (field: AlbumControl) => template?.controls?.includes(field) ?? true;
  // Fixed pages display optional text only in the single-image viewer.
  const text = !edition || edition.actions.includes('zoom');
  return {
    captions: text && allows('captions'),
    prompts: text && allows('prompts'),
    signature: !edition && allows('signature'),
    theme_color: !edition && allows('theme_color'),
    border: !edition && allows('border'),
    initial_view:
      !edition && !template?.reader && template?.controls?.includes('initial_view') === true,
  };
}

export function initialView(layout?: NativeLayout): AlbumInitialView {
  return layout === 'gallery' ? 'single' : layout === 'spread' ? 'double' : 'template';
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
