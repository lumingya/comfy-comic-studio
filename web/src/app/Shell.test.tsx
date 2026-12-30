import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, Navigate, RouterProvider, useBlocker } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Job } from '../api/types';
import { job } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { Shell } from './Shell';
import { useCommand } from './CommandPalette';

afterEach(() => {
  vi.unstubAllGlobals();
  useCommand.setState({ open: false });
});

function mockShell(jobs: Job[] = []) {
  mockFetch({
    'GET /api/settings': { studio_name: 'Mio Studio', collection_title: 'Test' },
    'GET /api/update': { current: '4.0.0' },
    'GET /api/jobs': jobs,
    'GET /api/series': [],
    'GET /api/extension-surfaces': { items: [] },
  });
}

it.each([
  ['running', '1 个任务进行中'],
  ['queued', '1 个任务排队中'],
  ['paused', '1 个任务已暂停'],
  ['blocked', '1 个任务待核对'],
] as const)('links the footer to a %s job with its actual state', async (state, label) => {
  mockShell([{ ...job, state }]);
  renderWithProviders(<Shell />);
  expect(await screen.findByRole('link', { name: label })).toHaveAttribute(
    'href',
    '/jobs?job=job_1&active=1',
  );
});

it('prioritizes an unconfirmed result over a newer active job', async () => {
  mockShell([job, { ...job, id: 'old', state: 'paused', paused: true, uncertain: 2 }]);
  renderWithProviders(<Shell />);
  expect(await screen.findByRole('link', { name: '1 个任务待核对' })).toHaveAttribute(
    'href',
    '/jobs?job=old&active=1',
  );
});

it('keeps number edits focused and leaves native wheel scrolling available inside a portal', async () => {
  mockShell();
  const onBlur = vi.fn();
  renderWithProviders(<Shell />);
  render(
    <div role="dialog">
      <input type="number" aria-label="并发" defaultValue={3} onBlur={onBlur} />
      <input type="number" aria-label="只读" readOnly defaultValue={5} />
    </div>,
  );
  const field = screen.getByLabelText('并发');
  const locked = screen.getByLabelText('只读');
  fireEvent.wheel(field, { deltaY: 80 });
  expect(field).not.toHaveAttribute('readonly');
  field.focus();
  fireEvent.wheel(field, { ctrlKey: true, deltaY: -80 });
  expect(field).not.toHaveAttribute('readonly');
  expect(fireEvent.wheel(field, { deltaY: -80 })).toBe(true);
  expect(field).toHaveAttribute('readonly');
  fireEvent.wheel(field, { deltaY: -80 });
  await waitFor(() => expect(field).not.toHaveAttribute('readonly'));
  expect(field).toHaveFocus();
  expect(field).toHaveValue(3);
  expect(onBlur).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: '4' } });
  expect(field).toHaveValue(4);
  locked.focus();
  fireEvent.wheel(locked, { deltaY: -80 });
  expect(locked).toHaveAttribute('readonly');
});

describe('Command palette shortcut', () => {
  it.each(['dialog', 'alertdialog', 'menu'])('keeps Ctrl+K inside an open %s', (role) => {
    mockShell();
    renderWithProviders(<Shell />);
    const { unmount } = render(
      <div role={role}>
        <input aria-label="编辑" />
      </div>,
    );
    const field = screen.getByLabelText('编辑');
    field.focus();
    expect(fireEvent.keyDown(field, { key: 'k', ctrlKey: true })).toBe(false);
    expect(useCommand.getState().open).toBe(false);
    expect(field).toHaveFocus();
    unmount();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(useCommand.getState().open).toBe(true);
  });

  it('respects native dialogs, composition and held keys and can close itself', () => {
    mockShell();
    renderWithProviders(<Shell />);
    const { unmount } = render(<dialog open />);
    const key = { key: 'K', metaKey: true };
    fireEvent.keyDown(document, key);
    expect(useCommand.getState().open).toBe(false);
    unmount();
    fireEvent.keyDown(document, { ...key, isComposing: true });
    expect(useCommand.getState().open).toBe(false);
    fireEvent.keyDown(document, key);
    const palette = document.getElementById('command-dialog')!;
    expect(palette).toHaveAttribute('open');
    fireEvent.keyDown(palette, { ...key, repeat: true });
    expect(palette).toHaveAttribute('open');
    fireEvent.keyDown(palette, key);
    expect(palette).not.toHaveAttribute('open');
  });
});

describe('Shell page scroll', () => {
  function UnsavedSettings() {
    const blocker = useBlocker(true);
    return blocker.state === 'blocked' ? <button onClick={blocker.proceed}>离开</button> : null;
  }

  function renderNavigation(path: string, scrollY = 351) {
    mockShell();
    const scrollTo = vi.fn();
    vi.stubGlobal('scrollY', scrollY);
    vi.stubGlobal('scrollTo', scrollTo);
    const router = createMemoryRouter(
      [
        {
          element: <Shell />,
          children: [
            { path: 'settings', element: <UnsavedSettings /> },
            { path: 'workshop', element: <Navigate to="/workshop/story" replace /> },
            { path: 'workshop/story', element: <Navigate to="/workshop/story/one" replace /> },
            { path: '*', element: null },
          ],
        },
      ],
      { initialEntries: [path] },
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
    return { router, scrollTo };
  }

  it('waits for navigation to commit and starts the workshop at the top once', async () => {
    const { router, scrollTo } = renderNavigation('/settings?tab=themes');
    fireEvent.click(screen.getByRole('link', { name: '创作工坊' }));
    const leave = await screen.findByRole('button', { name: '离开' });
    expect(scrollTo).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(leave);
    });
    expect(router.state.location.pathname).toBe('/workshop/story/one');
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: 'instant' });
  });

  it('skips scrolling at the origin but clears horizontal drift on section changes', async () => {
    const { router, scrollTo } = renderNavigation('/engine', 0);
    await act(() => router.navigate('/gallery'));
    expect(scrollTo).not.toHaveBeenCalled();
    vi.stubGlobal('scrollX', 20);
    await act(() => router.navigate('/engine'));
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: 'instant' });
  });

  it('starts new workshop pages at the top and leaves back and forward to the browser', async () => {
    const { router, scrollTo } = renderNavigation('/workshop/story/one');
    await act(() => router.navigate('/workshop/presets?kit=two'));
    await act(() => router.navigate('/workshop/assembly'));
    expect(scrollTo).toHaveBeenCalledTimes(2);
    await act(() => router.navigate(-1));
    await act(() => router.navigate(1));
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });

  it('keeps the shelf in place through filtering, reading and exporting', async () => {
    const { router, scrollTo } = renderNavigation('/gallery');
    await act(() => router.navigate('/gallery?q=rain&status=all', { replace: true }));
    for (const path of ['/gallery/book', '/gallery/book/export', '/gallery/book', '/gallery']) {
      await act(() => router.navigate(path));
    }
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('reveals the script header when entering a panel but keeps the position during edits', async () => {
    const { router, scrollTo } = renderNavigation('/workshop/assembly', 282);
    await act(() => router.navigate('/workshop/assembly/one/script?panel=two'));
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: 'instant' });
    await act(() =>
      router.navigate('/workshop/assembly/one/script?panel=three', { replace: true }),
    );
    await act(() => router.navigate(-1));
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it('lets destination pages reveal explicit targets', async () => {
    const { router, scrollTo } = renderNavigation('/');
    for (const path of [
      '/workshop/story/one?frame=two',
      '/workshop/assembly/one/board?panel=two',
      '/workshop/assembly?task=one',
      '/jobs?job=one&item=2',
      '/engine#channels',
    ]) {
      await act(() => router.navigate(path));
    }
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

it('connects the compact search trigger to the current command and resets it after filtering', async () => {
  mockShell();
  renderWithProviders(<Shell />);
  const topbar = within(screen.getByRole('banner'));
  fireEvent.click(topbar.getByRole('button', { name: '搜索和快捷操作' }));
  const search = await screen.findByRole('combobox', { name: '全局命令面板' });
  const list = screen.getByRole('listbox', { name: '全局命令面板' });
  expect(search).toHaveAttribute('aria-controls', list.id);
  const options = within(list).getAllByRole('option');
  expect(search).toHaveAttribute('aria-activedescendant', options[0].id);
  fireEvent.keyDown(search, { key: 'ArrowDown' });
  expect(search).toHaveAttribute('aria-activedescendant', options[1].id);
  list.scrollTop = 100;
  fireEvent.change(search, { target: { value: '不存在的命令' } });
  expect(list.scrollTop).toBe(0);
  expect(search).not.toHaveAttribute('aria-activedescendant');
  expect(within(list).getByRole('status')).toHaveTextContent('没有匹配的结果');
  fireEvent.click(screen.getByRole('button', { name: '关闭快捷操作' }));
});

describe('Shell sidebar active state', () => {
  it.each([
    ['/extensions/ai-assist/main', 'AI 辅助'],
    ['/extensions/ai-assist', 'AI 设置'],
  ])('selects one extension surface and matching breadcrumb on %s', async (path, selected) => {
    mockFetch({
      'GET /api/settings': { studio_name: 'Mio Studio', collection_title: 'Test' },
      'GET /api/update': { current: '4.0.0' },
      'GET /api/jobs': [],
      'GET /api/collections': { items: [{ id: 'default', title: 'Default' }] },
      'GET /api/extension-surfaces': {
        items: [
          {
            extension_id: 'ai-assist',
            id: 'main',
            title: 'AI 辅助',
            mode: 'page',
            priority: 1,
            url: '/api/extensions/ai-assist/workspace/page/dist/index.html',
          },
          {
            extension_id: 'ai-assist',
            id: 'settings',
            title: 'AI 设置',
            mode: 'page',
            priority: 10,
            url: '/api/extensions/ai-assist/workspace/page/dist/settings.html',
          },
        ],
      },
    });
    renderWithProviders(<Shell />, path);
    const selectedLink = await screen.findByRole('link', { name: selected });
    const otherLink = screen.getByRole('link', {
      name: selected === 'AI 辅助' ? 'AI 设置' : 'AI 辅助',
    });
    const extensionsLink = screen.getByRole('link', { name: /^扩展/ });
    expect(selectedLink).toHaveClass('active');
    expect(selectedLink).toHaveAttribute('aria-current', 'page');
    for (const link of [extensionsLink, otherLink]) {
      expect(link).not.toHaveClass('active');
      expect(link).not.toHaveAttribute('aria-current', 'page');
    }
    expect(within(screen.getByRole('banner')).getByText(selected)).toBeVisible();
  });
});
