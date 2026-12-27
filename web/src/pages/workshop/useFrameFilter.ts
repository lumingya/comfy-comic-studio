import { useMemo, useState } from 'react';
import type { Panel } from '../../api/types';
import { captionText } from './caption';
import { variableUsage } from './PromptSurface';
import { isEmptyFrame, negativeOf, promptOf } from './storyboardPrompts';

export type FrameFilter = 'all' | 'empty' | 'variables';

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
      if (frameFilter === 'empty' && !empty) return [];
      const prompt = promptOf(panel);
      const negative = negativeOf(panel);
      const caption = captionText(panel.dialogues);
      if (frameFilter === 'variables' && !variableUsage([prompt, negative, caption]).size)
        return [];
      if (query) {
        const text = [panel.description, prompt, negative, caption].join('\n').toLocaleLowerCase();
        if (!text.includes(query)) return [];
      }
      return [{ panel, index }];
    });
    return { visible, filled, ids: visible.map(({ panel }) => panel.id!) };
  }, [panels, frameFilter, query]);
  return { ...matches, filtered, frameQuery, setFrameQuery, frameFilter, setFrameFilter };
}
