import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { toastError, useToasts } from '../components/toast';
import { setLocale } from '../i18n';
import { episode } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { copyText } from './clipboard';
import { DraftReviewDialog } from './DraftReviewDialog';

vi.mock('./clipboard', () => ({ copyText: vi.fn() }));

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(copyText).mockReset();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
  await setLocale('zh-CN');
});

const latest = { ...episode, title: '另一端标题', revision: 4 };

function reviewTitle(routes: Parameters<typeof mockFetch>[0]) {
  const calls = mockFetch({ 'GET /api/episodes/ep_1': latest, ...routes });
  const onClose = vi.fn();
  renderWithProviders(
    <DraftReviewDialog base={episode} fields={{ title: '本地标题' }} onClose={onClose} />,
  );
  return { calls, onClose };
}

it('adopts only the submitted title and panel changes after a lost mixed PATCH receipt', async () => {
  const user = userEvent.setup();
  const saved = structuredClone(latest);
  saved.revision++;
  saved.title = '本地标题';
  saved.panels[0].description = '新的画面';
  const calls = mockFetch({
    'GET /api/episodes/ep_1': vi.fn().mockReturnValueOnce(latest).mockReturnValue(saved),
    'PATCH /api/episodes/ep_1/draft': vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockReturnValueOnce(Response.json({ detail: '版本冲突' }, { status: 409 })),
  });
  const onClose = vi.fn();
  renderWithProviders(
    <DraftReviewDialog
      base={episode}
      fields={{
        title: saved.title,
        synopsis: '',
        panel: { id: 'p0', values: { description: '新的画面', dialogues: [] } },
      }}
      onClose={onClose}
    />,
  );
  await user.click(await screen.findByRole('radio', { name: '标题 · 我的草稿' }));
  await user.click(screen.getByRole('radio', { name: '梗概 · 最新稿' }));
  await user.click(screen.getByRole('radio', { name: /台词.*最新稿/ }));
  const save = screen.getByRole('button', { name: '保存所选内容' });
  await user.click(save);
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('连接中断'));
  expect(screen.getByRole('radio', { name: '梗概 · 最新稿' })).toBeChecked();
  await user.click(save);
  expect(await screen.findByText(/最新稿已包含你的修改/)).toBeVisible();
  expect(screen.queryByRole('radio')).toBeNull();
  await user.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(saved));
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'PATCH', 'PATCH', 'GET', 'GET']);
  expect(calls.slice(1, 3).map(({ body }) => body)).toEqual(
    Array(2).fill({
      revision: 4,
      title: '本地标题',
      panel_id: 'p0',
      changes: { description: '新的画面' },
    }),
  );
});

it('keeps a discarded title out of a read-only confirmation after unrelated changes', async () => {
  const user = userEvent.setup();
  const newer = { ...episode, revision: 5, synopsis: '更新的梗概' };
  const { calls, onClose } = reviewTitle({
    'GET /api/episodes/ep_1': vi.fn().mockReturnValueOnce(episode).mockReturnValue(newer),
  });
  await user.click(await screen.findByRole('radio', { name: '标题 · 最新稿' }));
  await user.click(screen.getByRole('button', { name: '采用最新稿' }));
  expect(await screen.findByText(/最新稿已包含你的修改/)).toBeVisible();
  expect(screen.queryByRole('radio')).toBeNull();
  await user.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(newer));
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'GET', 'GET', 'GET']);
});

it('keeps keyboard retries on the same button and clears only the review failure', async () => {
  const user = userEvent.setup();
  toastError(new Error('合并失败'));
  const [other] = useToasts.getState().items;
  const saved = { ...latest, title: '本地标题', revision: 5 };
  let fail!: (response: Response) => void;
  const patch = vi
    .fn()
    .mockReturnValueOnce(new Promise<Response>((resolve) => (fail = resolve)))
    .mockReturnValueOnce(Response.json({ detail: '稍后重试' }, { status: 503 }))
    .mockReturnValue(saved);
  const { onClose, calls } = reviewTitle({ 'PATCH /api/episodes/ep_1/draft': patch });
  const mine = await screen.findByRole('radio', { name: /我的草稿/ });
  await user.click(mine);
  const save = screen.getByRole('button', { name: '保存所选内容' });
  await user.click(save);
  expect(save).toHaveFocus();
  expect(save).toHaveAttribute('aria-disabled', 'true');
  expect(mine).toBeDisabled();
  await user.keyboard('{Enter} {Escape}');
  await user.click(save);
  expect(patch).toHaveBeenCalledTimes(1);
  expect(onClose).not.toHaveBeenCalled();

  // Simulate a browser dropping focus during the request.
  save.blur();
  expect(document.body).toHaveFocus();
  fail(Response.json({ detail: '合并失败' }, { status: 500 }));
  await waitFor(() => expect(save).not.toHaveAttribute('aria-disabled'));
  expect(save).toHaveFocus();
  expect(mine).toBeChecked();
  expect(useToasts.getState().items).toEqual([
    other,
    expect.objectContaining({ kind: 'error', text: '合并失败' }),
  ]);
  await user.keyboard('{Enter}');
  await waitFor(() => expect(useToasts.getState().items.at(-1)?.text).toBe('稍后重试'));
  expect(useToasts.getState().items).toHaveLength(2);
  expect(save).toHaveFocus();
  await user.keyboard(' ');
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(saved));
  expect(calls.slice(1).map((call) => call.body)).toEqual(
    Array(3).fill({ title: '本地标题', revision: 4 }),
  );
  expect(useToasts.getState().items).toEqual([
    other,
    expect.objectContaining({ kind: 'info', text: '已合并 1 项修改' }),
  ]);
});

it('clears a failed version check when accepting the latest draft succeeds', async () => {
  const user = userEvent.setup();
  const read = vi
    .fn()
    .mockReturnValueOnce(latest)
    .mockReturnValueOnce(Response.json({ detail: '读取失败' }, { status: 503 }))
    .mockReturnValue(latest);
  const { calls, onClose } = reviewTitle({ 'GET /api/episodes/ep_1': read });
  await user.click(await screen.findByRole('radio', { name: /最新稿/ }));
  const accept = screen.getByRole('button', { name: '采用最新稿' });
  await user.click(accept);
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toBe('读取失败'));
  expect(accept).toHaveFocus();
  expect(onClose).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(onClose).toHaveBeenCalledWith(latest));
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
  expect(useToasts.getState().items).toHaveLength(0);
});

it('keeps focus in the review on 409 and respects Tab while rechecking', async () => {
  const user = userEvent.setup();
  let refresh!: (value: typeof latest) => void;
  const read = vi
    .fn()
    .mockReturnValueOnce(latest)
    .mockReturnValueOnce(new Promise<typeof latest>((resolve) => (refresh = resolve)));
  const { calls, onClose } = reviewTitle({
    'GET /api/episodes/ep_1': read,
    'PATCH /api/episodes/ep_1/draft': Response.json({ detail: '版本冲突' }, { status: 409 }),
  });
  await user.click(await screen.findByRole('radio', { name: /我的草稿/ }));
  const save = screen.getByRole('button', { name: '保存所选内容' });
  await user.click(save);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('dialog').querySelector('.dialog-body')).toHaveFocus();
  const cancel = screen.getByRole('button', { name: '取消' });
  await user.tab();
  expect(cancel).toHaveFocus();
  refresh({ ...latest, title: '第三版标题', revision: 5 });
  await screen.findByText('第三版标题');
  expect(cancel).toHaveFocus();
  expect(save).toBeDisabled();
  expect(screen.getByRole('radio', { name: /我的草稿/ })).not.toBeChecked();
  expect(screen.getByRole('alert')).toHaveTextContent('已重新读取最新稿');
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'PATCH', 'GET']);
  expect(useToasts.getState().items).toHaveLength(0);
  expect(onClose).not.toHaveBeenCalled();
});

it('recovers dropped focus when the latest draft changes during confirmation', async () => {
  const user = userEvent.setup();
  const newer = { ...latest, title: '第三版标题', revision: 5 };
  let confirm!: (value: typeof latest) => void;
  let refresh!: (value: typeof latest) => void;
  const read = vi
    .fn()
    .mockReturnValueOnce(latest)
    .mockReturnValueOnce(new Promise<typeof latest>((resolve) => (confirm = resolve)))
    .mockReturnValueOnce(new Promise<typeof latest>((resolve) => (refresh = resolve)));
  const { calls, onClose } = reviewTitle({ 'GET /api/episodes/ep_1': read });
  await user.click(await screen.findByRole('radio', { name: /最新稿/ }));
  const accept = screen.getByRole('button', { name: '采用最新稿' });
  await user.click(accept);
  accept.blur();
  expect(document.body).toHaveFocus();
  confirm(newer);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(screen.getByRole('dialog').querySelector('.dialog-body')).toHaveFocus();
  await user.tab({ shift: true });
  const close = screen.getByRole('button', { name: '关闭' });
  expect(close).toHaveFocus();
  refresh(newer);
  await screen.findByText('第三版标题');
  expect(close).toHaveFocus();
  expect(accept).toBeDisabled();
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'GET', 'GET']);
  expect(onClose).not.toHaveBeenCalled();
});

it('keeps the English label stable and replaces success with a local, retryable error', async () => {
  await setLocale('en');
  mockFetch({ 'GET /api/episodes/ep_1': episode });
  const tags = ['Rain', 'Night'];
  renderWithProviders(
    <DraftReviewDialog
      base={episode}
      fields={{ panel: { id: 'p0', values: { tags } } }}
      onClose={vi.fn()}
    />,
  );
  const button = await screen.findByRole('button', { name: 'Copy Tags from my draft' });
  const status = screen.getByRole('status');
  vi.useFakeTimers();
  vi.mocked(copyText).mockResolvedValue(undefined);
  const copy = () => act(async () => void fireEvent.click(button));
  await copy();
  expect(copyText).toHaveBeenCalledWith(JSON.stringify(tags, null, 2));
  expect(status).toHaveTextContent('Copied');
  expect(button).toHaveTextContent(/^Copy$/);
  act(() => void vi.advanceTimersByTime(1500));
  await copy();
  act(() => void vi.advanceTimersByTime(1000));
  expect(status).toHaveTextContent('Copied');
  act(() => void vi.advanceTimersByTime(1000));
  expect(status).toBeEmptyDOMElement();
  expect(useToasts.getState().items).toHaveLength(0);
  await copy();
  vi.mocked(copyText).mockRejectedValueOnce(new Error('Copy failed'));
  await copy();
  const error = 'Clipboard access is unavailable. Select the text and copy it manually.';
  expect(status).toBeEmptyDOMElement();
  expect(screen.getByRole('alert')).toHaveTextContent(error);
  expect(button).toHaveAccessibleDescription(error);
  expect(button).toHaveAccessibleName('Copy Tags from my draft');
  expect(button).toBeEnabled();
  act(() => void vi.advanceTimersByTime(2000));
  expect(screen.getByRole('alert')).toBeVisible();
  await copy();
  expect(button).not.toHaveAttribute('aria-describedby');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(status).toHaveTextContent('Copied');
  expect(useToasts.getState().items).toHaveLength(0);
});

it('keeps only the latest copy result for each field when writes finish out of order', async () => {
  mockFetch({ 'GET /api/episodes/ep_1': episode });
  renderWithProviders(
    <DraftReviewDialog
      base={episode}
      fields={{ title: '本地标题', synopsis: '本地简介\n{变量}🌊' }}
      onClose={vi.fn()}
    />,
  );
  const [title, synopsis] = await screen.findAllByRole('button', { name: /复制草稿中的/ });
  let finish!: () => void;
  let deny!: () => void;
  vi.mocked(copyText)
    .mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    .mockRejectedValueOnce(new Error('Denied'))
    .mockReturnValueOnce(new Promise<void>((_, reject) => (deny = reject)))
    .mockResolvedValue(undefined);
  fireEvent.click(title);
  await act(async () => void fireEvent.click(title));
  fireEvent.click(synopsis);
  await act(async () => void fireEvent.click(synopsis));
  await act(async () => {
    finish();
    deny();
  });
  expect(copyText).toHaveBeenLastCalledWith('本地简介\n{变量}🌊');
  expect(title).toHaveAccessibleDescription(/手动复制/);
  expect(synopsis).not.toHaveAttribute('aria-describedby');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByText('已复制')).toBeInTheDocument();
  expect(useToasts.getState().items).toHaveLength(0);
});

it('clears confirmation on revision changes and ignores writes completed after closing', async () => {
  mockFetch({ 'GET /api/episodes/ep_1': { ...episode, revision: 6 } });
  const review = (revision: number) => (
    <DraftReviewDialog
      base={{ ...episode, revision }}
      fields={{ title: '本地标题' }}
      onClose={vi.fn()}
    />
  );
  const { rerender } = renderWithProviders(review(3));
  const target = () => screen.findByRole('button', { name: /复制草稿中的/ });
  vi.mocked(copyText).mockResolvedValue(undefined);
  const button = await target();
  await act(async () => void fireEvent.click(button));
  expect(screen.getByRole('status')).toHaveTextContent('已复制');
  rerender(review(4));
  expect(screen.getByRole('status')).toBeEmptyDOMElement();

  let finish!: () => void;
  vi.mocked(copyText).mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
  fireEvent.click(await target());
  rerender(<></>);
  rerender(review(4));
  await target();
  await act(async () => finish());
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(useToasts.getState().items).toHaveLength(0);
});
