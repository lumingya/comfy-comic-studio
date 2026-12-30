import { useState } from 'react';

// Replacing srcDoc in a mounted iframe adds a browser Back step. Change only the frame's
// key when its document changes, keeping the surrounding controls and dialog mounted.
export function usePreviewRevision(html: string | undefined) {
  const [preview, setPreview] = useState({ html, revision: 0 });
  if (preview.html !== html) setPreview({ html, revision: preview.revision + 1 });
  return preview.revision;
}
