import { fireEvent, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { episode } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { HistoryDialog } from './PanelExtras';

const base = '/api/episodes/ep_1/panels/p0';
const versions = [
  { revision: 7 },
  {
    revision: 2,
    created_at: episode.created_at,
    asset_id: 'old',
    lettering_count: 3,
    panel: episode.panels[0],
  },
];

afterEach(() => vi.unstubAllGlobals());

describe('restore one panel', () => {
  it('shows the just-replaced draft on a quick reopen even while older history is cached', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000 } } });
    const props = { episodeId: episode.id, panel: episode.panels[0], onOpenChange: vi.fn() };
    let data = versions;
    const calls = mockFetch({ [`GET ${base}/history`]: () => data });
    const dialog = (open: boolean, revision: number) => (
      <QueryClientProvider client={client}>
        <HistoryDialog {...props} open={open} expectedRevision={revision} />
      </QueryClientProvider>
    );
    const view = renderWithProviders(dialog(true, 7));
    expect(await screen.findByText('#2')).toBeVisible();
    view.rerender(dialog(false, 7));
    data = [{ revision: 8 }, { ...versions[1], revision: 7 }, versions[1]];
    view.rerender(dialog(true, 8));
    expect(await screen.findByText('#7')).toBeVisible();
    expect(calls).toHaveLength(2);
  });

  it('shows the selection and lettering, and sends the reviewed current revision', async () => {
    const calls = mockFetch({
      [`GET ${base}/history`]: versions,
      [`POST ${base}/restore`]: { ...episode, revision: 9 },
    });
    const close = vi.fn();
    renderWithProviders(
      <HistoryDialog
        episodeId={episode.id}
        open
        expectedRevision={8}
        panel={episode.panels[0]}
        onOpenChange={close}
      />,
    );
    expect(await screen.findByRole('img', { name: '这版的采用图' })).toHaveAttribute(
      'src',
      '/api/assets/old?thumb=96',
    );
    expect(screen.getByText(/3 个文字图层/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '回退到此版本' }));
    await waitFor(() => expect(close).toHaveBeenCalledWith(false));
    const restore = calls.find((call) => call.method === 'POST' && call.url === `${base}/restore`);
    expect(restore?.body).toEqual({ revision: 2, expected_revision: 8 });
  });

  it('prevents restoring from a stale preview when the editor receives a new revision', async () => {
    mockFetch({ [`GET ${base}/history`]: versions });
    const props = {
      episodeId: episode.id,
      open: true,
      panel: episode.panels[0],
      onOpenChange: vi.fn(),
    };
    const view = renderWithProviders(<HistoryDialog {...props} expectedRevision={8} />);
    const button = await screen.findByRole('button', { name: '回退到此版本' });
    view.rerender(<HistoryDialog {...props} expectedRevision={9} />);
    expect(button).toBeDisabled();
  });
});
