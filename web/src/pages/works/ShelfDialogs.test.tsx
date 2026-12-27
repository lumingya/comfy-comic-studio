import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { SeriesCard } from '../../api/types';
import { useToasts } from '../../components/toast';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { RenameBooks } from './ShelfDialogs';

const books = ['copy', 'original'].map<SeriesCard>((id, i) => ({
  ...(series as unknown as SeriesCard),
  id,
  title: '同名画册',
  episode_count: 1,
  imported_episode_count: i === 0 ? 1 : 0,
}));
afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.setState({ items: [] });
});

function interruptedRename() {
  let fail = true;
  const calls = mockFetch({
    'PATCH /api/series/copy': (body: unknown) => ({ ...books[0], ...(body as object) }),
    'PATCH /api/series/original': (body: unknown) => {
      if (fail) {
        fail = false;
        return new Response(JSON.stringify({ detail: '稍后重试' }), { status: 503 });
      }
      return { ...books[1], ...(body as object) };
    },
  });
  const close = vi.fn();
  renderWithProviders(<RenameBooks books={books} open onOpenChange={close} />);
  const copy = screen.getByRole('textbox', { name: '画册 1 · HTML 回导' });
  const original = screen.getByRole('textbox', { name: '画册 2' });
  const save = screen.getByRole('button', { name: '保存名称' });
  fireEvent.change(copy, { target: { value: '回导本' } });
  fireEvent.change(original, { target: { value: '创作稿' } });
  fireEvent.click(save);
  return {
    patches: () => calls.filter((c) => c.method === 'PATCH').map((c) => [c.url, c.body]),
    copy,
    original,
    save,
    close,
  };
}

it('keeps drafts on a partial failure and retries just the unconfirmed title', async () => {
  const { patches, copy, original, save, close } = interruptedRename();
  expect(save).toBeDisabled();
  expect(copy).toHaveAttribute('readonly');
  expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
  fireEvent.keyDown(original, { key: 'Escape' });
  expect(await screen.findByText('画册 2 · 保存失败')).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
  expect(original).toHaveFocus();
  expect(original).toHaveValue('创作稿');
  expect(copy).toHaveValue('回导本');
  expect(copy).toHaveAccessibleName('画册 1 · HTML 回导 · 已保存');
  expect(copy).not.toHaveAttribute('readonly');
  fireEvent.click(save);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(patches()).toEqual([
    ['/api/series/copy', { title: '回导本' }],
    ['/api/series/original', { title: '创作稿' }],
    ['/api/series/original', { title: '创作稿' }],
  ]);
  expect(useToasts.getState().items.at(-1)?.text).toBe('已重命名 2 本画册');
});

it('lets a user put the first book back to its old name after the next request fails', async () => {
  const { patches, copy, original, save, close } = interruptedRename();
  await screen.findByText('画册 2 · 保存失败');
  fireEvent.change(copy, { target: { value: '同名画册' } });
  fireEvent.change(original, { target: { value: ' 原稿修订 ' } });
  expect(copy).toHaveAccessibleName('画册 1 · HTML 回导');
  expect(original).toHaveAccessibleName('画册 2');
  fireEvent.click(save);
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
  expect(patches().slice(2)).toEqual([
    ['/api/series/copy', { title: '同名画册' }],
    ['/api/series/original', { title: '原稿修订' }],
  ]);
  expect(useToasts.getState().items.at(-1)?.text).toBe('已重命名 1 本画册');
});
