import { browserStorage } from '../../app/browserStorage';

interface EditorPosition {
  episodeId: string;
  panelId: string | null;
}

const positionKey = (seriesId: string) => `mio.lastEditor.${seriesId}`;

/** Studio navigation is local to this browser. Reading another chapter never moves the editor. */
export function rememberEditor(seriesId: string, episodeId: string, panelId: string | null) {
  browserStorage.setItem(positionKey(seriesId), JSON.stringify({ episodeId, panelId }));
}

export function editorPosition(seriesId: string): EditorPosition | null {
  try {
    const value = JSON.parse(browserStorage.getItem(positionKey(seriesId)) ?? 'null');
    if (
      typeof value?.episodeId === 'string' &&
      value.episodeId &&
      (value.panelId === null || typeof value.panelId === 'string')
    )
      return { episodeId: value.episodeId, panelId: value.panelId };
  } catch {
    // A damaged browser preference should never block opening the work.
  }
  return null;
}

export function editorPanel(
  seriesId: string,
  episodeId: string,
  requestedId: string | null,
  panelIds: string[],
) {
  const position = editorPosition(seriesId);
  const candidate = requestedId ?? (position?.episodeId === episodeId ? position.panelId : null);
  return candidate && panelIds.includes(candidate) ? candidate : (panelIds[0] ?? null);
}
