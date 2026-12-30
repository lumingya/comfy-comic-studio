import { assetUrl } from '../../api/client';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { copyText } from '../../app/clipboard';
import { flushEditors } from '../../app/useAutoDraft';
import { episode } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { CheckpointDialog } from './CheckpointDialog';

vi.mock('../../app/clipboard', () => ({ copyText: vi.fn() }));
vi.mock('../../app/useAutoDraft', () => ({ flushEditors: vi.fn() }));
beforeEach(() => {
  vi.mocked(copyText).mockReset().mockResolvedValue(undefined);
  vi.mocked(flushEditors).mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

const base = '/api/episodes/ep_1/panel-deletions';
const restore = 'POST /api/episodes/ep_1/panels/undo-delete';
const history = [
  { deletion_revision: 12, count: 2, deleted_at: '2026-12-14T19:00:00Z' },
  { deletion_revision: 9, count: 1, deleted_at: '2026-12-14T18:30:00Z' },
];
const panel = {
  id: 'p3',
  position: 4,
  description: '信箱前',
  dialogues: ['下雨了。', '一起走吧。'],
  prompt: '{角色} 打着伞',
  negative: '雾',
  lettering_count: 2,
  asset_id: 'art',
};
const preview = {
  deletion_revision: 12,
  current_revision: 15,
  conflict: null,
  panels: [
    panel,
    {
      ...panel,
      id: 'p9',
      position: 10,
      description: '尾声',
      dialogues: [],
      prompt: '',
      negative: '',
      asset_id: null,
      lettering_count: 0,
    },
  ],
};

function mount(extra: Record<string, unknown> = {}, storyboard = false) {
  const calls = mockFetch({
    'GET /api/series/ser_1/checkpoints': [],
    [`GET ${base}`]: history,
    [`GET ${base}/12`]: preview,
    [`GET ${base}/9`]: {
      ...preview,
      deletion_revision: 9,
      panels: [{ ...panel, id: 'p2', position: 3, description: '旧稿' }],
    },
    ...extra,
  });
  const close = vi.fn();
  renderWithProviders(
    <CheckpointDialog
      seriesId="ser_1"
      onClose={close}
      episodeId={storyboard ? undefined : 'ep_1'}
      storyboard={storyboard ? { id: 'ep_1', title: '纸船分镜' } : undefined}
    />,
  );
  return { calls, close };
}
const open = async () => {
  await userEvent.click(screen.getByRole('button', { name: '最近删除' }));
  return screen.findByRole('button', { name: '恢复这组分镜' });
};

it('loads only the selected deletion, copies authored text and keeps an unsaved checkpoint name', async () => {
  const { calls } = mount();
  await userEvent.type(screen.getByLabelText('存档名称'), '初稿');
  expect(calls.map((c) => c.url)).toEqual(['/api/series/ser_1/checkpoints?episode_id=ep_1']);
  await open();
  expect(await screen.findByText('原第 4 幕')).toBeVisible();
  expect(screen.getByText('原第 10 幕')).toBeVisible();
  expect(screen.getByText('2 个文字图层')).toBeVisible();
  expect(screen.getByRole('img', { name: '这版的采用图' })).toHaveAttribute(
    'src',
    assetUrl('art', 256),
  );
  expect(calls.some((c) => c.url.endsWith('/9'))).toBe(false);
  await userEvent.click(screen.getByRole('button', { name: '复制原第 4 幕的文字' }));
  expect(copyText).toHaveBeenCalledWith('信箱前\n{角色} 打着伞\n雾\n下雨了。\n一起走吧。');
  expect(screen.getByText('已复制')).toBeVisible();
  fireEvent.change(screen.getByLabelText('删除记录'), { target: { value: '9' } });
  expect(await screen.findByText('旧稿')).toBeVisible();
  expect(screen.queryByText('尾声')).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: '存档' }));
  expect(screen.getByLabelText('存档名称')).toHaveValue('初稿');
  expect(calls.every((c) => c.method === 'GET')).toBe(true);
});

it('scopes workshop deletions to the active storyboard while keeping the library checkpoint scope', async () => {
  const { calls } = mount({ [`GET ${base}`]: [] }, true);
  await userEvent.click(screen.getByRole('button', { name: '最近删除' }));
  expect(await screen.findByText('没有可找回的分镜。')).toBeVisible();
  expect(screen.getByText('纸船分镜')).toBeVisible();
  expect(calls.map((c) => c.url)).toEqual(['/api/series/ser_1/checkpoints', base]);
});

it('shows the original prompt on layout conflict and reports clipboard failure without restoring', async () => {
  vi.mocked(copyText).mockRejectedValue(new Error('手动选择文字'));
  const { calls } = mount({ [`GET ${base}/12`]: { ...preview, conflict: '已重新排版' } });
  const button = await open();
  expect(await screen.findByRole('alert')).toHaveTextContent('已重新排版');
  expect(button).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: '复制原第 4 幕的文字' }));
  expect(await screen.findByText(/手动选择文字/)).toBeVisible();
  expect(screen.getByText('{角色} 打着伞')).toBeVisible();
  expect(screen.queryByText('已复制')).toBeNull();
  expect(calls.every((c) => c.method === 'GET')).toBe(true);
});

it('requires the reviewed revision, prevents repeat submissions and removes the recovered entry', async () => {
  let finish!: (value: unknown) => void;
  let done = false;
  const { calls, close } = mount({
    [`GET ${base}`]: () => (done ? [] : history),
    [restore]: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  const button = await open();
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.dblClick(button);
  expect(flushEditors).toHaveBeenCalledOnce();
  await waitFor(() => expect(finish).toBeDefined());
  expect(calls.filter((c) => c.method === 'POST').map((c) => c.body)).toEqual([
    {
      deletion_revision: 12,
      expected_revision: 15,
      panel_ids: ['p3', 'p9'],
    },
  ]);
  expect(screen.getByRole('button', { name: '存档' })).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  done = true;
  await act(async () => finish({ ...episode, revision: 16 }));
  expect(await screen.findByText('已将 2 幕放回原位。')).toBeVisible();
  await waitFor(() => expect(screen.queryByText('尾声')).toBeNull());
  expect(screen.queryByRole('button', { name: '恢复这组分镜' })).toBeNull();
});

it('waits for an explicit choice before presenting the next group to restore', async () => {
  let done = false;
  const { calls } = mount({
    [`GET ${base}`]: () => (done ? history.slice(1) : history),
    [restore]: () => {
      done = true;
      return { ...episode, revision: 16 };
    },
  });
  const button = await open();
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.dblClick(button);
  const next = await screen.findByRole('button', { name: '查看其余删除记录' });
  expect(screen.queryByRole('button', { name: '恢复这组分镜' })).toBeNull();
  expect(calls.some((c) => c.url.endsWith('/9'))).toBe(false);
  await userEvent.click(next);
  expect(await screen.findByText('旧稿')).toBeVisible();
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
});

it('requires a fresh preview after conflict and will not submit if draft saving fails', async () => {
  const { calls } = mount({ [restore]: () => Response.json({ detail: 'stale' }, { status: 409 }) });
  const button = await open();
  await waitFor(() => expect(button).toBeEnabled());
  await userEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('刷新预览');
  expect(button).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: '刷新预览' }));
  await waitFor(() => expect(button).toBeEnabled());
  vi.mocked(flushEditors).mockRejectedValueOnce(new Error('草稿未保存'));
  await userEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('草稿未保存');
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  expect(calls.filter((c) => c.url === base + '/12')).toHaveLength(2);
});
