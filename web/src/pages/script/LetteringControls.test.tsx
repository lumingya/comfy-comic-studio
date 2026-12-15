import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { episode, series, take } from '../../test/fixtures';
import { EpisodeDrafts } from '../../app/episodeDrafts';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { DrawingChanges, LetteringControls } from './LetteringControls';
import { changedReferencePanels } from './lettering';
import { PromptPreview } from './parts';

afterEach(() => vi.unstubAllGlobals());

describe('lettering controls', () => {
  it('saves a pending draft before patching the episode and keeps panel overrides independent', async () => {
    const beforeChange = vi.fn().mockResolvedValue(undefined);
    const drafts = new EpisodeDrafts();
    drafts.sync({ ...episode, revision: 7 });
    const onChange = vi.fn();
    const calls = mockFetch({
      'PATCH /api/episodes/ep_1': { ...episode, revision: 8, lettering_mode: 'local' },
    });
    renderWithProviders(
      <LetteringControls
        episode={{ ...episode, lettering_mode: 'auto' }}
        panel={{ ...episode.panels[0], lettering_mode: 'model' }}
        beforeChange={beforeChange}
        onSaving={vi.fn()}
        drafts={drafts}
        onChange={onChange}
      />,
    );
    const panel = screen.getByRole('combobox', { name: '本幕排字方式' });
    const whole = screen.getByRole('combobox', { name: '整话排字方式' });
    expect(panel).toHaveValue('model');
    expect(whole).toHaveValue('auto');
    fireEvent.change(whole, { target: { value: 'local' } });
    await waitFor(() => expect(whole).toBeEnabled());
    const next = vi.fn().mockResolvedValue({ ...episode, revision: 9 });
    await drafts.write(7, next);
    expect(next).toHaveBeenCalledWith(8);
    expect(beforeChange).toHaveBeenCalledOnce();
    expect(calls[0].body).toEqual({ revision: 7, lettering_mode: 'local' });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.change(panel, { target: { value: 'inherit' } });
    expect(onChange).toHaveBeenCalledWith(null);
    expect(calls).toHaveLength(1);
  });

  it('does not change the episode after a failed draft save', async () => {
    const calls = mockFetch({});
    const drafts = new EpisodeDrafts();
    renderWithProviders(
      <LetteringControls
        episode={{ ...episode, lettering_mode: 'model' }}
        panel={episode.panels[0]}
        beforeChange={async () => {
          throw new Error('save failed');
        }}
        onSaving={vi.fn()}
        drafts={drafts}
        onChange={vi.fn()}
      />,
    );
    const whole = screen.getByRole('combobox', { name: '整话排字方式' });
    fireEvent.change(whole, { target: { value: 'local' } });
    await waitFor(() => expect(whole).toBeEnabled());
    expect(whole).toHaveValue('model');
    expect(calls).toHaveLength(0);
  });

  it('shows the active natural-language prompt and its lettering mode, keeping tags collapsed', async () => {
    const common = {
      negative: '',
      raw: false,
      width: 1024,
      height: 1536,
      loras: [],
      unresolved: [],
      lettering_mode: 'model',
      lettering_texts: ['今天下雨吗？'],
    };
    mockFetch({
      'GET /api/episodes/ep_1/panels/p0/prompt': {
        dialect: 'natural',
        natural: { ...common, positive: '画上对白「今天下雨吗？」' },
        tags: { ...common, positive: 'rain, dialogue' },
        references: [],
      },
    });
    renderWithProviders(<PromptPreview episode={episode} series={series} panelId="p0" />);
    expect(await screen.findByText('画上对白「今天下雨吗？」')).toBeVisible();
    expect(screen.getByText('模型绘字')).toBeVisible();
    expect(screen.getByText('rain, dialogue')).not.toBeVisible();
  });

  it('compares the adopted model drawing with expanded lines only when that panel is open', async () => {
    const ep = structuredClone(episode);
    ep.takes[0].parameter_snapshot = { lettering_mode: 'model', lettering_texts: ['明天来。'] };
    const calls = mockFetch({
      'GET /api/episodes/ep_1/panels/p0/prompt': {
        tags: { lettering_mode: 'local', lettering_texts: ['今天来。'] },
      },
    });
    const view = renderWithProviders(<DrawingChanges episode={ep} panelId="p1" />);
    expect(calls).toHaveLength(0);
    view.rerender(<DrawingChanges episode={ep} panelId="p0" />);
    expect(await screen.findByText('明天来。')).toBeVisible();
    expect(screen.getByText('今天来。')).toBeVisible();
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe('GET');
    view.rerender(<DrawingChanges episode={ep} panelId="p1" />);
    expect(screen.queryByText('明天来。')).toBeNull();
  });
});

describe('adopted reference changes', () => {
  it('marks only direct dependants, propagating after the intermediate image actually changes', () => {
    const ep = structuredClone(episode);
    ep.panels = Array.from({ length: 7 }, (_, i) => ({
      ...episode.panels[0],
      id: `panel${i + 1}`,
      order: i * 10,
    }));
    const a = take('a', 'panel1', 'adopted');
    const b = take('b', 'panel4', 'adopted');
    const c = take('c', 'panel7', 'adopted');
    b.parameter_snapshot = { refs: [{ owner: 'panel:panel1', asset_id: 'asset_old' }] };
    c.parameter_snapshot = { refs: [{ owner: 'panel:panel4', asset_id: b.asset_id }] };
    ep.takes = [a, b, c, take('new_candidate', 'panel4', 'candidate')];
    expect(changedReferencePanels(ep)).toEqual(new Map([['panel4', [1]]]));
    b.asset_id = 'new_reference';
    b.parameter_snapshot = { refs: [{ owner: 'panel:panel1', asset_id: a.asset_id }] };
    expect(changedReferencePanels(ep)).toEqual(new Map([['panel7', [4]]]));
    ep.panels = ep.panels.filter((p) => p.id !== 'panel4');
    expect(changedReferencePanels(ep)).toEqual(new Map([['panel7', [0]]]));
  });
});
