import { fireEvent, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../test/utils';
import { Shell } from './Shell';
import { useCommand } from './CommandPalette';

afterEach(() => {
  vi.unstubAllGlobals();
  useCommand.setState({ open: false });
});

it('connects the compact search trigger to the current command and resets it after filtering', async () => {
  mockFetch({
    'GET /api/settings': { studio_name: 'Mio Studio', collection_title: 'Test' },
    'GET /api/update': { current: '4.0.0' },
    'GET /api/jobs': [],
    'GET /api/series': [],
    'GET /api/extension-surfaces': { items: [] },
  });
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
