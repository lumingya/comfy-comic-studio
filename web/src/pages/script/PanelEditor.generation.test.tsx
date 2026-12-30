import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useUI } from '../../app/ui-store';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { PanelEditor } from './PanelEditor';

vi.mock('../../app/renderRoute', () => ({
  useRenderRoute: () => ({ state: 'online', kind: 'local' }),
}));

afterEach(() => vi.unstubAllGlobals());

function mount(items: object[]) {
  useUI.setState({ inspectorOpen: false });
  const submit = vi.fn(async () => {});
  const calls = mockFetch({
    'GET /api/episodes/ep_1/render-status': [
      { id: 'original', owner: episode.id, state: 'running', items },
    ],
    'POST /api/episodes/ep_1/takes/t2/adopt': episode,
  });
  renderWithProviders(
    <PanelEditor
      render={{ isPending: false, submit }}
      episode={episode}
      panel={episode.panels[0]}
      series={series}
      index={0}
      onDelete={vi.fn()}
      onDuplicate={vi.fn()}
    />,
  );
  return { submit, calls };
}

function tryGeneration(button: HTMLElement) {
  fireEvent.click(button);
  const title = screen.getByLabelText(i18n.t('classic.editor.title'));
  fireEvent.keyDown(title, { key: 'Enter', ctrlKey: true });
  fireEvent.keyDown(title, { key: 'Enter', metaKey: true });
}

it.each([
  { wait: { retry_after: Date.now() / 1000 + 600 }, reason: /后自动重试/ },
  { wait: { error: { kind: 'cloud', message: 'HTTP 429' } }, reason: /等待重试.*HTTP 429/ },
  { wait: { waiting_for: ['p1'] }, reason: /等待第 2 幕的参考图/ },
])('blocks button and shortcuts while this panel waits for $reason', async ({ wait, reason }) => {
  const { submit } = mount([{ idx: 4, panel_id: 'p0', state: 'pending', ...wait }]);
  const link = await screen.findByRole('link', { name: /查看关联任务/ });
  expect(link).toHaveAccessibleName(reason);
  expect(link).toHaveAttribute('href', '/jobs?job=original&item=4');
  const button = screen.getByRole('button', { name: '排队中' });
  expect(button).toBeDisabled();
  expect(button).not.toHaveAttribute('title');
  tryGeneration(button);
  expect(submit).not.toHaveBeenCalled();
});

it('still lets the author adopt an existing candidate while waiting', async () => {
  const { calls } = mount([{ idx: 4, panel_id: 'p0', state: 'pending', waiting_for: ['p1'] }]);
  await screen.findByRole('button', { name: '排队中' });
  fireEvent.click(screen.getByRole('button', { name: '选用' }));
  await waitFor(() =>
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
      '/api/episodes/ep_1/takes/t2/adopt',
    ]),
  );
});

it.each([
  { state: 'pending', name: '再来 1 张' },
  { state: 'running', name: '再来 1 张' },
  { state: 'failed', name: '生成 1 张' },
  { state: 'canceled', name: '重发此幕…' },
])('allows $state actions when only another panel is waiting', async ({ state, name }) => {
  const { submit } = mount([
    {
      idx: 0,
      panel_id: 'p0',
      state,
      error: state === 'canceled' ? { kind: 'canceled_after_send' } : null,
    },
    { idx: 1, panel_id: 'p1', state: 'pending', waiting_for: ['p0'] },
  ]);
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  tryGeneration(button);
  expect(submit.mock.calls).toEqual([[['p0']], [['p0']], [['p0']]]);
});
