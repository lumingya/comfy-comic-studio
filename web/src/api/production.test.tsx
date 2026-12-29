import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfirmHost } from '../components/confirm';
import { useToasts } from '../components/toast';
import BoardTab from '../pages/board/BoardTab';
import AssemblyTab from '../pages/workshop/AssemblyTab';
import {
  productionEpisode,
  renderItem,
  renderJob,
} from '../pages/workshop/productionFixtures.testdata';
import { episode, job, series } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';

afterEach(() => {
  vi.unstubAllGlobals();
  for (const { id } of useToasts.getState().items) useToasts.getState().dismiss(id);
});

async function openResend(page: 'board' | 'queue') {
  const user = userEvent.setup();
  const canceled = renderJob('sent', 'canceled', [
    {
      ...renderItem(1, 'p1', 'canceled'),
      error: { kind: 'canceled_after_send', message: '' },
    },
  ]);
  const doc = {
    ...episode,
    panels: episode.panels.map((panel) => ({ ...panel, locked: false })),
    takes: episode.takes.filter((take) => take.panel_id === 'p0'),
  };
  const calls = mockFetch({
    'GET /api/series': [{ ...series, status: 'draft', episode_count: 1, panel_count: 2 }],
    'GET /api/workshop/production': [productionEpisode([canceled])],
    'GET /api/workshop/queue': { order: [], lane: [], notices: {} },
    'GET /api/profiles': [],
    'GET /api/settings': {},
    'GET /api/episodes/ep_1/render-status': [canceled],
    'POST /api/episodes/ep_1/render': (body: { confirm_uncertain?: boolean }) =>
      body.confirm_uncertain
        ? job
        : Response.json(
            { kind: 'canceled_after_send', frame_numbers: [2], review_version: 'sent-v1' },
            { status: 409 },
          ),
  });
  const view = (panels = doc.panels) => (
    <>
      <Routes>
        <Route path="/workshop/assembly" element={<AssemblyTab />} />
        <Route element={<Outlet context={{ episode: { ...doc, panels }, series }} />}>
          <Route path="/workshop/assembly/ep_1/board" element={<BoardTab />} />
        </Route>
      </Routes>
      <ConfirmHost />
    </>
  );
  const { rerender } = renderWithProviders(
    view(),
    page === 'board' ? '/workshop/assembly/ep_1/board?panel=p1' : '/workshop/assembly',
  );
  const trigger = await screen.findByRole('button', { name: '重发此幕…' });
  if (page === 'board') expect(trigger.closest('[data-board-panel="p1"]')).toHaveFocus();
  return {
    trigger,
    user,
    posts: () => calls.filter((call) => call.method === 'POST'),
    remountSecondRow() {
      rerender(view(doc.panels.slice(0, 1)));
      rerender(view());
    },
  };
}

describe.each(['board', 'queue'] as const)('resending a canceled frame from the %s', (page) => {
  it.each(['keyboard', 'mouse'])('restores the original button on %s dismissal', async (mode) => {
    const { trigger, user, posts } = await openResend(page);
    if (mode === 'keyboard') {
      trigger.focus();
      await user.keyboard('{Enter}');
    } else await user.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '确认重发这一幕？' });
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    expect(cancel).toHaveFocus();
    await waitFor(() => expect(trigger).toBeDisabled());
    if (mode === 'keyboard') await user.keyboard('{Escape}');
    else await user.click(cancel);

    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger).toBeEnabled();
    expect(dialog).not.toBeInTheDocument();
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toMatchObject({ panel_ids: ['p1'] });
    expect(posts()[0].body).not.toHaveProperty('confirm_uncertain');
    expect(useToasts.getState().items).toHaveLength(0);
    if (page === 'board') {
      await user.tab();
      expect(screen.getByRole('link', { name: /发出后已取消/ })).toHaveFocus();
    }
  });

  it('sends just the reviewed frame once on explicit confirmation', async () => {
    const { trigger, user, posts } = await openResend(page);
    await user.click(trigger);
    await user.click(await screen.findByRole('button', { name: '确认重发' }));
    await waitFor(() => expect(trigger).toBeEnabled());
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).not.toBeInstanceOf(HTMLButtonElement);
    expect(posts()).toHaveLength(2);
    expect(posts()[1].body).toEqual({
      ...(posts()[0].body as object),
      panel_ids: ['p1'],
      confirm_uncertain: true,
      review_version: 'sent-v1',
    });
  });
});

it('does not focus a replacement board button with the same panel id and label', async () => {
  const { trigger, user, remountSecondRow } = await openResend('board');
  await user.click(trigger);
  await screen.findByRole('dialog');
  remountSecondRow();
  expect(trigger).not.toBeInTheDocument();
  await user.keyboard('{Escape}');
  const replacement = screen.getByRole('button', { name: '重发此幕…' });
  await waitFor(() => expect(replacement).toBeEnabled());
  expect(document.activeElement).not.toBeInstanceOf(HTMLButtonElement);
});

it('preserves focus moved elsewhere while the board button is being enabled', async () => {
  const { trigger, user } = await openResend('board');
  const link = screen.getByRole('link', { name: /发出后已取消/ });
  await user.click(trigger);
  fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
  link.focus();
  await waitFor(() => expect(trigger).toBeEnabled());
  expect(link).toHaveFocus();
});
