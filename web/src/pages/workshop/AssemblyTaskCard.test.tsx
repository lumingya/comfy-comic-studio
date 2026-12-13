import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { Job } from '../../api/types';
import { useContextMenu } from '../../components/ContextMenu';
import { useSelection } from '../../app/selection';
import type { DesktopContext } from '../../app/useDesktopSelection';
import { episode, job, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyTaskCard } from './AssemblyTaskCard';
import type { AssemblyActions } from './assemblyActions';
import { assemblyQueueState, useAssemblyTasks, type Task } from './assemblyTasks';
import { useAssemblyInteraction } from './assemblyInteraction';

const task: Task = {
  album: {
    ...series,
    status: 'draft',
    episode_count: 1,
    panel_count: episode.panels.length,
    adopted_count: 0,
    cover_auto: true,
    synopsis: '',
  },
  episode,
  jobs: [],
  recent: [],
  adopted: new Set(),
  state: 'standby',
  ready: true,
  position: 0,
  stopped: false,
};

afterEach(() => vi.unstubAllGlobals());

function Location() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}

function mountCard(current: Task) {
  const onStart = vi.fn();
  renderWithProviders(
    <>
      <Location />
      <AssemblyTaskCard
        task={current}
        overrides={[]}
        globalConcurrency={1}
        starting={false}
        dragging={false}
        drop={null}
        removing={false}
        onGripDown={vi.fn()}
        onStart={onStart}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />
    </>,
  );
  return onStart;
}

it.each([true, false])(
  'sends unresolved results to their original job without a render (adopted: %s)',
  async (adopted) => {
    const blocked: Job = { ...job, state: 'blocked', failed: 2, blocked: true, items: undefined };
    const history = Array.from({ length: 3 }, (_, index): Job => ({
      ...blocked,
      id: `new-${index}`,
      state: 'completed',
      blocked: false,
      failed: 0,
    }));
    const calls = mockFetch({
      'GET /api/jobs/job_1': {
        ...blocked,
        items: [
          { ...job.items![0], state: 'failed', sent: false },
          { ...job.items![1], input: { meta: { panel_id: 'p0' } } },
        ],
      },
    });
    const onStart = mountCard({
      ...task,
      state: 'running',
      episode: adopted ? episode : { ...episode, takes: [] },
      adopted: new Set(adopted ? ['p0'] : []),
      jobs: [blocked],
      recent: [...history, blocked],
    });
    const review = await screen.findByRole('button', { name: '到任务详情核对结果' });
    expect(screen.queryByRole('button', { name: '重试失败分幕' })).toBeNull();
    expect(screen.queryByRole('button', { name: '开始生成' })).toBeNull();
    if (adopted) expect(screen.getByRole('button', { name: '查看第 1 幕图片' })).toBeEnabled();
    const rerun = screen.getAllByRole('button', { name: adopted ? '单幕重跑' : '单幕生成' })[0];
    expect(rerun).toBeDisabled();
    fireEvent.click(rerun);
    fireEvent.click(review);
    expect(screen.getByText('/jobs?job=job_1')).toBeInTheDocument();
    expect(onStart).not.toHaveBeenCalled();
    expect(calls.filter((call) => call.method === 'POST')).toEqual([]);
  },
);

it('retries confirmed failures in place without starting another render', async () => {
  const failed: Job = { ...job, state: 'failed', failed: 1, items: undefined };
  const calls = mockFetch({
    'GET /api/jobs/job_1': {
      ...failed,
      items: [{ ...job.items![1], state: 'failed', sent: false }],
    },
    'POST /api/jobs/job_1/retry': job,
  });
  const onStart = mountCard({ ...task, state: 'failed', recent: [failed] });
  fireEvent.click(await screen.findByRole('button', { name: '重试失败分幕' }));
  await waitFor(() =>
    expect(calls.filter((call) => call.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/jobs/job_1/retry', body: { indexes: [1] } },
    ]),
  );
  expect(onStart).not.toHaveBeenCalled();
});

it('retries both original jobs once and keeps the button busy for the entire batch', async () => {
  const first: Job = { ...job, state: 'failed', failed: 1, items: undefined };
  const second = { ...first, id: 'job_2' };
  let finish!: (result: Job) => void;
  const pending = new Promise<Job>((resolve) => {
    finish = resolve;
  });
  const calls = mockFetch({
    'GET /api/jobs/job_1': {
      ...first,
      items: [{ ...job.items![0], state: 'failed', sent: false }],
    },
    'GET /api/jobs/job_2': {
      ...second,
      items: [{ ...job.items![1], state: 'failed', sent: false }],
    },
    'POST /api/jobs/job_1/retry': job,
    'POST /api/jobs/job_2/retry': () => pending,
  });
  const onStart = mountCard({
    ...task,
    state: 'failed',
    episode: { ...episode, takes: [] },
    recent: [first, second],
  });
  await screen.findByText('2 幕失败');
  const button = screen.getByRole('button', { name: '重试失败分幕' });
  fireEvent.click(button);
  await waitFor(() =>
    expect(calls.some((call) => call.url === '/api/jobs/job_2/retry')).toBe(true),
  );
  expect(button).toBeDisabled();
  fireEvent.click(button);
  finish(job);
  await waitFor(() => expect(button).toBeEnabled());
  expect(calls.filter((call) => call.method === 'POST')).toEqual([
    { method: 'POST', url: '/api/jobs/job_1/retry', body: { indexes: [0] } },
    { method: 'POST', url: '/api/jobs/job_2/retry', body: { indexes: [1] } },
  ]);
  expect(onStart).not.toHaveBeenCalled();
});

it('does not enable reruns when an active job cannot be checked', async () => {
  const calls = mockFetch({
    'GET /api/jobs/job_1': new Response(JSON.stringify({ detail: '任务暂不可读' }), {
      status: 503,
    }),
  });
  mountCard({ ...task, state: 'running', recent: [job], jobs: [job] });
  expect(await screen.findByRole('alert')).toHaveTextContent('任务暂不可读');
  fireEvent.click(screen.getByText('展开分幕进度与局部重跑'));
  expect(screen.getByRole('button', { name: '单幕生成' })).toBeDisabled();
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
});

it('excludes older blocked jobs from bulk start even after 300 newer jobs', async () => {
  const history = Array.from({ length: 300 }, (_, index) => ({
    id: `recent-${index}`,
    owner: 'another-episode',
    state: 'completed',
  }));
  let queried = false;
  const calls = mockFetch({
    'GET /api/series': [task.album],
    'GET /api/series/ser_1/episodes': { items: [{ id: episode.id }] },
    'GET /api/episodes/ep_1': episode,
    'GET /api/jobs': () => {
      if (queried) return [{ ...job, state: 'blocked', blocked: true, items: undefined }];
      queried = true;
      return history;
    },
  });
  function Harness() {
    const { tasks } = useAssemblyTasks(undefined);
    const queue = assemblyQueueState(tasks, undefined);
    return (
      <output>
        {tasks[0]?.ready ? `${queue.sequenceable.length} ready, ${tasks[0].jobs[0]?.id}` : '...'}
      </output>
    );
  }
  renderWithProviders(<Harness />);
  expect(await screen.findByText('0 ready, job_1')).toBeInTheDocument();
  expect(calls.some((call) => call.url.includes('active=true'))).toBe(true);
});

it('cancels task rename without saving and restores its trigger focus', () => {
  const calls = mockFetch({});
  renderWithProviders(
    <AssemblyTaskCard
      task={task}
      overrides={[]}
      globalConcurrency={1}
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
    />,
  );
  const trigger = screen.getByRole('button', { name: `重命名「${series.title}」` });
  fireEvent.click(trigger);
  const editor = screen.getByRole('textbox', { name: '重命名任务' });
  expect(editor).toHaveFocus();
  fireEvent.change(editor, { target: { value: 'Unsaved title' } });
  fireEvent.keyDown(editor, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: '重命名任务' })).toBeNull();
  expect(trigger).toHaveFocus();
  expect(screen.getByRole('heading', { name: series.title })).toBeVisible();
  expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
});

it('suppresses native title selection and releases capture when a drag is canceled', () => {
  const reorder = vi.fn();
  const actions = { reorder, removeTasks: vi.fn() } as unknown as AssemblyActions;
  function Harness() {
    const selection = useSelection([series.id]);
    const menu = useContextMenu<DesktopContext>();
    const { drag, onGripDown } = useAssemblyInteraction(
      [task],
      [series.id],
      selection,
      menu,
      actions,
      '',
    );
    return (
      <div>
        <div className="production-card-title" onPointerDown={(event) => onGripDown(event, task)}>
          <h2>{series.title}</h2>
        </div>
        <output>{drag ? 'dragging' : 'idle'}</output>
      </div>
    );
  }
  render(<Harness />);
  const title = screen.getByRole('heading');
  const grip = title.parentElement!;
  const capture = vi.fn();
  const release = vi.fn();
  grip.setPointerCapture = capture;
  grip.hasPointerCapture = () => true;
  grip.releasePointerCapture = release;
  const press = new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 });
  Object.defineProperty(press, 'pointerId', { value: 7 });
  fireEvent(title, press);
  expect(press.defaultPrevented).toBe(true);
  expect(capture).toHaveBeenCalledWith(7);
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(release).toHaveBeenCalledWith(7);
  expect(screen.getByText('idle')).toBeVisible();
  expect(reorder).not.toHaveBeenCalled();
});
