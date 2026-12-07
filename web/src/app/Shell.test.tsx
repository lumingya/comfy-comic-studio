import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../test/utils';
import { Shell } from './Shell';

afterEach(() => vi.unstubAllGlobals());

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
