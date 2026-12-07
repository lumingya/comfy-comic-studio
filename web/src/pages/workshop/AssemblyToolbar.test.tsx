import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import * as messages from '../../components/toast';
import { AssemblyTaskActions } from './AssemblyTaskActions';
import { AssemblyToolbar, ConcurrencyInput } from './AssemblyToolbar';
import type { AssemblyActions } from './assemblyActions';
import type { Task } from './assemblyTasks';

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
      panel_count: episode.panels.length,
      adopted_count: state === 'done' ? episode.panels.length : 0,
      cover_auto: false,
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
  it('groups idle controls cleanly without flat disabled transport buttons', () => {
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
    expect(screen.getByRole('button', { name: '按顺序开始生成' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '开箱检查' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更多队列操作' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '全局暂停' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '停止全部' })).not.toBeInTheDocument();
  });

  it.each([
    ['running', false, '全局暂停', 'pauseAll'],
    ['paused', true, '继续生成', 'resumeAll'],
  ] as const)('keeps %s queue controls available', (state, paused, label, action) => {
    const item = { ...task(state), position: 1 };
    const actions = queueActions();
    renderWithProviders(
      <AssemblyToolbar tasks={[item]} queue={{ paused } as never} actions={actions} />,
    );
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(actions[action]).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '停止全部' }));
    expect(actions.cancelAll).toHaveBeenCalledOnce();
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

describe('AssemblyTaskActions', () => {
  it('promotes View Album as the primary button on completed tasks', () => {
    const task: Task = {
      album: {
        ...series,
        episode_count: 1,
        panel_count: 1,
        adopted_count: 1,
        cover_auto: false,
        synopsis: '',
      },
      episode,
      jobs: [],
      recent: [],
      adopted: new Set(['p1']),
      state: 'done',
      ready: true,
      position: 0,
      stopped: false,
    };
    renderWithProviders(
      <AssemblyTaskActions
        task={task}
        starting={false}
        globalConcurrency={2}
        removing={false}
        onStart={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onStop={vi.fn()}
        onDequeue={vi.fn()}
        onRemove={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: '开始生成' })).toBeNull();
    const readButtons = screen.getAllByRole('button', { name: '查看画册' });
    expect(readButtons).toHaveLength(1);
    expect(readButtons[0]).toBeEnabled();
    expect(readButtons[0]).not.toHaveClass('ghost');
  });
});
