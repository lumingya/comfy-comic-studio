import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch } from '../test/utils';
import { listEpisodeDirectory } from './episodeDirectory';

const route = 'GET /api/series/story/episodes';
afterEach(() => vi.unstubAllGlobals());
describe('complete episode directory', () => {
  it('uses the actual row count for offsets and reads each summary once', async () => {
    const pages = [[{ id: 'a' }, { id: 'b' }], [{ id: 'c' }], [{ id: 'd' }, { id: 'e' }]];
    const calls = mockFetch({ [route]: () => ({ items: pages.shift(), total: 5 }) });
    const result = await listEpisodeDirectory('story');
    expect(result.map((e) => e.id)).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(calls.map((c) => c.url.split('?')[1])).toEqual([
      'offset=0&limit=200',
      'offset=2&limit=200',
      'offset=3&limit=200',
    ]);
  });
  it.each([
    { items: [{ id: 'a' }], total: 2 },
    { items: [], total: 2 },
    { items: [{ id: 'b' }], total: 3 },
  ])('restarts after a concurrent directory change %j', async (changed) => {
    const pages = [
      { items: [{ id: 'a' }], total: 2 },
      changed,
      { items: [{ id: 'b' }, { id: 'c' }], total: 2 },
    ];
    const calls = mockFetch({ [route]: () => pages.shift() });
    expect(await listEpisodeDirectory('story')).toEqual([{ id: 'b' }, { id: 'c' }]);
    expect(calls[2].url).toContain('offset=0');
  });
  it('never returns a partial list for reordering when a page remains inconsistent', async () => {
    const calls = mockFetch({ [route]: { items: [{ id: 'a' }], total: 2 } });
    await expect(listEpisodeDirectory('story')).rejects.toThrow('分集目录发生变化');
    expect(calls).toHaveLength(4);
  });
  it('stops after the active source is closed', async () => {
    const controller = new AbortController();
    const calls = mockFetch({
      [route]: () => {
        controller.abort();
        return { items: [{ id: 'a' }], total: 2 };
      },
    });
    await expect(listEpisodeDirectory('story', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(calls).toHaveLength(1);
  });
});
