import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { useSearchParams } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { useRender } from '../../api/production';
import { ConfirmHost } from '../../components/confirm';
import { job } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyIntents } from '../workshop/assemblyIntent';
import { fillMissing } from '../workshop/fillMissing';
import { RenderReceipts } from './RenderReceipts';
import { JobDetail } from './JobDetail';

const panels = [
  { id: 'p1', order: 1, prompt: '私人草稿' },
  { id: 'p0', order: 0 },
];
const storage = 'mio.unconfirmed-renders.v1';
const render = 'POST /api/episodes/ep_1/render';
const search = 'POST /api/episodes/ep_1/render-receipt';
const button = (name: string) => screen.getByRole('button', { name });
const lost = () => {
  throw new TypeError('Failed to fetch');
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem(storage);
});

function Studio() {
  const run = useRender('ep_1', panels);
  const [params] = useSearchParams();
  const selected = params.get('job');
  return (
    <>
      <RenderReceipts titles={new Map([['ep_1', '海岸来信']])} />
      {selected && <JobDetail id={selected} />}
      <button disabled={run.isPending} onClick={() => run.mutate({ panel_ids: ['p1'] })}>
        第二幕
      </button>
      <button disabled={run.isPending} onClick={() => run.mutate({ panel_ids: ['p0'] })}>
        第一幕
      </button>
      <button disabled={run.isPending} onClick={() => run.mutate({ panel_ids: null })}>
        整话
      </button>
      <p>{run.error?.message}</p>
      {run.isSuccess && <p>已提交</p>}
      <ConfirmHost />
    </>
  );
}

it('holds overlapping reruns across views while independent frames still work, and looks up only the original key', async () => {
  let checks = 0;
  const calls = mockFetch({
    [render]: (body: { panel_ids: string[] }) => (body.panel_ids?.[0] === 'p0' ? job : lost()),
    [search]: () => ({ job_id: ++checks === 1 ? null : job.id }),
    ['GET /api/jobs/' + job.id]: job,
  });
  const first = renderWithProviders(<Studio />);
  fireEvent.click(button('第二幕'));
  expect(await screen.findByText('海岸来信 · 第 2 幕')).toBeVisible();
  expect(localStorage.getItem(storage)).not.toMatch(/私人草稿|海岸来信/);
  const { idempotency_key } = calls[0].body as { idempotency_key: string };
  first.unmount();
  renderWithProviders(<Studio />);
  for (const name of ['整话', '第二幕']) {
    fireEvent.click(button(name));
    await waitFor(() => expect(screen.getByRole('listitem')).toHaveFocus());
    await waitFor(() => expect(button(name)).toBeEnabled());
  }
  expect(await screen.findByText(/本次没有重发/)).toBeVisible();
  expect(calls).toHaveLength(1);
  fireEvent.click(button('第一幕'));
  expect(await screen.findByText('已提交')).toBeVisible();
  fireEvent.click(button('查找原任务'));
  expect(await screen.findByText(/暂未找到/)).toBeVisible();
  fireEvent.click(button('再次查询'));
  const link = await screen.findByRole('link', { name: '打开原任务' });
  expect(link).toHaveAttribute('href', '/jobs?job=' + job.id);
  expect(calls.slice(2)).toEqual(
    Array(2).fill({
      method: 'POST',
      url: '/api/episodes/ep_1/render-receipt',
      body: { operation: 'render', idempotency_key },
    }),
  );
  fireEvent.click(link);
  await waitFor(() => expect(localStorage.getItem(storage)).toBeNull());
  expect(calls.filter((c) => c.url.endsWith('/render'))).toHaveLength(2);
});

it('keeps a recovered link if opening the original job fails, even on another visit', async () => {
  const calls = mockFetch({ [render]: lost, [search]: { job_id: 'job_missing' } });
  const first = renderWithProviders(<Studio />);
  fireEvent.click(button('第二幕'));
  fireEvent.click(await screen.findByRole('button', { name: '查找原任务' }));
  fireEvent.click(await screen.findByRole('link', { name: '打开原任务' }));
  await waitFor(() => expect(calls.at(-1)?.url).toBe('/api/jobs/job_missing'));
  first.unmount();
  renderWithProviders(<Studio />);
  expect(screen.getByRole('link', { name: '打开原任务' })).toHaveAttribute(
    'href',
    '/jobs?job=job_missing',
  );
  expect(calls).toHaveLength(3);
});

it.each([408, 502, 204])(
  'keeps an unconfirmed receipt on HTTP %i until a conscious dismissal',
  async (status) => {
    const calls = mockFetch({ [render]: () => new Response(null, { status }), [search]: lost });
    renderWithProviders(<Studio />);
    fireEvent.click(button('第二幕'));
    fireEvent.click(await screen.findByRole('button', { name: '查找原任务' }));
    expect(await screen.findByText(/暂时无法查询/)).toBeVisible();
    fireEvent.click(button('已核对'));
    fireEvent.click(await screen.findByRole('button', { name: '取消' }));
    fireEvent.click(await screen.findByRole('button', { name: '已核对' }));
    fireEvent.click(await screen.findByRole('button', { name: '移除提醒' }));
    await waitFor(() => expect(localStorage.getItem(storage)).toBeNull());
    expect(calls).toHaveLength(2);
    fireEvent.click(button('第二幕'));
    await screen.findByText('海岸来信 · 第 2 幕');
    expect(calls).toHaveLength(3);
    expect(calls[2].body).not.toEqual(calls[0].body);
  },
);

it.each([400, 403, 422])('allows correction after a definitive HTTP %i refusal', async (status) => {
  let sent = 0;
  const calls = mockFetch({
    [render]: () => (sent++ === 0 ? Response.json({ detail: '拒绝提交' }, { status }) : job),
  });
  renderWithProviders(<Studio />);
  fireEvent.click(button('第二幕'));
  await screen.findByText('拒绝提交');
  expect(localStorage.getItem(storage)).toBeNull();
  fireEvent.click(button('第二幕'));
  expect(await screen.findByText('已提交')).toBeVisible();
  expect(calls).toHaveLength(2);
});

it('keeps the consent-bound key when the confirmed request loses its receipt', async () => {
  const calls = mockFetch({
    [render]: (body: { confirm_uncertain?: boolean }) =>
      body.confirm_uncertain
        ? lost()
        : Response.json(
            { kind: 'canceled_after_send', frame_numbers: [2], review_version: 'request-v1' },
            { status: 409 },
          ),
    [search]: { job_id: null },
  });
  renderWithProviders(<Studio />);
  fireEvent.click(button('第二幕'));
  const consent = await screen.findByRole('button', { name: '确认重发' });
  expect(localStorage.getItem(storage)).toBeNull();
  fireEvent.click(consent);
  fireEvent.click(await screen.findByRole('button', { name: '查找原任务' }));
  await screen.findByText(/暂未找到/);
  expect(calls[1].body).toEqual({
    ...(calls[0].body as object),
    confirm_uncertain: true,
    review_version: 'request-v1',
  });
  expect(calls[2].body).toEqual({
    operation: 'render',
    idempotency_key: (calls[1].body as { idempotency_key: string }).idempotency_key,
  });
});

it('preserves a pending request on page exit and clears it if the receipt subsequently arrives', async () => {
  let finish!: (value: unknown) => void;
  const calls = mockFetch({
    [render]: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  renderWithProviders(<Studio />);
  fireEvent.click(button('第二幕'));
  await waitFor(() => expect(calls).toHaveLength(1));
  act(() => {
    window.dispatchEvent(new Event('pagehide'));
  });
  expect(screen.getByText('海岸来信 · 第 2 幕')).toBeVisible();
  finish(job);
  await screen.findByText('已提交');
  expect(localStorage.getItem(storage)).toBeNull();
});

it('treats a malformed blank-fill response as unknown and queries only the matching operation', async () => {
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': { panel_ids: ['p0'], job_id: 'wrong' },
    [search]: { job_id: null },
  });
  const result = await fillMissing(
    new AssemblyIntents(),
    's1',
    'ep_1',
    ['p1'],
    'configured',
    panels,
  );
  expect(result.failure?.batch).toEqual(['p1']);
  renderWithProviders(<Studio />);
  fireEvent.click(button('查找原任务'));
  await screen.findByText(/暂未找到/);
  expect(calls[1].body).toEqual({
    operation: 'render-missing',
    idempotency_key: (calls[0].body as { idempotency_key: string }).idempotency_key,
  });
  fireEvent.click(button('第二幕'));
  await screen.findByText(/本次没有重发/);
  expect(calls).toHaveLength(2);
});
