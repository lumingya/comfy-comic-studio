import { useCallback, useMemo, useState } from 'react';
import type { Panel } from '../../api/types';
import { captionText } from './caption';
import { variableUsage } from './PromptSurface';
import { isEmptyFrame, negativeOf, promptOf } from './storyboardPrompts';

export type FrameFilter = 'all' | 'empty' | 'variables';

const frameText = (panel: Panel) => [
  promptOf(panel),
  negativeOf(panel),
  captionText(panel.dialogues),
];

function matchesQuery(panel: Panel, query: string) {
  return (
    !query ||
    [panel.description, ...frameText(panel)].join('\n').toLocaleLowerCase().includes(query)
  );
}

function matchesType(panel: Panel, type: FrameFilter, empty: boolean) {
  if (type === 'empty') return empty;
  return type !== 'variables' || variableUsage(frameText(panel)).size > 0;
}

/** The rail, keyboard navigation and multi-selection share the same ordered results. */
export function useFrameFilter(panels: Panel[]) {
  const [frameQuery, setFrameQuery] = useState('');
  const [frameFilter, setFrameFilter] = useState<FrameFilter>('all');
  const query = frameQuery.trim().toLocaleLowerCase();
  const filtered = frameFilter !== 'all' || !!query;
  const matches = useMemo(() => {
    let filled = 0;
    const visible = panels.flatMap((panel, index) => {
      const empty = isEmptyFrame(panel);
      if (!empty) filled += 1;
      if (!matchesType(panel, frameFilter, empty) || !matchesQuery(panel, query)) return [];
      return [{ panel, index }];
    });
    return { visible, filled, ids: visible.map(({ panel }) => panel.id!) };
  }, [panels, frameFilter, query]);
  // Keep compatible filters when the creator explicitly opens a new frame.
  // Normal edits (such as filling in a blank) must not reset the search.
  const revealCreated = useCallback(
    (panel: Panel) => {
      if (!matchesQuery(panel, query)) setFrameQuery('');
      if (!matchesType(panel, frameFilter, isEmptyFrame(panel))) setFrameFilter('all');
    },
    [query, frameFilter],
  );
  return {
    ...matches,
    filtered,
    frameQuery,
    setFrameQuery,
    frameFilter,
    setFrameFilter,
    revealCreated,
  };
}
