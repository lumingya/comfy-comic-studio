import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { usePanelRequests } from '../../api/jobs';
import type { Episode } from '../../api/types';
import { ConfirmHost } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import { episode, take } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { useScriptRender } from './useScriptRender';

afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

const blank = {
  ...episode,
  panels: episode.panels.map((panel) => ({ ...panel, locked: false })),
  takes: [],
};

function Stage({ doc, ids }: { doc: Episode; ids: string[] }) {
  const run = useScriptRender(doc);
  const { checking } = usePanelRequests(doc.id);
  return (
    <>
      <button disabled={checking || run.isPending} onClick={() => void run.submit(ids)}>
        生成
      </button>
      <ConfirmHost />
    </>
  );
}

const status = (state: string, id = 'original') => [
  {
    id,
    owner: episode.id,
    state,
    items: [
      {
        idx: 2,
        panel_id: 'p0',
        state,
        error: state === 'canceled' ? { kind: 'canceled_after_send' } : null,
      },
    ],
  },
];

async function submit(
  before: unknown,
  after: unknown,
  ids = ['p0'],
  doc: Episode = blank,
  response: unknown = { id: 'created' },
) {
  let reads = 0;
  const calls = mockFetch({
    'GET /api/episodes/ep_1/render-status': () => (++reads === 1 ? before : after),
    'POST /api/episodes/ep_1/render': response,
  });
  renderWithProviders(<Stage doc={doc} ids={ids} />);
  const button = screen.getByRole('button', { name: '生成' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  return () => calls.filter((call) => call.method === 'POST').map((call) => call.body);
}

it('keeps a selected batch together and guards only its previously blank frames', async () => {
  const sent = await submit([], [], ['p0', 'p1'], {
    ...blank,
    takes: [take('drawing', 'p0', 'adopted'), take('discarded', 'p1', 'rejected')],
  });
  await waitFor(() =>
    expect(sent()).toEqual([
      expect.objectContaining({
        panel_ids: ['p0', 'p1'],
        expected_blank_ids: ['p1'],
        variant_ids: [null],
        adopt_first: true,
      }),
    ]),
  );
});

it('never interprets a newly observed failure as a request to retry it', async () => {
  const sent = await submit([], status('failed'));
  await waitFor(() => expect(sent()[0]).toMatchObject({ expected_blank_ids: ['p0'] }));
});

it.each(['running', 'failed'])(
  'allows an explicit new candidate over an existing %s request',
  async (state) => {
    const sent = await submit(status(state), status(state));
    await waitFor(() => expect(sent()).toHaveLength(1));
    expect(sent()[0]).not.toHaveProperty('expected_blank_ids');
  },
);

it.each(['empty', 'running'])(
  'blocks an unseen active request after the stage was %s',
  async (before) => {
    const sent = await submit(
      before === 'empty' ? [] : status('running'),
      status('running', 'new'),
    );
    const dialog = await screen.findByRole('dialog', { name: '第 1 幕有未完成的请求' });
    expect(dialog).toHaveTextContent('进行中');
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(sent()).toEqual([]);
  },
);

it('keeps the resend confirmation for a known cancellation and protects its blank sibling', async () => {
  const sent = await submit(
    status('canceled'),
    status('canceled'),
    ['p0', 'p1'],
    blank,
    (body: { confirm_uncertain?: boolean }) =>
      body.confirm_uncertain
        ? { id: 'approved' }
        : Response.json(
            { kind: 'canceled_after_send', frame_numbers: [1], review_version: 'approved-version' },
            { status: 409 },
          ),
  );
  fireEvent.click(await screen.findByRole('button', { name: '确认重发' }));
  await waitFor(() => expect(sent()).toHaveLength(2));
  expect(sent()[0]).toMatchObject({ panel_ids: ['p0', 'p1'], expected_blank_ids: ['p1'] });
  expect(sent()[1]).toEqual({
    ...(sent()[0] as object),
    confirm_uncertain: true,
    review_version: 'approved-version',
  });
});
