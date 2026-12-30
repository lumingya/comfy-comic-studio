import { assetUrl } from '../../api/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ComponentProps } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Episode, Strip } from '../../api/types';
import { ConfirmHost } from '../../components/confirm';
import { toastError, useToasts } from '../../components/toast';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import CanvasTab from './CanvasTab';
import type { StripStage } from './StripStage';

vi.mock('./useImage', () => ({ useImage: () => ({ data: { width: 1600, height: 900 } }) }));
vi.mock('./StripStage', () => ({
  StripStage: (props: ComponentProps<typeof StripStage>) => (
    <>
      <output data-testid="strip">{JSON.stringify(props.strip)}</output>
      <button onClick={() => props.onPanelBox('p0', [10, 100, 790, 850], [0.2, 0.1, 0.8, 0.9])}>
        {props.images.p0}
      </button>
    </>
  ),
}));
afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

async function chooseLayout(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: i18n.t('canvas.autoLayout') }));
  await user.click(screen.getByRole('menuitem', { name }));
}

function mount(routes: Record<string, unknown> = {}) {
  const initial = { ...episode, revision: 3 };
  let receive!: (next: Episode) => void;
  function Context() {
    const [value, setValue] = useState(initial);
    receive = setValue;
    return <Outlet context={{ episode: value, series }} />;
  }
  const calls = mockFetch({
    'GET /api/episodes/ep_1/strip/report': { readable: true },
    ...routes,
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([
    {
      element: <Context />,
      children: [
        { path: '/', element: <CanvasTab /> },
        { path: '/away', element: <div>away</div> },
      ],
    },
  ]);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
      <ConfirmHost />
    </QueryClientProvider>,
  );
  return { calls, receive: (next: Episode) => act(() => receive(next)), initial, router };
}

const width = () => screen.getByLabelText(i18n.t('canvas.width'));
const save = () =>
  screen.getByRole('button', {
    name: (label) =>
      [i18n.t('common.save'), i18n.t('common.saved'), i18n.t('draftReview.open')].includes(label),
  });
const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
const notices = () => useToasts.getState().items.map((item) => item.text);

it('selects either overlapping layer, recovers only the lost one and undoes in one step', async () => {
  const { initial, receive, calls } = mount({
    'GET /api/episodes/ep_1/strip/report': {
      panels: 1,
      layers: 2,
      problems: 3,
      missing: [],
      face_hits: [],
      cut: [],
      order: [['letter_1', 'lost']],
      overlaps: [['letter_1', 'lost']],
      outside: ['lost'],
      text_overflow: [],
    },
  });
  const first = initial.strip.lettering[0];
  const lost = {
    ...first,
    id: 'lost',
    text: '风铃响了两声。',
    box: [640, 180, 880, 280],
  } as typeof first;
  receive({ ...initial, revision: 4, strip: { ...initial.strip, lettering: [first, lost] } });
  const open = async () =>
    fireEvent.click(
      await screen.findByRole('button', {
        name: i18n.t('canvas.problemsN', { count: 3 }),
      }),
    );
  await open();
  expect(screen.getByText(i18n.t('canvas.problems.order'))).toBeVisible();
  fireEvent.click(screen.getAllByRole('button', { name: /欢迎光临/ })[0]);
  expect(await screen.findByDisplayValue(first.text)).toBeVisible();
  expect(screen.queryByText(i18n.t('canvas.moveIntoView'))).toBeNull();
  await open();
  fireEvent.click(screen.getAllByRole('button', { name: /风铃响了两声/ })[0]);
  const recover = await screen.findByRole('button', { name: i18n.t('canvas.moveIntoView') });
  expect(save()).toBeDisabled();
  fireEvent.click(recover);
  expect(strip().lettering).toEqual([first, { ...lost, locked: true, box: [548, 180, 788, 280] }]);
  expect(save()).toBeEnabled();
  expect(recover).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
  expect(strip().lettering).toEqual([first, lost]);
  expect(save()).toBeDisabled();
  expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
});
const conflict = () => new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 });
const button = (key: string) => screen.getByRole('button', { name: i18n.t(key) });

describe('restoring missing dialogue from the saved report', () => {
  const reportPath = 'GET /api/episodes/ep_1/strip/report';
  const previewPath = 'POST /api/episodes/ep_1/strip/restore-line';
  const text = 'Hello Mio {name}';
  const report = {
    panels: 1,
    layers: 1,
    problems: 2,
    missing: [
      { panel_id: 'p0', text },
      { panel_id: 'p0', text },
    ],
    face_hits: [],
    overlaps: [],
    order: [],
    outside: [],
    text_overflow: [],
    cut: [],
  };
  const layer = {
    ...episode.strip.lettering[0],
    id: 'returned',
    text,
    source_text: 'Hello {name} {{name}}',
    locked: true,
    box: [200, 700, 480, 900],
  };
  const preview = { revision: 3, index: 0, layer, needs_adjustment: false };
  async function start() {
    fireEvent.click(
      await screen.findByRole('button', { name: i18n.t('canvas.problemsN', { count: 2 }) }),
    );
    fireEvent.click(screen.getAllByRole('button', { name: i18n.t('canvas.restoreLine') })[1]);
  }

  it('previews the right occurrence and adds one undoable layer without touching the script', async () => {
    const { calls } = mount({ [reportPath]: report, [previewPath]: preview });
    await start();
    expect(await screen.findByDisplayValue(layer.source_text)).toBeVisible();
    expect(strip()).toEqual({ ...episode.strip, lettering: [layer, ...episode.strip.lettering] });
    const writes = calls.filter((call) => call.method !== 'GET');
    expect(writes).toEqual([
      {
        method: 'POST',
        url: '/api/episodes/ep_1/strip/restore-line',
        body: { panel_id: 'p0', base_revision: 3, text, occurrence: 1 },
      },
    ]);
    expect(save()).toBeEnabled();
    fireEvent.click(button('canvas.undo'));
    expect(strip()).toEqual(episode.strip);
    expect(save()).toBeDisabled();
    fireEvent.click(button('canvas.redo'));
    expect(strip().lettering[0]).toEqual(layer);
  });

  it.each(['dismiss', 'revision'] as const)('ignores a late preview after %s', async (event) => {
    let finish!: (value: unknown) => void;
    const { receive, initial } = mount({
      [reportPath]: report,
      [previewPath]: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await start();
    await screen.findByText(i18n.t('canvas.placingLine'));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(screen.getAllByRole('button', { name: i18n.t('canvas.restoreLine') })[0]).toBeDisabled();
    if (event === 'dismiss') fireEvent.click(button('common.close'));
    else receive({ ...initial, revision: 4, strip: { ...initial.strip, width: 880 } });
    await waitFor(() => expect(screen.queryByText(i18n.t('canvas.placingLine'))).toBeNull());
    await act(async () => {
      finish(preview);
    });
    expect(strip().lettering).toEqual(episode.strip.lettering);
    expect(strip().width).toBe(event === 'revision' ? 880 : 800);
    if (screen.queryByRole('dialog')) fireEvent.click(button('common.close'));
    expect(save()).toBeDisabled();
  });

  it('keeps the line available to copy after a conflict and refreshes the saved report', async () => {
    let refreshed = false;
    mount({
      [reportPath]: () => (refreshed ? { readable: true, problems: 0 } : report),
      [previewPath]: () => {
        refreshed = true;
        return conflict();
      },
    });
    await start();
    const refresh = await screen.findByRole('button', { name: i18n.t('canvas.refreshIssue') });
    expect(screen.getAllByRole('button', { name: i18n.t('common.copy') })).toHaveLength(2);
    fireEvent.click(refresh);
    expect(await screen.findByText(i18n.t('canvas.readable'))).toBeVisible();
    expect(strip()).toEqual(episode.strip);
    expect(save()).toBeDisabled();
  });
});
const radio = (key: string) =>
  screen.getByRole('radio', {
    name: i18n.t('canvas.width') + ' · ' + i18n.t(key),
  });

describe('canvas save notices', () => {
  it('replaces repeated failures and clears only this save error when retry succeeds', async () => {
    let attempts = 0;
    mount({
      'PUT /api/episodes/ep_1/strip': (draft: Strip) => {
        if (++attempts === 3) return draft;
        const detail = attempts === 1 ? 'try again' : 'offline';
        return new Response(JSON.stringify({ detail }), { status: 500 });
      },
    });
    toastError(new Error('offline'));
    const other = useToasts.getState().items;
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.keyDown(width(), { key: 's', ctrlKey: true });
    await waitFor(() => {
      expect(notices()).toEqual(['offline', 'try again']);
      expect(save()).toBeEnabled();
    });
    fireEvent.click(save());
    await waitFor(() => {
      expect(notices()).toEqual(['offline', 'offline']);
      expect(save()).toBeEnabled();
    });
    fireEvent.click(save());
    await waitFor(() => expect(save()).toHaveAccessibleName(i18n.t('common.saved')));
    expect(useToasts.getState().items).toEqual(other);
    expect(width()).toHaveValue(900);
  });

  it('keeps the failure until retry settles and later edits stay unsaved', async () => {
    let finish!: (value: Strip) => void;
    let attempts = 0;
    mount({
      'PUT /api/episodes/ep_1/strip': () => {
        if (++attempts === 1) throw new Error('offline');
        return new Promise<Strip>((resolve) => {
          finish = resolve;
        });
      },
    });
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.click(save());
    await waitFor(() => {
      expect(notices()).toEqual(['offline']);
      expect(save()).toBeEnabled();
    });
    fireEvent.click(save());
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.change(width(), { target: { value: '940' } });
    expect(notices()).toEqual(['offline']);
    await act(async () => finish({ ...episode.strip, width: 900 }));
    await waitFor(() => expect(save()).toBeEnabled());
    expect(notices()).toEqual([]);
    expect(width()).toHaveValue(940);
    expect(screen.getByText(i18n.t('canvas.unsaved'))).toBeVisible();
    fireEvent.click(button('canvas.undo'));
    expect(width()).toHaveValue(900);
    expect(save()).toHaveAccessibleName(i18n.t('common.saved'));
  });
});

describe('recovering a canvas from another editor', () => {
  it('keeps the image under the draft, previews both crops on the new image and adopts it after review', async () => {
    const latest = structuredClone(episode);
    latest.revision = 4;
    latest.takes[0].asset_id = 'replacement';
    const { calls, receive } = mount({
      'GET /api/episodes/ep_1': latest,
      'PUT /api/episodes/ep_1/strip': conflict,
    });
    fireEvent.click(screen.getByRole('button', { name: 'asset_t1' }));
    receive(latest);
    expect(screen.getByText('asset_t1')).toBeInTheDocument();
    fireEvent.click(save());
    await screen.findByRole('button', { name: i18n.t('draftReview.open') });
    fireEvent.keyDown(width(), { key: 's', ctrlKey: true });
    await screen.findByText(i18n.t('canvas.reviewImageChanged'));
    const crops = screen.getAllByRole('img', { name: i18n.t('canvas.reviewCropPreview') });
    expect(crops).toHaveLength(2);
    expect(crops.every((img) => img.getAttribute('src') === assetUrl('replacement', 1200))).toBe(
      true,
    );
    expect(button('draftReview.confirm')).toBeDisabled();
    fireEvent.click(
      screen.getByRole('radio', {
        name: i18n.t('canvas.reviewPanel', { n: 1 }) + ' · ' + i18n.t('draftReview.latest'),
      }),
    );
    fireEvent.click(button('draftReview.useLatest'));
    await screen.findByText('replacement');
    expect(strip().crops).toEqual({});
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });

  it('opens on request, keeps typing on cancel, saves on the reviewed revision and undoes only local changes', async () => {
    const latest = { ...episode, revision: 4, strip: { ...episode.strip, background: '#987654' } };
    let writes = 0;
    const { calls } = mount({
      'GET /api/episodes/ep_1': latest,
      'PUT /api/episodes/ep_1/strip': (draft: Strip) => (++writes === 1 ? conflict() : draft),
    });
    fireEvent.change(width(), { target: { value: '910' } });
    fireEvent.click(save());
    const review = await screen.findByRole('button', { name: i18n.t('draftReview.open') });
    expect(screen.getByText(i18n.t('canvas.saveConflict'))).toBeVisible();
    expect(screen.queryByRole('button', { name: i18n.t('common.save') })).toBeNull();
    expect(notices()).not.toContain(i18n.t('canvas.saveConflict'));
    review.focus();
    fireEvent.click(review);
    await screen.findByText(i18n.t('draftReview.localOnly'));
    expect(radio('draftReview.mine')).toBeChecked();
    fireEvent.click(button('common.cancel'));
    await waitFor(() => expect(review).toHaveFocus());
    expect(screen.getByText(i18n.t('canvas.saveConflict'))).toBeVisible();
    expect(review).toBeEnabled();
    expect(width()).toHaveValue(910);
    fireEvent.change(width(), { target: { value: '940' } });
    fireEvent.keyDown(review, { key: 's', ctrlKey: true });
    await screen.findByText('940');
    expect(writes).toBe(1);
    fireEvent.click(button('draftReview.confirm'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByText(i18n.t('canvas.saveConflict'))).toBeNull();
    expect(notices()).toContain(i18n.t('draftReview.saved', { n: 1 }));
    const put = calls.filter((c) => c.method === 'PUT');
    expect(put).toHaveLength(2);
    expect(put[1]).toMatchObject({
      url: '/api/episodes/ep_1/strip?base_revision=4',
      body: { width: 940, background: '#987654' },
    });
    expect(save()).toBeDisabled();
    await waitFor(() => expect(save().closest('.canvas-layout')).toHaveFocus());
    fireEvent.click(button('canvas.undo'));
    expect(strip()).toEqual(latest.strip);
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    await waitFor(() => expect(save()).toBeDisabled());
    expect(calls.filter((c) => c.method === 'PUT').at(-1)?.url).toContain('base_revision=5');
  });

  it('rechecks changed fields after another conflict, never auto-resubmits and can take the latest without writing', async () => {
    const latest = { ...episode, revision: 4, strip: { ...episode.strip, width: 1100 } };
    let gets = 0;
    const { calls } = mount({
      'GET /api/episodes/ep_1': () =>
        ++gets === 1 ? latest : { ...latest, revision: 5, strip: { ...latest.strip, width: 1200 } },
      'PUT /api/episodes/ep_1/strip': conflict,
    });
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.click(save());
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('draftReview.open') }));
    await screen.findByText('1100');
    expect(button('draftReview.confirm')).toBeDisabled();
    fireEvent.click(radio('draftReview.mine'));
    fireEvent.click(button('draftReview.confirm'));
    await screen.findByText('1200');
    expect(button('draftReview.confirm')).toBeDisabled();
    expect(radio('draftReview.mine')).not.toBeChecked();
    fireEvent.click(radio('draftReview.latest'));
    fireEvent.click(button('draftReview.useLatest'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(width()).toHaveValue(1200);
    expect(save()).toBeDisabled();
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2);
    expect(gets).toBe(3);
  });

  it('keeps the draft on read failure and will not submit a review from another album', async () => {
    let gets = 0;
    const { calls } = mount({
      'GET /api/episodes/ep_1': () =>
        ++gets === 1
          ? new Response(JSON.stringify({ detail: 'offline' }), { status: 503 })
          : { ...episode, series_id: 'other', revision: 4 },
      'PUT /api/episodes/ep_1/strip': conflict,
    });
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.click(save());
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('draftReview.open') }));
    await screen.findByText('offline');
    fireEvent.click(button('common.retry'));
    await screen.findByText(i18n.t('canvas.reviewUnavailable'));
    expect(button('draftReview.confirm')).toBeDisabled();
    fireEvent.click(button('common.cancel'));
    expect(width()).toHaveValue(900);
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });
});

describe('canvas zoom', () => {
  it('fits the padded viewport, respects a manual zoom and restores automatic sizing', () => {
    let resize!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect = disconnect;
      },
    );
    mount();
    const viewport = screen.getByTestId('strip').parentElement!;
    viewport.style.padding = '24px';
    let available = 800;
    Object.defineProperties(viewport, {
      clientWidth: { get: () => available + 48 },
      clientHeight: { value: 200 },
    });
    act(() => resize());
    expect(screen.getByText('60%')).toBeInTheDocument();
    viewport.scrollTop = 200;
    fireEvent.scroll(viewport);
    available = 320;
    act(() => resize());
    expect(screen.getByText('40%')).toBeInTheDocument();
    // Use the same 152px inner height as the stage and exclude both 24px gutters.
    expect(viewport.scrollTop).toBeCloseTo(108);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.zoomIn') }));
    expect(screen.getByText('50%')).toBeInTheDocument();
    expect(viewport.scrollTop).toBeCloseTo(154);
    expect(viewport.scrollLeft).toBeCloseTo(40);
    available = 240;
    act(() => resize());
    expect(screen.getByText('50%')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('canvas.resetZoom', { percent: 50 }) }),
    );
    expect(screen.getByText('30%')).toBeInTheDocument();
    expect(viewport.scrollTop).toBeCloseTo(62);
    expect(viewport.scrollLeft).toBe(0);
    expect(save()).toBeDisabled();
    expect(strip()).toEqual(episode.strip);
    fireEvent.change(width(), { target: { value: '2400' } });
    expect(screen.getByText('10%')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: i18n.t('canvas.zoomOut') })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(screen.getByText('30%')).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });

  it('refits on window resize when a resize observer is unavailable', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    mount();
    const viewport = screen.getByTestId('strip').parentElement!;
    Object.defineProperty(viewport, 'clientWidth', { value: 320 });
    fireEvent.resize(window);
    expect(screen.getByText('40%')).toBeInTheDocument();
    expect(viewport.scrollTop).toBe(0);
  });
});

describe('canvas revision ownership', () => {
  it('saves the full original lettering even when only manual text is visible on the image', async () => {
    const { initial, receive, calls } = mount({
      'PUT /api/episodes/ep_1/strip': (draft: Strip) => draft,
    });
    const hidden = { ...initial.strip.lettering[0], source_text: '{greeting}', locked: true };
    const withText = {
      ...initial,
      revision: 4,
      strip: { ...initial.strip, lettering: [hidden] },
      takes: initial.takes.map((take) => ({
        ...take,
        parameter_snapshot: { lettering_mode: 'model' },
      })),
    };
    receive(withText);
    expect(strip().lettering).toHaveLength(0);
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: i18n.t('canvas.insert') }));
    await user.click(screen.getByRole('menuitem', { name: i18n.t('canvas.addText') }));
    expect(strip().lettering).toHaveLength(1);
    expect(screen.getByText('1 / 1')).toBeInTheDocument();
    fireEvent.click(save());
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
    const stored = calls.find((call) => call.method === 'PUT')!.body as Strip;
    expect(stored.lettering).toEqual([hidden, strip().lettering[0]]);
    await waitFor(() => expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull());
    receive({ ...initial, revision: 6, strip: stored });
    expect(strip().lettering).toEqual(stored.lettering);
  });

  it('keeps a dirty draft on its original revision after a newer episode arrives', async () => {
    const { calls, receive, initial } = mount({
      'PUT /api/episodes/ep_1/strip': () =>
        new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 }),
    });
    fireEvent.change(width(), { target: { value: '900' } });
    receive({ ...initial, revision: 4, strip: { ...initial.strip, background: '#123456' } });
    fireEvent.click(save());
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
    expect(calls.find((call) => call.method === 'PUT')).toMatchObject({
      url: '/api/episodes/ep_1/strip?base_revision=3',
      body: { width: 900, background: '#ffffff' },
    });
    await waitFor(() => expect(save()).toBeEnabled());
    expect(strip()).toMatchObject({ width: 900, background: '#ffffff' });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(width()).toHaveValue(800);
  });

  it('accepts a new clean baseline even when only non-strip episode data changed', async () => {
    const { calls, receive, initial } = mount({
      'PUT /api/episodes/ep_1/strip': { ...episode.strip, width: 900 },
    });
    receive({ ...initial, revision: 4, title: 'New title' });
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.click(save());
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
    expect(calls.find((call) => call.method === 'PUT')!.url).toBe(
      '/api/episodes/ep_1/strip?base_revision=4',
    );
  });

  it('bases the layout after pacing on the pacing receipt before props refetch', async () => {
    const { calls } = mount({
      'POST /api/episodes/ep_1/pacing/suggest': {
        revision: 3,
        suggestions: [{ panel_id: 'p0', order: 0, changes: { gap_after: 288 }, reasons: [] }],
      },
      'POST /api/episodes/ep_1/pacing/apply': { ...episode, revision: 4 },
      'POST /api/episodes/ep_1/strip/layout': { ...episode.strip, height: 1800 },
    });
    await chooseLayout(i18n.t('pacing.open'));
    fireEvent.click(
      await screen.findByRole('button', { name: i18n.t('pacing.applyN', { count: 1 }) }),
    );
    await waitFor(() =>
      expect(calls.some((call) => call.url.includes('/strip/layout'))).toBe(true),
    );
    expect(calls.find((call) => call.url.includes('/strip/layout'))!.url).toBe(
      '/api/episodes/ep_1/strip/layout?base_revision=4',
    );
    await waitFor(() => expect(strip().height).toBe(1800));
  });

  it.each([true, false])(
    'keeps edits around a pacing receipt when a newer refetch arrives (edit first: %s)',
    async (editFirst) => {
      let finish!: (value: unknown) => void;
      const { calls, receive, initial } = mount({
        'POST /api/episodes/ep_1/pacing/suggest': {
          revision: 3,
          suggestions: [{ panel_id: 'p0', order: 0, changes: { gap_after: 288 }, reasons: [] }],
        },
        'POST /api/episodes/ep_1/pacing/apply': () => new Promise((resolve) => (finish = resolve)),
        'POST /api/episodes/ep_1/strip/layout': episode.strip,
        'PUT /api/episodes/ep_1/strip': () =>
          new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 }),
      });
      await chooseLayout(i18n.t('pacing.open'));
      fireEvent.click(
        await screen.findByRole('button', { name: i18n.t('pacing.applyN', { count: 1 }) }),
      );
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      if (editFirst) fireEvent.change(width(), { target: { value: '900' } });
      receive({ ...initial, revision: 5, strip: { ...initial.strip, background: '#123456' } });
      if (!editFirst) fireEvent.change(width(), { target: { value: '900' } });
      await act(async () => finish({ ...initial, revision: 4 }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(strip()).toMatchObject({
        width: 900,
        background: editFirst ? '#ffffff' : '#123456',
      });
      expect(calls.some((call) => call.url.includes('/strip/layout'))).toBe(false);
      fireEvent.click(save());
      await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
      expect(calls.find((call) => call.method === 'PUT')!.url).toBe(
        `/api/episodes/ep_1/strip?base_revision=${editFirst ? 3 : 5}`,
      );
      await waitFor(() => expect(save()).toBeEnabled());
    },
  );

  it.each(['save', 'layout'] as const)(
    'binds continued edits to the successful %s receipt despite a newer refetch',
    async (action) => {
      let finish!: (value: unknown) => void;
      const pending = () => new Promise((resolve) => (finish = resolve));
      const { calls, receive, initial } = mount({
        'POST /api/episodes/ep_1/strip/layout': pending,
        'PUT /api/episodes/ep_1/strip': (body: Strip) => {
          if (action === 'save' && body.width === 900) return pending();
          return new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 });
        },
      });
      const savedWidth = action === 'save' ? 900 : 800;
      if (action === 'save') {
        fireEvent.change(width(), { target: { value: '900' } });
        fireEvent.click(save());
      } else await chooseLayout(i18n.t('canvas.relayoutAll'));
      await waitFor(() => expect(finish).toBeTypeOf('function'));
      expect(calls.find((call) => call.method !== 'GET')!.url).toBe(
        `/api/episodes/ep_1/strip${action === 'layout' ? '/layout' : ''}?base_revision=3`,
      );
      fireEvent.change(width(), { target: { value: '1000' } });
      receive({ ...initial, revision: 5, strip: { ...initial.strip, background: '#123456' } });
      await act(async () => finish({ ...initial.strip, width: savedWidth, height: 1800 }));
      await waitFor(() => expect(save()).toBeEnabled());
      expect(strip()).toMatchObject({ width: 1000, background: '#ffffff' });
      // A late copy of the old episode must not undo the acknowledged CAS baseline either.
      receive({ ...initial });
      fireEvent.click(save());
      await waitFor(() =>
        expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(
          action === 'save' ? 2 : 1,
        ),
      );
      expect(calls.filter((call) => call.method === 'PUT').at(-1)!.url).toBe(
        '/api/episodes/ep_1/strip?base_revision=4',
      );
      await waitFor(() => expect(save()).toBeEnabled());
      fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
      expect(strip()).toMatchObject({ width: savedWidth, height: 1800 });
      expect(save()).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.redo') }));
      expect(width()).toHaveValue(1000);
      expect(save()).toBeEnabled();
    },
  );

  it('receives the latest clean server snapshot after a pending save settles', async () => {
    let finish!: (value: unknown) => void;
    const { calls, receive, initial } = mount({
      'PUT /api/episodes/ep_1/strip': () => new Promise((resolve) => (finish = resolve)),
    });
    fireEvent.change(width(), { target: { value: '900' } });
    fireEvent.click(save());
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const remote = { ...initial.strip, width: 1100, background: '#123456' };
    receive({ ...initial, revision: 5, strip: remote });
    await act(async () => finish({ ...initial.strip, width: 900 }));
    await waitFor(() => expect(width()).toHaveValue(1100));
    expect(strip().background).toBe('#123456');
    fireEvent.change(width(), { target: { value: '1200' } });
    fireEvent.click(save());
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(2));
    expect(calls.filter((call) => call.method === 'PUT').at(-1)!.url).toBe(
      '/api/episodes/ep_1/strip?base_revision=5',
    );
    await act(async () => finish({ ...remote, width: 1200 }));
    await waitFor(() => expect(save()).toBeDisabled());
  });

  it('keeps the draft when navigation is cancelled and reloads the baseline after leaving', async () => {
    const { calls, receive, initial, router } = mount({
      'PUT /api/episodes/ep_1/strip': () =>
        new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 }),
    });
    fireEvent.change(width(), { target: { value: '900' } });
    const remote = { ...initial, revision: 4, strip: { ...initial.strip, background: '#123456' } };
    receive(remote);
    await act(async () => void router.navigate('/away'));
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('common.cancel') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(width()).toHaveValue(900);
    fireEvent.click(save());
    await waitFor(() => expect(calls.some((call) => call.method === 'PUT')).toBe(true));
    expect(calls.find((call) => call.method === 'PUT')!.url).toBe(
      '/api/episodes/ep_1/strip?base_revision=3',
    );
    await waitFor(() => expect(save()).toBeEnabled());
    await act(async () => void router.navigate('/away'));
    fireEvent.click(await screen.findByRole('button', { name: i18n.t('common.leave') }));
    await screen.findByText('away');
    await act(async () => void router.navigate('/'));
    expect(strip()).toMatchObject({ width: 800, background: '#123456' });
    fireEvent.change(width(), { target: { value: '1000' } });
    fireEvent.click(save());
    await waitFor(() => expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(2));
    expect(calls.filter((call) => call.method === 'PUT').at(-1)!.url).toBe(
      '/api/episodes/ep_1/strip?base_revision=4',
    );
    await waitFor(() => expect(save()).toBeEnabled());
  });
});
