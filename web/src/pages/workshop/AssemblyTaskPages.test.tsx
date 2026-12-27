import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { series } from '../../test/fixtures';
import { renderWithProviders } from '../../test/utils';
import { AssemblyTaskPages } from './AssemblyTaskPages';
import type { Task } from './assemblyTasks';
import type { PageProgress } from './taskProgress';

import { productionEpisode } from './productionFixtures.testdata';

const episode = productionEpisode([], false);
const panels = Array.from({ length: 3 }, (_, i) => ({
  ...episode.panels[0],
  id: `p${i}`,
  order: i,
}));
const task: Task = {
  album: {
    ...series,
    status: 'draft',
    episode_count: 1,
    imported_episode_count: 0,
    panel_count: panels.length,
    adopted_count: 0,
    cover_auto: true,
    generating: false,
    synopsis: '',
  },
  episode: { ...episode, panels },
  jobs: [],
  recent: [],
  adopted: new Set(),
  state: 'standby',
  ready: true,
  position: 0,
  stopped: false,
};

function mount(pages: Map<string, PageProgress> = new Map()) {
  const onRerun = vi.fn();
  renderWithProviders(
    <AssemblyTaskPages
      task={task}
      panels={panels}
      pages={pages}
      openOnFailure
      rerunning={false}
      onRerun={onRerun}
    />,
  );
  return onRerun;
}

describe('AssemblyTaskPages', () => {
  it.each(['running', 'queued', 'paused', 'held', 'uncertain'] as const)(
    'does not submit a tail containing a %s panel',
    (state) => {
      const onRerun = mount(new Map([['p1', { state }]]));
      const tails = screen.getAllByRole('button', { name: i18n.t('ws.queue.runFrom') });
      const singles = screen.getAllByRole('button', { name: i18n.t('ws.queue.runOne') });

      expect(tails[0]).toBeDisabled();
      expect(tails[1]).toBeDisabled();
      fireEvent.click(tails[0]);
      expect(onRerun).not.toHaveBeenCalled();

      expect(singles[0]).toBeEnabled();
      expect(singles[1]).toBeDisabled();
      fireEvent.click(singles[0]);
      expect(onRerun).toHaveBeenCalledExactlyOnceWith(['p0']);

      // The last frame has no tail beyond itself.
      expect(tails).toHaveLength(2);
      expect(singles[2]).toBeEnabled();
      fireEvent.click(singles[2]);
      expect(onRerun).toHaveBeenLastCalledWith(['p2']);
    },
  );

  it('does not submit a locked panel, even as part of another tail', () => {
    const onRerun = vi.fn();
    const protectedPanels = panels.map((p, i) => ({ ...p, locked: i === 1 }));
    renderWithProviders(
      <AssemblyTaskPages
        task={task}
        panels={protectedPanels}
        pages={new Map()}
        openOnFailure
        rerunning={false}
        onRerun={onRerun}
      />,
    );
    const tails = screen.getAllByRole('button', { name: i18n.t('ws.queue.runFrom') });
    expect(tails).toHaveLength(1);
    expect(tails[0]).toHaveAccessibleDescription('2 幕');
    fireEvent.click(tails[0]);
    expect(onRerun).toHaveBeenCalledExactlyOnceWith(['p0', 'p2']);
  });

  it('does not offer a second single-frame action when the rest of the chapter is locked', () => {
    renderWithProviders(
      <AssemblyTaskPages
        task={task}
        panels={panels.map((p, i) => ({ ...p, locked: i > 0 }))}
        pages={new Map()}
        openOnFailure
        rerunning={false}
        onRerun={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: i18n.t('ws.queue.runFrom') })).toBeNull();
    expect(screen.getAllByRole('button', { name: i18n.t('ws.queue.runOne') })[0]).toBeEnabled();
  });

  it('submits the complete tail when its panels are idle', () => {
    const onRerun = mount();
    const tails = screen.getAllByRole('button', { name: i18n.t('ws.queue.runFrom') });

    expect(tails[0]).toBeEnabled();
    fireEvent.click(tails[0]);
    expect(onRerun).toHaveBeenCalledExactlyOnceWith(['p0', 'p1', 'p2']);

    fireEvent.click(tails[1]);
    expect(onRerun).toHaveBeenLastCalledWith(['p1', 'p2']);
  });
});
