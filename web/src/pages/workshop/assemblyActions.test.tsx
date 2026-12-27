import { fireEvent, renderHook, screen, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import type { QueueStatus } from '../../api/types';
import { useSelection } from '../../app/selection';
import { ConfirmHost } from '../../components/confirm';
import * as confirmations from '../../components/confirm';
import { ContextMenu } from '../../components/ContextMenu';
import * as notifications from '../../components/toast';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyTaskActions } from './AssemblyTaskActions';
import { useAssemblyActions } from './assemblyActions';
import { useAssemblyMenus } from './assemblyMenus';
import { access, assemblyQueueState, type Task } from './assemblyTasks';
import { productionEpisode, renderItem, renderJob } from './productionFixtures.testdata';
import type { ProductionJob } from './taskProgress';

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.removeItem('mio.unconfirmed-renders.v1');
  vi.unstubAllGlobals();
});

function currentTask(id: string, ...jobs: ProductionJob[]): Task {
  const episode = productionEpisode(jobs, false);
  return {
    album: {
      ...series,
      id,
      status: 'draft',
      episode_count: 1,
      imported_episode_count: 0,
      panel_count: episode.panels.length,
      adopted_count: 0,
      cover_auto: false,
      generating: !!jobs.length,
      synopsis: '',
    },
    episode,
    jobs,
    recent: jobs,
    adopted: new Set(),
    state: jobs.length ? 'running' : 'standby',
    ready: true,
    position: 0,
    stopped: false,
  };
}

const activeJob = (id: string) =>
  renderJob(id, 'running', [renderItem(0, 'p0', 'running'), renderItem(1, 'p1', 'pending')]);
const current = currentTask('book', activeJob('chapter'));
const blocked = renderJob('review', 'blocked', [
  renderItem(0, 'p0', 'uncertain'),
  renderItem(1, 'p1', 'pending'),
]);
const held = renderJob('held', 'paused', [renderItem(0, 'p0', 'pending')]);

function Controls({ tasks, context = false }: { tasks: Task[]; context?: boolean }) {
  const [showMenu, setShowMenu] = useState(context);
  const ids = tasks.map(({ album }) => album.id);
  const selection = useSelection(ids);
  const actions = useAssemblyActions(tasks, undefined, selection);
  const menu = useAssemblyMenus(tasks, undefined, selection, actions, vi.fn());
  const [task] = tasks;
  return (
    <>
      <ConfirmHost />
      {showMenu ? (
        <ContextMenu
          x={0}
          y={0}
          groups={menu({ ids, target: document.body })}
          onClose={() => setShowMenu(false)}
        />
      ) : (
        <AssemblyTaskActions
          task={task}
          starting={false}
          globalConcurrency={2}
          removing={actions.bulkBusy}
          onStart={vi.fn()}
          onPause={() => actions.run(actions.jobs([task], 'pause'))}
          onResume={() => actions.run(actions.jobs([task], 'resume'))}
          onStop={() => void actions.cancelTasks([task])}
          onDequeue={vi.fn()}
          onRemove={vi.fn()}
        />
      )}
    </>
  );
}

it('keeps pause in the card and requires confirmation before discarding any pending result', async () => {
  const calls = mockFetch({ 'POST /api/jobs/chapter/cancel': {} });
  renderWithProviders(<Controls tasks={[current]} />);
  expect(screen.getByRole('button', { name: '暂停派发' })).toHaveAttribute(
    'title',
    expect.stringContaining('保存'),
  );
  expect(screen.queryByRole('button', { name: /取消本轮/ })).toBeNull();
  const open = async () => {
    fireEvent.keyDown(screen.getByRole('button', { name: '更多任务操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /取消本轮/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('仍可能计费');
  };
  await open();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(calls).toHaveLength(0);
  await open();
  fireEvent.click(screen.getByRole('button', { name: '确认取消生成' }));
  await waitFor(() => expect(calls.map((c) => c.url)).toEqual(['/api/jobs/chapter/cancel']));
});

it.each([false, true])(
  'confirms cancellation of selected chapters only from the context menu (multiple: %s)',
  async (multiple) => {
    const calls = mockFetch({
      'POST /api/jobs/chapter/cancel': {},
      'POST /api/jobs/held/cancel': {},
    });
    const chapters = ['chapter', 'hidden'].map((id) => ({
      episode: { ...current.episode!, id, title: id },
      jobs: [activeJob(id)],
      adopted: new Set<string>(),
      state: 'running' as const,
      uncertain: false,
      needsAttention: false,
    }));
    const tasks = [{ ...current, chapters, episode: chapters[0].episode } as Task];
    if (multiple) tasks.push(currentTask('another', held), currentTask('idle'));
    renderWithProviders(<Controls tasks={tasks} context />);
    fireEvent.click(screen.getByRole('menuitem', { name: /^取消.*本轮/ }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(multiple ? '2 本' : 'chapter');
    expect(calls).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: '确认取消生成' }));
    await waitFor(() =>
      expect(calls.map((c) => c.url).sort()).toEqual(
        multiple
          ? ['/api/jobs/chapter/cancel', '/api/jobs/held/cancel']
          : ['/api/jobs/chapter/cancel'],
      ),
    );
  },
);

it.each([false, true])(
  'hides ineffective pause and resume for a blocked job, even with a pause flag (%s)',
  (paused) => {
    const task = currentTask('review', { ...blocked, paused });
    expect(access(task)).toMatchObject({ canPause: false, canResume: false, canStop: true });
    expect(assemblyQueueState([task], undefined)).toMatchObject({
      blocked: [task],
      running: [],
      canPause: false,
      canResume: false,
      canCancel: true,
    });
    renderWithProviders(<Controls tasks={[task]} />);
    expect(screen.queryByRole('button', { name: /暂停派发|继续生成|开始生成/ })).toBeNull();
  },
);

it('resumes a separate paused job without resuming blocked work in the same chapter', async () => {
  const calls = mockFetch({ 'POST /api/jobs/held/resume': {} });
  const task = currentTask('mixed', blocked, held);
  renderWithProviders(<Controls tasks={[task]} />);
  fireEvent.click(screen.getByRole('button', { name: '继续生成' }));
  await waitFor(() => expect(calls.map((c) => c.url)).toEqual(['/api/jobs/held/resume']));
});

function globalControls(queue: Partial<QueueStatus>, tasks = [current]) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return renderHook(
    () => {
      const selection = useSelection(tasks.map((task) => task.album.id));
      return useAssemblyActions(tasks, queue as QueueStatus, selection);
    },
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
          <MemoryRouter>{children}</MemoryRouter>
        </QueryClientProvider>
      ),
    },
  ).result;
}

it('submits just the independent missing panel when another has a result to save', async () => {
  const task = currentTask('album');
  const save = renderJob('retained', 'failed', [
    { ...renderItem(1, 'p0', 'failed'), save_pending: true },
  ]);
  task.episode!.jobs = task.recent = [save];
  task.state = 'savePending';
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': { job_id: 'abc', panel_ids: ['p1'] },
  });
  const controls = globalControls({}, [task]);
  await act(async () => controls.current.startTask(task));
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toEqual({
    series_id: 'album',
    panel_ids: ['p1'],
    candidates: null,
    idempotency_key: expect.any(String),
  });
});

it('fills only selected blanks alongside a running frame and respects a queued album', async () => {
  const task = currentTask('album');
  const active = renderJob('running', 'running', [renderItem(0, 'p0', 'running')]);
  task.episode!.jobs = task.recent = task.jobs = [active];
  task.state = 'running';
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': { job_id: 'new', panel_ids: ['p1'] },
  });
  const controls = globalControls({}, [task]);
  await act(async () => controls.current.startTask(task));
  await act(async () => controls.current.startTask({ ...task, position: 1 }, ['p1']));
  expect(calls).toHaveLength(0);
  await act(async () => controls.current.startTask(task, ['p0', 'p1']));
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toEqual({
    series_id: 'album',
    panel_ids: ['p1'],
    candidates: null,
    idempotency_key: expect.any(String),
  });
});

it('stops a stale start request at a save conflict even if the user opens the other job', async () => {
  const task = currentTask('album');
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': Response.json(
      {
        kind: 'draft_delivery_conflict',
        review: { job_id: 'job_19', index: 3, state: 'failed', frame_number: 1 },
      },
      { status: 409 },
    ),
  });
  const confirm = vi.spyOn(confirmations, 'confirm').mockResolvedValue(true);
  const controls = globalControls({}, [task]);
  await act(async () => controls.current.startTask(task));
  expect(confirm).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      title: '第 1 幕已有结果，本次没有重新出图',
      confirmLabel: '查看关联任务',
    }),
  );
  expect(calls).toHaveLength(1);
  expect(controls.current.starting.size).toBe(0);
});

it('never escalates a conditional start to resending a canceled request, even for a single frame', async () => {
  const task = currentTask('album');
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': Response.json(
      {
        kind: 'canceled_after_send',
        frame_numbers: [1],
        review_version: 'old',
        detail: '请核对原请求',
      },
      { status: 409 },
    ),
  });
  const confirm = vi.spyOn(confirmations, 'confirm').mockResolvedValue(true);
  const controls = globalControls({}, [task]);
  await act(async () => controls.current.startTask(task, ['p0']));
  expect(confirm).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
  expect(calls[0].body).toMatchObject({ panel_ids: ['p0'] });
  expect(controls.current.report[0].failure?.error).toMatchObject({ message: '请核对原请求' });
});

it('keeps the key for a lost receipt and ignores overlapping clicks before a render', async () => {
  const task = currentTask('album');
  let attempt = 0;
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': () => {
      if (++attempt === 1) throw new Error('lost');
      return { job_id: 'ok', panel_ids: ['p0', 'p1'] };
    },
  });
  const controls = globalControls({}, [task]);
  await act(async () => {
    await Promise.all([controls.current.startMany([task]), controls.current.startTask(task)]);
  });
  expect(calls).toHaveLength(1);
  expect(controls.current.report[0].failure?.error).toMatchObject({ message: 'lost' });
  act(() => controls.current.closeReport());
  await act(async () => controls.current.startTask(task));
  expect(calls).toHaveLength(2);
  expect(calls[1].body).toEqual(calls[0].body);
  expect(controls.current.report).toHaveLength(0);
});

it('accounts for accepted and skipped frames, then stops the chapter on a missing batch receipt', async () => {
  const task = currentTask('album');
  const first = task.episode!.panels[0];
  task.episode!.panels = Array.from({ length: 1025 }, (_, i) => ({
    ...first,
    id: 'p' + i,
    order: i,
  }));
  const calls = mockFetch({
    'POST /api/episodes/ep_1/render-missing': ({ panel_ids }: { panel_ids: string[] }) => {
      if (panel_ids[0] !== 'p0') throw new Error('lost');
      return { job_id: 'first', panel_ids: panel_ids.slice(1) };
    },
  });
  const controls = globalControls({}, [task]);
  await act(async () => controls.current.startTask(task));
  expect(calls).toHaveLength(2);
  const [result] = controls.current.report;
  expect(result).toMatchObject({ queued: 511, skipped: ['p0'], failure: { remaining: 1 } });
  expect(result.failure?.batch[0]).toBe('p512');
  expect(result.failure?.batch).toHaveLength(512);
});
it.each(['pause', 'cancel'] as const)(
  'waits for the lane before %s and includes an unpolled active job once',
  async (action) => {
    let release!: (value: object) => void;
    const receipt = new Promise<object>((resolve) => {
      release = resolve;
    });
    const calls = mockFetch({
      'POST /api/workshop/queue/pause': () => receipt,
      'POST /api/workshop/queue/clear': {},
      [`POST /api/jobs/chapter/${action}`]: {},
      [`POST /api/jobs/just_started/${action}`]: {},
    });
    vi.spyOn(confirmations, 'confirm').mockResolvedValue(true);
    const controls = globalControls({ lane: ['next'], paused: false });
    let pending!: Promise<void>;
    act(() => {
      pending = action === 'cancel' ? controls.current.cancelAll() : controls.current.pauseAll();
    });
    await waitFor(() => expect(calls.map((c) => c.url)).toEqual(['/api/workshop/queue/pause']));
    await act(async () => {
      release({ paused: true, active_job: 'just_started' });
      await pending;
    });
    const lane = ['/api/workshop/queue/pause'];
    if (action === 'cancel') lane.push('/api/workshop/queue/clear');
    expect(calls.slice(0, lane.length).map((c) => c.url)).toEqual(lane);
    expect(
      calls
        .slice(lane.length)
        .map((c) => c.url)
        .sort(),
    ).toEqual([`/api/jobs/chapter/${action}`, `/api/jobs/just_started/${action}`]);
  },
);

it('does not cancel a single running job if clearing the lane fails', async () => {
  const calls = mockFetch({
    'POST /api/workshop/queue/clear': new Response(JSON.stringify({ detail: 'queue changed' }), {
      status: 409,
    }),
  });
  const notify = vi.spyOn(notifications, 'toastError').mockImplementation(() => {});
  const confirm = vi.spyOn(confirmations, 'confirm').mockResolvedValue(true);
  const controls = globalControls({ lane: ['next'], paused: true, active_job: 'chapter' });
  await act(async () => controls.current.cancelAll());
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      description: expect.stringContaining('仍可能计费'),
      danger: true,
    }),
  );
  expect(calls.map((c) => c.url)).toEqual(['/api/workshop/queue/clear']);
  expect(notify).toHaveBeenCalledOnce();
  expect(controls.current.controllingAll).toBe(false);
});

it('deduplicates the active receipt across chapters and does not pause blocked work', async () => {
  const calls = mockFetch({
    'POST /api/workshop/queue/pause': { paused: true, active_job: 'chapter' },
    'POST /api/jobs/chapter/pause': {},
  });
  const controls = globalControls({ lane: ['next'], active_job: 'chapter' }, [
    current,
    currentTask('review', blocked),
  ]);
  await act(async () => controls.current.pauseAll());
  expect(calls.map((c) => c.url)).toEqual(['/api/workshop/queue/pause', '/api/jobs/chapter/pause']);
});

it.each(['completed', 'blocked'])(
  'rechecks the previous lane job before canceling when it became %s',
  async (state) => {
    const calls = mockFetch({
      'POST /api/workshop/queue/pause': { paused: true, active_job: 'just_started' },
      'POST /api/workshop/queue/clear': {},
      'GET /api/jobs/chapter': { state },
      'POST /api/jobs/just_started/cancel': {},
      'POST /api/jobs/chapter/cancel': {},
    });
    vi.spyOn(confirmations, 'confirm').mockResolvedValue(true);
    const controls = globalControls({ lane: ['next'], active_job: 'chapter' });
    await act(async () => controls.current.cancelAll());
    const urls = calls.map((c) => c.url);
    expect(urls).toContain('/api/jobs/chapter');
    expect(urls).toContain('/api/jobs/just_started/cancel');
    expect(urls.includes('/api/jobs/chapter/cancel')).toBe(state === 'blocked');
  },
);

it('does not release the sequential lane until all chapter resumes succeed', async () => {
  const calls = mockFetch({
    'POST /api/jobs/held/resume': {},
    'POST /api/workshop/queue/resume': {},
  });
  const controls = globalControls({ lane: ['next'], paused: true, active_job: 'held' }, [
    currentTask('book', held, { ...blocked, paused: true }),
  ]);
  await act(async () => controls.current.resumeAll());
  expect(calls.map((c) => c.url)).toEqual(['/api/jobs/held/resume', '/api/workshop/queue/resume']);
});
