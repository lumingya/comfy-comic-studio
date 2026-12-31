import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { toastError, useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { StripReviewDialog } from './StripReviewDialog';

const originalCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');

afterEach(() => {
  if (originalCommand) Object.defineProperty(document, 'execCommand', originalCommand);
  else Reflect.deleteProperty(document, 'execCommand');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

function conflictingEpisode() {
  const latest = structuredClone(episode);
  latest.revision++;
  latest.strip.lettering[0].text = '另一端的台词';
  return latest;
}

function renderReview(
  base: typeof episode,
  draft: typeof episode.strip,
  routes: Parameters<typeof mockFetch>[0],
) {
  const calls = mockFetch(routes);
  const onClose = vi.fn();
  const onResolved = vi.fn();
  renderWithProviders(
    <StripReviewDialog
      episode={base}
      series={series}
      baseTakes={base.takes}
      base={base.strip}
      revision={base.revision}
      draft={draft}
      onClose={onClose}
      onCloseAutoFocus={vi.fn()}
      onResolved={onResolved}
    />,
  );
  return { onClose, onResolved, calls };
}

function renderConflict(routes: Parameters<typeof mockFetch>[0] = {}) {
  const latest = conflictingEpisode();
  const draft = structuredClone(episode.strip);
  draft.lettering[0].source_text = '原始台词';
  draft.lettering[0].text = '换行后的台词';
  const view = renderReview(episode, draft, { 'GET /api/episodes/ep_1': latest, ...routes });
  return { ...view, latest, draft };
}

function mixedDraft() {
  const base = structuredClone(episode);
  base.strip.lettering.push({
    ...base.strip.lettering[0],
    id: 'caption',
    kind: 'caption',
    text: '潮声里，灯还在。',
  });
  const draft = structuredClone(base.strip);
  draft.width = 880;
  draft.lettering.pop();
  draft.lettering[0].text = '啪嗒';
  const latest = structuredClone(base);
  latest.revision++;
  latest.strip.margin = 45;
  return { base, draft, latest };
}

async function keepCaptionAndWidth(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('radio', { name: /第 2 个文字图层 · 最新稿/ }));
  await user.click(screen.getByRole('radio', { name: /宽度.*最新稿/ }));
  await user.click(screen.getByRole('button', { name: '保存所选内容' }));
}

it.each([false, true])(
  'adopts a mixed write after a lost receipt without restoring a deletion or width (reverse keys %s)',
  async (reverseKeys) => {
    const user = userEvent.setup();
    const { base, draft, latest } = mixedDraft();
    const saved = structuredClone(latest);
    saved.revision++;
    saved.strip.lettering[0].text = '啪嗒';
    const received = reverseKeys
      ? JSON.parse(JSON.stringify(saved), (_, value) =>
          value && typeof value === 'object' && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).reverse())
            : value,
        )
      : saved;
    const { calls, onResolved } = renderReview(base, draft, {
      'GET /api/episodes/ep_1': vi.fn().mockReturnValueOnce(latest).mockReturnValue(received),
      'PUT /api/episodes/ep_1/strip': vi
        .fn()
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockReturnValueOnce(Response.json({ detail: '版本冲突' }, { status: 409 })),
    });
    await keepCaptionAndWidth(user);
    await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('连接中断'));
    expect(screen.getByRole('radio', { name: /第 2 个文字图层 · 最新稿/ })).toBeChecked();
    const notices: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        record.addedNodes.forEach((node) => notices.push(node.textContent ?? ''));
    });
    observer.observe(screen.getByRole('dialog'), { subtree: true, childList: true });
    await user.click(screen.getByRole('button', { name: '保存所选内容' }));
    expect(await screen.findByText(/最新稿已包含你的修改/)).toBeVisible();
    observer.disconnect();
    expect(notices.join('')).not.toContain('已重新读取最新稿');
    expect(screen.queryByRole('radio')).toBeNull();
    await user.click(screen.getByRole('button', { name: '采用最新稿' }));
    await waitFor(() =>
      expect(onResolved).toHaveBeenCalledWith(saved, saved.strip, saved.revision),
    );
    expect(calls.map(({ method }) => method)).toEqual(['GET', 'PUT', 'PUT', 'GET', 'GET']);
    expect(calls.slice(1, 3).map(({ body }) => body)).toEqual([saved.strip, saved.strip]);
  },
);

it('keeps the submitted edits through a failed reread and asks again for a changed layer', async () => {
  const user = userEvent.setup();
  const { base, draft, latest } = mixedDraft();
  draft.background = '#123456';
  const newer = structuredClone(latest);
  newer.revision++;
  newer.strip.width = 920;
  newer.strip.lettering[0].text = '第三方又改了台词';
  newer.strip.lettering[1].text = '第三方保留的字幕';
  const { calls, onResolved } = renderReview(base, draft, {
    'GET /api/episodes/ep_1': vi
      .fn()
      .mockReturnValueOnce(latest)
      .mockReturnValueOnce(Response.json({ detail: '读取失败' }, { status: 503 }))
      .mockReturnValue(newer),
    'PUT /api/episodes/ep_1/strip': vi
      .fn()
      .mockReturnValueOnce(Response.json({ detail: '版本冲突' }, { status: 409 }))
      .mockImplementation((body) => body),
  });
  await keepCaptionAndWidth(user);
  await user.click(await screen.findByRole('button', { name: '重试' }));
  await screen.findByText(/第三方又改了台词/);
  expect(screen.getAllByRole('radio', { name: /我的草稿/ })).toHaveLength(2);
  expect(screen.queryByRole('radio', { name: /第 2 个文字图层|宽度/ })).toBeNull();
  expect(screen.getByRole('radio', { name: /背景色 · 我的草稿/ })).toBeChecked();
  const mine = screen.getByRole('radio', { name: /第 1 个文字图层 · 我的草稿/ });
  expect(mine).not.toBeChecked();
  const save = screen.getByRole('button', { name: '保存所选内容' });
  expect(save).toBeDisabled();
  await user.click(mine);
  await user.click(save);
  const expected = structuredClone(newer.strip);
  expected.background = draft.background;
  expected.lettering[0].text = '啪嗒';
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(newer, expected, newer.revision + 1));
  expect(calls.at(-1)).toEqual({
    method: 'PUT',
    url: '/api/episodes/ep_1/strip?base_revision=5',
    body: expected,
  });
});

it('keeps Tab and Enter inside the review while a second conflict reloads the strip', async () => {
  const user = userEvent.setup();
  const closeAlbum = vi.fn();
  render(<button onClick={closeAlbum}>关闭画册</button>);
  let finish!: (value: typeof episode) => void;
  const read = vi
    .fn()
    .mockReturnValueOnce(conflictingEpisode())
    .mockReturnValueOnce(new Promise<typeof episode>((resolve) => (finish = resolve)));
  const { calls, onClose, onResolved, latest } = renderConflict({
    'GET /api/episodes/ep_1': read,
    'PUT /api/episodes/ep_1/strip': Response.json({ detail: '版本冲突' }, { status: 409 }),
  });
  await user.click(await screen.findByRole('radio', { name: /我的草稿/ }));
  const save = screen.getByRole('button', { name: '保存所选内容' });
  save.focus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const body = screen.getByRole('dialog').querySelector('.dialog-body');
  const cancel = screen.getByRole('button', { name: '取消' });
  const close = screen.getByRole('button', { name: '关闭' });
  expect(save).toBeDisabled();
  expect(body).toHaveFocus();
  await user.keyboard('{Enter}');
  await user.tab();
  expect(cancel).toHaveFocus();
  await user.tab();
  expect(close).toHaveFocus();
  await user.tab({ shift: true });
  expect(cancel).toHaveFocus();
  await user.tab({ shift: true });
  expect(body).toHaveFocus();
  await user.keyboard('{Enter}');

  const updated = structuredClone(latest);
  updated.revision++;
  updated.strip.lettering[0].text = '另一端又改了台词';
  finish(updated);
  await screen.findByText(/另一端又改了台词/);
  expect(body).toHaveFocus();
  expect(save).toBeDisabled();
  expect(screen.getByRole('radio', { name: /我的草稿/ })).not.toBeChecked();
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'PUT', 'GET']);
  expect(closeAlbum).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  expect(onResolved).not.toHaveBeenCalled();
});

it('does not ask to save again when a retry finds the edits in the latest version', async () => {
  const user = userEvent.setup();
  const saved = conflictingEpisode();
  const read = vi.fn().mockReturnValueOnce(conflictingEpisode()).mockReturnValue(saved);
  const { calls, draft, onResolved } = renderConflict({
    'GET /api/episodes/ep_1': read,
    'PUT /api/episodes/ep_1/strip': Response.json({ detail: '版本冲突' }, { status: 409 }),
  });
  saved.revision++;
  saved.strip = draft;
  await user.click(await screen.findByRole('radio', { name: /我的草稿/ }));
  await user.click(screen.getByRole('button', { name: '保存所选内容' }));
  expect(await screen.findByText(/最新稿已包含你的修改/)).toBeVisible();
  expect(screen.queryByText(/请核对后再保存/)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(saved, draft, saved.revision));
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'PUT', 'GET', 'GET']);
});

it.each([
  { fail: () => Response.json({ detail: '合并失败' }, { status: 500 }), message: '合并失败' },
  {
    fail: () => Promise.reject(new TypeError('Failed to fetch')),
    message: '连接中断，结果尚未确认。已保留你的选择，请重试。',
  },
])('keeps the selected layer and retry focus after $message', async ({ fail, message }) => {
  const user = userEvent.setup();
  const write = vi
    .fn()
    .mockImplementationOnce(fail)
    .mockImplementation((body) => body);
  const { calls, onResolved, latest, draft } = renderConflict({
    'PUT /api/episodes/ep_1/strip': write,
  });
  const mine = await screen.findByRole('radio', { name: /我的草稿/ });
  await user.click(mine);
  const save = screen.getByRole('button', { name: '保存所选内容' });
  await user.click(save);
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toBe(message));
  expect(save).toHaveFocus();
  expect(save).toBeEnabled();
  expect(mine).toBeChecked();
  expect(onResolved).not.toHaveBeenCalled();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(onResolved).toHaveBeenCalledWith(latest, draft, latest.revision + 1));
  expect(calls.slice(1)).toEqual(
    Array(2).fill({
      method: 'PUT',
      url: `/api/episodes/ep_1/strip?base_revision=${latest.revision}`,
      body: draft,
    }),
  );
  expect(useToasts.getState().items).toEqual([
    expect.objectContaining({ kind: 'info', text: '已合并 1 项修改' }),
  ]);
});

it('respects moved focus and clears only the merge error on accepting latest', async () => {
  const user = userEvent.setup();
  toastError(new Error('合并失败'));
  const [other] = useToasts.getState().items;
  let fail!: (value: Response) => void;
  const { calls, onResolved, latest } = renderConflict({
    'PUT /api/episodes/ep_1/strip': new Promise<Response>((resolve) => (fail = resolve)),
  });
  await user.click(await screen.findByRole('radio', { name: /我的草稿/ }));
  const save = screen.getByRole('button', { name: '保存所选内容' });
  await user.click(save);
  expect(save).toHaveFocus();
  await user.tab();
  const moved = document.activeElement;
  expect(moved).not.toBe(save);
  expect(screen.getByRole('dialog').contains(moved)).toBe(true);
  fail(Response.json({ detail: '合并失败' }, { status: 503 }));
  await waitFor(() => expect(useToasts.getState().items).toHaveLength(2));
  expect(moved).toHaveFocus();
  await user.click(screen.getByRole('radio', { name: /最新稿/ }));
  await user.click(screen.getByRole('button', { name: '采用最新稿' }));
  await waitFor(() =>
    expect(onResolved).toHaveBeenCalledWith(latest, latest.strip, latest.revision),
  );
  expect(calls.map(({ method }) => method)).toEqual(['GET', 'PUT', 'GET']);
  expect(useToasts.getState().items).toEqual([other]);
});

it('keeps the copy target, draft choice and existing error intact on repeated copies', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  toastError(new Error('气泡避让暂时失败'));
  const notices = useToasts.getState().items;
  renderConflict();
  const mine = await screen.findByRole('radio', { name: /我的草稿/ });
  await user.click(mine);
  const name = '复制草稿中的第 1 个文字图层';
  const button = screen.getByRole('button', { name });
  const status = screen.getByRole('status');
  const icon = button.querySelector('svg')!;
  expect(status).toBeEmptyDOMElement();
  await user.click(button);
  expect(status).toHaveTextContent('已复制');
  expect(button.querySelector('svg')).not.toBe(icon);
  for (const attr of ['width', 'height']) {
    expect(button.querySelector('svg')).toHaveAttribute(attr, icon.getAttribute(attr));
  }
  await user.click(button);
  await user.keyboard('{Enter} ');
  expect(write.mock.calls).toEqual(Array(4).fill(['原始台词']));
  expect(screen.getByRole('button', { name })).toBe(button);
  expect(button).toHaveFocus();
  expect(button).toBeEnabled();
  expect(button).toHaveTextContent(/^复制$/);
  expect(mine).toBeChecked();
  expect(useToasts.getState().items).toBe(notices);
  await user.click(screen.getByRole('radio', { name: /最新稿/ }));
  expect(status).toBeEmptyDOMElement();
});

it('allows four denied copies and same-button retries without touching the save error', async () => {
  const user = userEvent.setup();
  const write = vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
  const fallback = vi.fn(() => false);
  Object.defineProperty(document, 'execCommand', { configurable: true, value: fallback });
  toastError(new Error('合并保存失败，请保留草稿并重试。'));
  const notices = useToasts.getState().items;
  const { onClose, onResolved } = renderConflict();
  const button = await screen.findByRole('button', { name: '复制草稿中的第 1 个文字图层' });
  const mine = screen.getByRole('radio', { name: /我的草稿/ });
  const latest = screen.getByRole('radio', { name: /最新稿/ });
  const icon = button.querySelector('svg')!;
  for (let count = 1; count <= 4; count++) {
    await user.click(button);
    expect(write).toHaveBeenCalledTimes(count);
    expect(fallback).toHaveBeenCalledTimes(count);
    expect(button).toHaveFocus();
    expect(button).toHaveAccessibleDescription(/无法写入剪贴板.*手动复制/);
    expect(button).toHaveTextContent(/^复制$/);
    expect(screen.getByRole('alert').parentElement).toHaveTextContent('请选择要保留的内容');
    expect(mine).not.toBeChecked();
    expect(latest).not.toBeChecked();
    expect(useToasts.getState().items).toBe(notices);
  }
  for (const attr of ['width', 'height']) {
    expect(button.querySelector('svg')).toHaveAttribute(attr, icon.getAttribute(attr));
  }
  await user.tab();
  expect(mine).toHaveFocus();
  await user.keyboard('{ArrowRight}');
  expect(latest).toHaveFocus();
  expect(latest).toBeChecked();
  expect(screen.queryByRole('alert')).toBeNull();
  await user.click(button);
  expect(screen.getByRole('alert')).toBeVisible();
  write.mockResolvedValue(undefined);
  await user.keyboard('{Enter}');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status')).toHaveTextContent('已复制');
  await user.click(button);
  await user.keyboard(' ');
  expect(write.mock.calls).toEqual(Array(8).fill(['原始台词']));
  expect(latest).toBeChecked();
  expect(button).toHaveFocus();
  expect(button).not.toHaveAttribute('aria-describedby');
  expect(useToasts.getState().items).toBe(notices);
  expect(onClose).not.toHaveBeenCalled();
  expect(onResolved).not.toHaveBeenCalled();
});
