import { fireEvent, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useRenderEpisode } from '../../api/production';
import { ConfirmHost } from '../../components/confirm';
import { toastError, useToasts } from '../../components/toast';
import { job, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyTaskCard } from './AssemblyTaskCard';
import { access, missingPanels, type Task } from './assemblyTasks';
import { productionEpisode, renderItem, renderJob } from './productionFixtures.testdata';
import { failureSummary, pageProgress } from './taskProgress';

const sent = {
  ...renderItem(0, 'p0', 'canceled'),
  error: { kind: 'canceled_after_send', message: 'HTTP 502' },
};
const canceled = renderJob('job_sent', 'canceled', [sent, renderItem(1, 'p1', 'canceled')]);
const episode = productionEpisode([canceled], false);
const task: Task = {
  album: {
    ...series,
    status: 'draft',
    episode_count: 1,
    panel_count: 2,
    adopted_count: 0,
    cover_auto: true,
    generating: false,
    synopsis: '',
  },
  episode,
  jobs: [],
  recent: episode.jobs,
  adopted: new Set(),
  state: 'standby',
  ready: true,
  position: 0,
  stopped: true,
};

afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

function mount() {
  renderWithProviders(
    <>
      <Location />
      <AssemblyTaskCard
        task={task}
        overrides={[]}
        globalConcurrency={2}
        starting={false}
        dragging={false}
        drop={null}
        removing={false}
        onGripDown={vi.fn()}
        onStart={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />
      <ConfirmHost />
    </>,
  );
}

function guardedRender(kind = 'canceled_after_send') {
  return mockFetch({
    [`POST /api/episodes/${episode.id}/render`]: (body: { confirm_uncertain?: boolean }) =>
      body.confirm_uncertain
        ? job
        : new Response(
            JSON.stringify({
              kind,
              frame_numbers: [1],
              review_version: 'canceled-v1',
              detail: 'conflict',
            }),
            {
              status: 409,
            },
          ),
  });
}

it('skips a dispatched cancellation during fill and links its error to the original job', () => {
  expect(missingPanels(task)).toEqual(['p1']);
  expect(access(task)).toMatchObject({ canStart: true, canQueue: false });
  mount();
  expect(screen.getByText(/第 1 幕发出后才取消/)).toBeVisible();
  expect(screen.getByRole('button', { name: '生成其余 1 幕' })).toBeEnabled();
  expect(screen.getByText('HTTP 502')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '查看原任务' }));
  expect(screen.getByText('/jobs?job=job_sent')).toBeInTheDocument();
});

it('a failed sibling cannot bypass consent in either order, even with a previous image', () => {
  const failed = renderItem(2, 'p0', 'failed', 'HTTP 400');
  for (const items of [
    [failed, sent],
    [sent, failed],
  ]) {
    const jobs = [{ ...canceled, items }];
    const pages = pageProgress(productionEpisode(jobs, true));
    expect(pages.get('p0')).toMatchObject({ state: 'canceledSent', asset: 'asset_0' });
    expect(failureSummary(pages, jobs)).toBeNull();
  }
});

it('declining a single-frame resend creates no job and shows no failure toast', async () => {
  const calls = guardedRender();
  mount();
  const button = screen.getByRole('button', { name: '重发此幕…' });
  fireEvent.click(button);
  await screen.findByRole('dialog', { name: '确认重发这一幕？' });
  expect(screen.getByText(/第 1 幕的请求发出后才取消/)).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  await waitFor(() => expect(button).toBeEnabled());
  expect(calls).toHaveLength(1);
  expect(calls[0].body).not.toHaveProperty('confirm_uncertain');
  expect(useToasts.getState().items).toHaveLength(0);
});

it('needs explicit consent to resend a sequence and keeps its selection and idempotency key', async () => {
  const calls = guardedRender();
  mount();
  fireEvent.click(screen.getAllByRole('button', { name: '从此幕往后生成' })[0]);
  await screen.findByRole('dialog', { name: '确认生成所选 2 幕？' });
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({
    panel_ids: ['p0', 'p1'],
    adopt_first: true,
    idempotency_key: expect.any(String),
  });
  fireEvent.click(screen.getByRole('button', { name: '确认重发' }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0].body).not.toHaveProperty('review_version');
  expect(calls[1].body).toEqual({
    ...(calls[0].body as object),
    confirm_uncertain: true,
    review_version: 'canceled-v1',
  });
});

it('does not re-prompt or resend when another window has already changed the reviewed request', async () => {
  const calls = mockFetch({
    [`POST /api/episodes/${episode.id}/render`]: (body: { confirm_uncertain?: boolean }) =>
      Response.json(
        body.confirm_uncertain
          ? { kind: 'job_item_changed', detail: 'changed' }
          : { kind: 'canceled_after_send', frame_numbers: [1], review_version: 'first-version' },
        { status: 409 },
      ),
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '重发此幕…' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认重发' }));
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('请求已更新'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calls).toHaveLength(2);
  expect(calls[1].body).toEqual({
    ...(calls[0].body as object),
    confirm_uncertain: true,
    review_version: 'first-version',
  });
});

it.each([undefined, '   ', 123])(
  'stops without confirmation for an invalid review version %s',
  async (version) => {
    const calls = mockFetch({
      [`POST /api/episodes/${episode.id}/render`]: Response.json(
        { kind: 'canceled_after_send', frame_numbers: [1], review_version: version },
        { status: 409 },
      ),
    });
    mount();
    fireEvent.click(screen.getByRole('button', { name: '重发此幕…' }));
    await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('已停止重发'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(calls).toHaveLength(1);
  },
);

it('other conflicts never offer to override an active render', async () => {
  const calls = guardedRender('conflict');
  mount();
  fireEvent.click(screen.getByRole('button', { name: '重发此幕…' }));
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toBe('conflict'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calls).toHaveLength(1);
});

it('takes a stale single-frame render to the retained result without a resend option', async () => {
  const calls = mockFetch({
    [`POST /api/episodes/${episode.id}/render`]: Response.json(
      {
        kind: 'draft_delivery_conflict',
        review: { job_id: 'job_19', index: 3, state: 'failed', frame_number: 2 },
      },
      { status: 409 },
    ),
  });
  mount();
  fireEvent.click(screen.getByRole('button', { name: '单幕生成' }));
  const dialog = await screen.findByRole('dialog', { name: '第 2 幕已有结果，本次没有重新出图' });
  expect(dialog).toHaveTextContent('第 4 项已返回结果');
  expect(screen.queryByRole('button', { name: '确认重发' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看关联任务' }));
  expect(await screen.findByText('/jobs?job=job_19&item=3')).toBeVisible();
  expect(calls).toHaveLength(1);
});

it('a stale batch selection stops without opening a resend prompt', async () => {
  const calls = guardedRender();
  function Fill() {
    const render = useRenderEpisode();
    return (
      <button
        onClick={() =>
          render.mutate({ episodeId: episode.id, panel_ids: ['p0'] }, { onError: toastError })
        }
      >
        Fill
      </button>
    );
  }
  renderWithProviders(
    <>
      <Fill />
      <ConfirmHost />
    </>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Fill' }));
  await waitFor(() => expect(useToasts.getState().items[0]?.text).toContain('避免重复付费'));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calls).toHaveLength(1);
});
