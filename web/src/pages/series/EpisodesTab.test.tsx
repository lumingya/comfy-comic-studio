import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keys } from '../../api/keys';
import type { EpisodeSummary, Page } from '../../api/types';
import { useToasts } from '../../components/toast';
import i18n from '../../i18n';
import { series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import EpisodesTab from './EpisodesTab';

afterEach(() => {
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
  vi.unstubAllGlobals();
});

function mount(count: number, options: { holdLastPage?: boolean; cachedLastPage?: boolean } = {}) {
  let episodes: EpisodeSummary[] = Array.from({ length: count }, (_, index) => ({
    id: `episode_${index + 1}`,
    series_id: series.id,
    title: `Episode ${index + 1}`,
    order: index,
    panel_count: 0,
    adopted_count: 0,
    cover_asset_id: null,
    created_at: series.created_at,
    updated_at: series.updated_at,
  }));
  let finishLastPage!: () => void;
  const heldLastPage = options.holdLastPage
    ? new Promise<void>((resolve) => {
        finishLastPage = resolve;
      })
    : Promise.resolve();
  const requestedOffsets: number[] = [];
  const calls: ReturnType<typeof mockFetch> = mockFetch({
    [`GET /api/series/${series.id}/episodes`]: async () => {
      const offset = Number(
        new URL(calls.at(-1)!.url, 'http://localhost').searchParams.get('offset'),
      );
      requestedOffsets.push(offset);
      if (offset === 50) await heldLastPage;
      return {
        items: episodes.slice(offset, offset + 50),
        total: episodes.length,
        offset,
        limit: 50,
      };
    },
    ...Object.fromEntries(
      episodes.map((ep) => [
        `DELETE /api/episodes/${ep.id}`,
        () => {
          episodes = episodes.filter((current) => current.id !== ep.id);
          return {};
        },
      ]),
    ),
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: Infinity },
      mutations: { retry: false },
    },
  });
  if (options.cachedLastPage) {
    client.setQueryData<Page<EpisodeSummary>>(keys.episodes(series.id, 50), {
      items: [],
      total: 50,
      offset: 50,
      limit: 50,
    });
    void client.invalidateQueries({ queryKey: keys.episodes(series.id, 50) });
  }
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <Routes>
          <Route element={<Outlet context={{ series }} />}>
            <Route path="/" element={<EpisodesTab />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { ...view, calls, requestedOffsets, finishLastPage };
}

async function deleteOnlyEpisode() {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: i18n.t('longform.organize') }));
  await user.click(screen.getByRole('menuitem', { name: i18n.t('common.delete') }));
}

describe('EpisodesTab pagination', () => {
  it.each([51, 101])(
    'returns to a populated page after deleting the last of %i episodes',
    async (count) => {
      const { calls, requestedOffsets } = mount(count);
      await screen.findByRole('link', { name: /Episode 1\b/ });
      for (let offset = 50; offset < count; offset += 50) {
        fireEvent.click(screen.getByRole('button', { name: i18n.t('common.next') }));
        await screen.findByRole('link', { name: new RegExp(`Episode ${offset + 1}\\b`) });
      }

      await deleteOnlyEpisode();

      const previousOffset = count - 51;
      await screen.findByRole('link', { name: new RegExp(`Episode ${previousOffset + 1}\\b`) });
      expect(screen.queryByText(i18n.t('series.emptyTitle'))).not.toBeInTheDocument();
      expect(screen.getAllByRole('listitem')).toHaveLength(50);
      expect(requestedOffsets.at(-1)).toBe(previousOffset);
      expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
      if (count === 51) {
        expect(
          screen.queryByRole('button', { name: i18n.t('common.prev') }),
        ).not.toBeInTheDocument();
      } else {
        expect(screen.getByRole('button', { name: i18n.t('common.prev') })).toBeEnabled();
      }
    },
  );

  it('shows the genuine empty state after deleting the only episode without refetching in a loop', async () => {
    const { requestedOffsets } = mount(1);
    await screen.findByRole('link', { name: /Episode 1\b/ });

    await deleteOnlyEpisode();

    await screen.findByText(i18n.t('series.emptyTitle'));
    expect(screen.getByRole('button', { name: i18n.t('series.newEpisode') })).toBeEnabled();
    expect(screen.getByRole('button', { name: i18n.t('series.generate') })).toBeEnabled();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
    expect(requestedOffsets).toEqual([0, 0]);
  });

  it('waits for a stale cached page to refresh before correcting its offset', async () => {
    const { finishLastPage, requestedOffsets } = mount(51, {
      cachedLastPage: true,
      holdLastPage: true,
    });
    await screen.findByRole('link', { name: /Episode 1\b/ });

    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.next') }));
    await waitFor(() => expect(requestedOffsets).toEqual([0, 50]));
    expect(screen.queryByText(i18n.t('series.emptyTitle'))).not.toBeInTheDocument();
    await act(async () => finishLastPage());

    await screen.findByRole('link', { name: /Episode 51\b/ });
    expect(requestedOffsets).toEqual([0, 50]);
  });
});
