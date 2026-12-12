import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  configInstance,
  configProfile,
  configSettings,
  configurationRoutes,
} from '../test/configuration';
import { series } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { QuickStart, useQuickStart } from './HelpDrawer';

afterEach(() => {
  useQuickStart.setState({ open: false });
  vi.unstubAllGlobals();
});

function Guide() {
  const location = useLocation();
  return (
    <>
      <output>{location.pathname + location.search}</output>
      <QuickStart />
    </>
  );
}

it('opens the configured cloud channel from the completed service step', async () => {
  const calls = mockFetch(
    configurationRoutes({
      'GET /api/profiles': [configProfile],
      'GET /api/settings': configSettings,
      'GET /api/workshop': { ...series, id: 'ws', kind: 'workshop', default_profile_id: null },
      'GET /api/series/ws/episodes': { items: [] },
      'GET /api/series': [],
      'GET /api/instances': { instances: [configInstance] },
    }),
  );
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const service = dialog.querySelector<HTMLElement>('[data-check="service"]')!;
  await waitFor(() => expect(service).toHaveClass('is-done'));
  expect(service).toHaveTextContent('主力图像服务');
  fireEvent.click(within(service).getByRole('button', { name: '选择服务' }));
  expect(screen.getByRole('status')).toHaveTextContent('/engine?tab=channels');
  expect(calls.some((call) => call.url.endsWith('/health'))).toBe(false);
});
