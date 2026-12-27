import type { Panel } from '../../api/types';
type Lines = Panel['dialogues'];
export function captionIndex(lines: Lines, query = '') {
  const needle = query.trim().toLocaleLowerCase();
  if (needle) {
    const match = lines.findIndex((line) => line.text.toLocaleLowerCase().includes(needle));
    if (match >= 0) return match;
  }
  return Math.max(
    0,
    lines.findIndex((line) => line.kind === 'narration'),
  );
}

export const captionText = (lines: Lines, at = captionIndex(lines)) => lines[at]?.text ?? '';
/** The field edits the line it displays; keep other speakers, kinds and bridge metadata intact. */
export function replaceCaption(lines: Lines, value: string, at = captionIndex(lines)): Lines {
  if (!lines.length)
    return value.trim()
      ? [{ text: value, kind: 'narration', bridge: false, speaker_id: null }]
      : [];
  return lines.flatMap((line, index) =>
    index !== at ? [line] : value.trim() ? [{ ...line, text: value }] : [],
  );
}
