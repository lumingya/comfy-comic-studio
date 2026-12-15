import { QueryClient } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import type { useCreateEpisode } from '../../api/series';
import { promptText } from '../../components/confirm';
import { episode } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import { pickJsonFiles, storyboardFromFile, storyboardToFile } from './files';
import { createStoryboard, importStoryboards } from './storyActions';

vi.mock('../../components/confirm', () => ({ promptText: vi.fn() }));
vi.mock('./files', async (original) => ({
  ...(await original<typeof import('./files')>()),
  pickJsonFiles: vi.fn(),
}));
afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('workshop storyboard JSON', () => {
  it('keeps panel references in reading order, resolves local control images and omits takes', () => {
    const board = structuredClone(episode);
    board.lettering_mode = 'local';
    board.panels[0].controls = [
      { source: 'take', kind: 'pose', take_id: 't2', asset_id: null, strength: 0.5 },
    ];
    board.panels[0].order = 3;
    board.panels[1].order = 9;
    board.panels[1].overrides.raw_prompt = 'refer_image(p0)';
    board.panels[1].references = [
      {
        panel_id: 'p0',
        asset_id: '',
        role: 'reference',
        label: '',
        outfit: null,
        expression: null,
      },
    ];
    board.panels.reverse();
    const before = structuredClone(board);
    const file = storyboardToFile(board);
    expect(file).not.toHaveProperty('takes');
    expect(file).not.toHaveProperty('id');
    const parsed = storyboardFromFile(JSON.parse(JSON.stringify(file)));
    expect(parsed.lettering_mode).toBe('local');
    expect(parsed.panels).toMatchObject([
      {
        id: 'p0',
        order: 0,
        controls: [{ source: 'asset', asset_id: 'asset_t2', take_id: null, strength: 0.5 }],
      },
      {
        id: 'p1',
        order: 1,
        overrides: { raw_prompt: 'refer_image(p0)' },
        references: [{ panel_id: 'p0' }],
      },
    ]);
    expect(board).toEqual(before);
  });

  it('identifies a missing control-image source before starting a download', () => {
    const board = structuredClone(episode);
    board.panels[1].controls = [
      { source: 'take', kind: 'canny', take_id: 'gone', asset_id: null, strength: 0.8 },
    ];
    expect(() => storyboardToFile(board)).toThrow('第 2 幕');
  });

  it('creates the first editable frame together with the storyboard and honours cancellation', async () => {
    const mutateAsync = vi.fn().mockResolvedValue(episode);
    const create = { mutateAsync } as unknown as ReturnType<typeof useCreateEpisode>;
    const t = (key: string) => (key === 'ws.story.frameN' ? '第一幕' : key);
    vi.mocked(promptText).mockResolvedValueOnce(null).mockResolvedValueOnce('午后');
    await expect(createStoryboard(create, t)).resolves.toBeNull();
    await expect(createStoryboard(create, t)).resolves.toEqual(episode);
    expect(mutateAsync).toHaveBeenCalledExactlyOnceWith({
      title: '午后',
      panels: [{ description: '第一幕', overrides: { raw_prompt: '' } }],
    });
  });

  it('submits all documents together, refreshes once and opens the last saved item', async () => {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const calls = mockFetch({
      'POST /api/series/kit/episodes/import': { episode_ids: ['one', 'two'] },
    });
    vi.mocked(pickJsonFiles).mockResolvedValueOnce([
      { title: '一', frames: [{ name: '开始', prompt: 'street corner' }] },
      { title: '二', lettering_mode: 'model', panels: [{ id: 'a', description: 'after rain' }] },
    ]);
    await expect(importStoryboards(qc, 'kit')).resolves.toEqual({ last: 'two', count: 2 });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      episodes: [
        {
          title: '一',
          panels: [{ description: '开始', overrides: { raw_prompt: 'street corner' } }],
        },
        { title: '二', lettering_mode: 'model', panels: [{ id: 'a', description: 'after rain' }] },
      ],
    });
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({ queryKey: keys.episodesOf('kit') });
  });

  it('never creates a partial batch on cancel, malformed original frames, or server rejection', async () => {
    const qc = new QueryClient();
    const invalidate = vi.spyOn(qc, 'invalidateQueries');
    const calls = mockFetch({
      'POST /api/series/kit/episodes/import': Response.json(
        { detail: '第 2 份引用丢失' },
        { status: 409 },
      ),
    });
    const doc = { title: '一', panels: [] };
    vi.mocked(pickJsonFiles)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([doc, { title: '二', frames: [{}, null] }])
      .mockResolvedValueOnce([doc, doc]);
    await expect(importStoryboards(qc, 'kit')).resolves.toEqual({ last: '', count: 0 });
    await expect(importStoryboards(qc, 'kit')).rejects.toThrow(/第 2 份.*第 2 幕/);
    expect(calls).toHaveLength(0);
    await expect(importStoryboards(qc, 'kit')).rejects.toThrow('第 2 份引用丢失');
    expect(calls).toHaveLength(1);
    expect(invalidate).not.toHaveBeenCalled();
  });
});
