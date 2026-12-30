import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useSelection } from '../../app/selection';
import { ContextMenu } from '../../components/ContextMenu';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import * as messages from '../../components/toast';
import { AssemblyTaskActions } from './AssemblyTaskActions';
import { AssemblyToolbar, ConcurrencyInput } from './AssemblyToolbar';
import { useAssemblyActions, type AssemblyActions } from './assemblyActions';
import { useAssemblyMenus } from './assemblyMenus';
import type { Task } from './assemblyTasks';
import { productionEpisode, renderJob, renderItem } from './productionFixtures.testdata';

const episode = productionEpisode([], false);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function task(state: Task['state']): Task {
  return {
    album: {
      ...series,
      status: 'draft',
      episode_count: 1,
      imported_episode_count: 0,
      panel_count: episode.panels.length,
      adopted_count: state === 'done' ? episode.panels.length : 0,
      cover_auto: false,
      generating: state === 'running' || state === 'paused',
      synopsis: '',
    },
    episode,
    jobs: [],
    recent: [],
    adopted: new Set(state === 'done' ? episode.panels.map((panel) => panel.id!) : []),
    state,
    ready: true,
    position: 0,
    stopped: false,
  };
}

function queueActions() {
  return {
    act: { isPending: false, mutate: vi.fn() },
    queueRun: vi.fn(),
    pauseAll: vi.fn(),
    resumeAll: vi.fn(),
    cancelAll: vi.fn(),
  } as unknown as AssemblyActions;
}

function mount(value: number | null) {
  const onCommit = vi.fn();
  render(
    <ConcurrencyInput
      value={value}
      placeholder="auto"
      caption="Concurrency"
      label="Concurrency"
      hint="Concurrency"
      onCommit={onCommit}
    />,
  );
  return { input: screen.getByRole('spinbutton'), onCommit };
}

describe('ConcurrencyInput', () => {
  it.each([2, null])('cancels an edit back to %s without saving it on blur', (saved) => {
    const { input, onCommit } = mount(saved);
    input.focus();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(input).toHaveValue(saved);
    expect(input).not.toHaveFocus();
    expect(onCommit).not.toHaveBeenCalled();

    input.focus();
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('still commits a new value with Enter', () => {
    const { input, onCommit } = mount(2);
    input.focus();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(input).not.toHaveFocus();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(5);
  });
});

describe('AssemblyToolbar', () => {
  it('keeps setup available in an empty queue without disabled batch controls', () => {
    const actions = {
      act: { isPending: false, mutate: vi.fn() },
      queueRun: vi.fn(),
      pauseAll: vi.fn(),
      resumeAll: vi.fn(),
      cancelAll: vi.fn(),
    } as unknown as AssemblyActions;
    renderWithProviders(
      <AssemblyToolbar
        tasks={[]}
        queue={{
          id: 'default',
          order: [],
          lane: [],
          lane_tokens: {},
          paused: false,
          active: null,
          active_job: null,
          concurrency: null,
          notices: {},
          updated_at: '',
          fault: null,
          auto_concurrency: 2,
        }}
        actions={actions}
      />,
    );
    expect(screen.queryByRole('button', { name: '按顺序开始生成' })).toBeNull();
    expect(screen.getByRole('button', { name: '开箱检查' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '生成设置' })).toBeVisible();
    expect(screen.queryByText(/等待你的安排|0 个生成任务/)).toBeNull();
    expect(screen.queryByRole('spinbutton', { name: '全局默认分幕并发' })).toBeNull();
    expect(screen.queryByRole('button', { name: '更多队列操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '全部暂停' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取消全部生成…' })).not.toBeInTheDocument();
  });

  it.each([
    ['running', false, '全部暂停', 'pauseAll'],
    ['paused', true, '全部继续', 'resumeAll'],
  ] as const)('keeps %s queue controls available', async (state, paused, label, action) => {
    const item = { ...task(state), position: 1 };
    const actions = queueActions();
    renderWithProviders(
      <AssemblyToolbar tasks={[item]} queue={{ paused } as never} actions={actions} />,
    );
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(actions[action]).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: '取消全部生成…' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多队列操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '取消全部生成…' }));
    expect(actions.cancelAll).toHaveBeenCalledOnce();
  });

  it('keeps pause available during a wait without claiming generation has started', () => {
    const current = task('queued');
    current.jobs = [renderJob('backoff', 'running', [renderItem(0, 'p0', 'pending')])];
    const actions = queueActions();
    renderWithProviders(
      <AssemblyToolbar tasks={[current]} queue={{ paused: true } as never} actions={actions} />,
    );
    expect(screen.getByText('1 本画册排队中')).toBeVisible();
    expect(screen.queryByRole('button', { name: '按顺序开始生成' })).toBeNull();
    expect(screen.queryByText(/正在生成|本生成中|本排队中|队列已暂停/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全部暂停' }));
    expect(actions.pauseAll).toHaveBeenCalledOnce();
  });

  it('counts each album once when a different chapter is running and other albums are queued', () => {
    const active = task('running');
    const pending = renderJob('later', 'queued', [renderItem(0, 'p0', 'pending')]);
    const running = renderJob('live', 'running', [renderItem(0, 'p0', 'running')]);
    const serial = serialTask(0);
    active.chapters = serial.chapters!.map((chapter, i) => ({
      ...chapter,
      jobs: [i ? running : pending],
    }));
    const next = { ...task('queued'), jobs: [pending] };
    renderWithProviders(
      <AssemblyToolbar tasks={[active, next]} queue={undefined} actions={queueActions()} />,
    );
    expect(screen.getByText('正在生成一本画册')).toBeVisible();
    expect(screen.getByText('1 本排队中')).toBeVisible();
    expect(screen.queryByText(/本生成中/)).toBeNull();
  });

  it('counts unresolved albums separately and offers no ineffective pause or resume', () => {
    const blocked = renderJob('j', 'blocked', [renderItem(0, 'p0', 'uncertain')]);
    renderWithProviders(
      <AssemblyToolbar
        tasks={[{ ...task('running'), jobs: [blocked] }]}
        queue={undefined}
        actions={queueActions()}
      />,
    );
    expect(screen.getByText('有结果需要核对')).toBeVisible();
    expect(screen.getByText('1 本待核对')).toBeVisible();
    expect(screen.queryByRole('button', { name: /全部暂停|全部继续/ })).toBeNull();
  });

  it('counts a pending save in another chapter and excludes the album from clear finished', async () => {
    const current = serialTask(0);
    current.chapters![1].state = 'savePending';
    renderWithProviders(
      <AssemblyToolbar tasks={[current]} queue={undefined} actions={queueActions()} />,
    );
    expect(screen.getByText('有结果等待保存')).toBeVisible();
    expect(screen.getByText('1 本待保存')).toBeVisible();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多队列操作' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '清空已完成' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('clears completed tasks from the overflow without deleting their albums', async () => {
    const calls = mockFetch({ 'PATCH /api/series/ser_1': { ...series, status: 'active' } });
    const notify = vi.spyOn(messages, 'toast');
    renderWithProviders(
      <AssemblyToolbar tasks={[task('done')]} queue={undefined} actions={queueActions()} />,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: '更多队列操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '清空已完成 (1)' }));
    await waitFor(() => expect(notify).toHaveBeenCalled());
    expect(calls).toEqual([
      { method: 'PATCH', url: '/api/series/ser_1', body: { status: 'active' } },
    ]);
  });
});

function serialTask(selected: 0 | 1): Task {
  const current = task('done');
  const chapters = [3, 7].map((order) => ({
    episode: { ...episode, id: `ep_${order}`, order },
    jobs: [],
    adopted: current.adopted,
    state: current.state,
    uncertain: false,
    needsAttention: false,
  }));
  return {
    ...current,
    album: { ...current.album, episode_count: 2 },
    episode: chapters[selected].episode,
    chapters,
  };
}

function TaskButtons({ current }: { current: Task }) {
  const location = useLocation();
  return (
    <>
      <output>{location.pathname + location.search}</output>
      <AssemblyTaskActions
        task={current}
        starting={false}
        globalConcurrency={2}
        removing={false}
        onStart={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />
    </>
  );
}

function TaskMenu({ tasks }: { tasks: Task[] }) {
  const location = useLocation();
  const [checked, setChecked] = useState(false);
  const ids = tasks.map((item) => item.album.id);
  const selection = useSelection(ids);
  const actions = useAssemblyActions(tasks, undefined, selection);
  const groups = useAssemblyMenus(tasks, undefined, selection, actions, vi.fn());
  return (
    <>
      <output>{location.pathname + location.search}</output>
      <ContextMenu x={0} y={0} groups={groups({ ids, target: document.body })} onClose={vi.fn()} />
      <button
        type="button"
        onClick={() => void actions.cloneTasks(ids).then(() => setChecked(true))}
      >
        {checked ? 'finished' : 'clone directly'}
      </button>
    </>
  );
}

describe('AssemblyTaskActions', () => {
  function mountActions(current: Task) {
    renderWithProviders(
      <>
        <TaskButtons current={current} />
        <TaskMenu tasks={[current]} />
      </>,
    );
  }

  it.each([
    { panels: [{}, {}, {}], label: '开始生成' },
    { panels: [{ asset_id: 'a' }, { asset_id: 'b' }, {}], label: '生成其余 1 幕' },
    { panels: [{ has_candidate: true }, {}, {}], label: '生成其余 2 幕' },
    { panels: [{ has_candidate: true }, { locked: true }, {}], label: '生成其余 1 幕' },
  ])('labels the card and context menu by startable frames for $panels', ({ panels, label }) => {
    const current = task('standby');
    current.episode = {
      ...episode,
      panels: panels.map((panel, order) => ({
        ...episode.panels[0],
        id: `p${order}`,
        order,
        ...panel,
      })),
    };
    current.adopted = new Set(current.episode.panels.filter((p) => p.asset_id).map((p) => p.id));
    mountActions(current);
    expect(screen.getByRole('button', { name: label })).toBeEnabled();
    expect(screen.getByRole('menuitem', { name: label })).toBeEnabled();
  });

  it('keeps both destinations after the remaining-frame action and labels the overflow', () => {
    const current = task('standby');
    current.episode = productionEpisode();
    current.adopted.add(current.episode.panels[0].id);
    renderWithProviders(<TaskButtons current={current} />);

    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      '生成其余 1 幕',
      '挑选画面',
      '查看画册',
      '更多任务操作',
    ]);
    fireEvent.click(screen.getByRole('button', { name: '挑选画面' }));
    expect(screen.getByText(`/workshop/assembly/${episode.id}`)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '查看画册' }));
    expect(screen.getByText(`/gallery/ser_1?ep=${episode.id}`)).toBeVisible();
  });

  it('keeps cancellation in the menu when a blocked task has no primary action', async () => {
    const current = task('running');
    current.jobs = [renderJob('j', 'blocked', [renderItem(0, 'p0', 'uncertain')])];
    renderWithProviders(<TaskButtons current={current} />);

    expect(screen.getByRole('button', { name: '挑选画面' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '查看画册' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /暂停派发|继续生成|取消本轮/ })).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: '更多任务操作' }), { key: 'Enter' });
    expect(await screen.findByRole('menuitem', { name: '取消本轮生成…' })).toBeEnabled();
  });

  it('promotes View Album as the primary button on completed tasks', () => {
    mountActions(task('done'));
    expect(screen.queryByRole('button', { name: /开始生成|生成其余/ })).toBeNull();
    expect(screen.queryByRole('menuitem', { name: /开始生成|生成其余/ })).toBeNull();
    const readButtons = screen.getAllByRole('button', { name: '查看画册' });
    expect(readButtons).toHaveLength(1);
    expect(readButtons[0]).toBeEnabled();
    expect(readButtons[0]).not.toHaveClass('ghost');
  });

  it.each(['done', 'standby'] as const)('reads the selected chapter while %s', async (state) => {
    const calls = mockFetch({});
    renderWithProviders(<TaskButtons current={{ ...serialTask(1), state }} />);
    fireEvent.keyDown(screen.getByRole('button', { name: '更多任务操作' }), { key: 'Enter' });
    const clone = await screen.findByRole('menuitem', { name: /克隆.*只能克隆第一话/ });
    expect(clone).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(clone);
    fireEvent.keyDown(clone, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '查看画册' }));
    expect(screen.getByText('/gallery/ser_1?ep=ep_7')).toBeVisible();
    expect(calls).toHaveLength(0);
  });

  it('allows cloning the first live chapter even after earlier episodes were deleted', async () => {
    const calls = mockFetch({ 'POST /api/workshop/tasks/ser_1/clone': { series, episode } });
    renderWithProviders(<TaskButtons current={serialTask(0)} />);
    fireEvent.keyDown(screen.getByRole('button', { name: '更多任务操作' }), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: '克隆' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe('/api/workshop/tasks/ser_1/clone');
  });

  it('uses the chapter for reading from the context menu and explains the clone restriction', () => {
    renderWithProviders(<TaskMenu tasks={[serialTask(1)]} />);
    expect(screen.getByRole('menuitem', { name: /克隆.*只能克隆第一话/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('menuitem', { name: '查看画册' }));
    expect(screen.getByText('/gallery/ser_1?ep=ep_7')).toBeVisible();
  });

  it('opens a returned image from the context menu without suggesting a duplicate render', () => {
    const current = task('savePending');
    current.recent = [
      renderJob('saved', 'failed', [{ ...renderItem(3, 'p0', 'failed'), save_pending: true }]),
    ];
    current.episode = productionEpisode(current.recent, false);
    current.episode.panels[1].locked = true;
    renderWithProviders(<TaskMenu tasks={[current]} />);
    expect(screen.queryByRole('menuitem', { name: /开始生成|生成其余/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: '到任务详情保存' }));
    expect(screen.getByText('/jobs?job=saved&item=3')).toBeVisible();
  });

  it('refuses the whole clone batch if one selection would copy the wrong episode', async () => {
    const calls = mockFetch({});
    const other = task('done');
    other.album.id = 'ser_2';
    renderWithProviders(<TaskMenu tasks={[other, serialTask(1)]} />);
    expect(screen.getByRole('menuitem', { name: /克隆 2 本.*只能克隆第一话/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'clone directly' }));
    expect(await screen.findByText('finished')).toBeVisible();
    expect(calls).toHaveLength(0);
  });
});
