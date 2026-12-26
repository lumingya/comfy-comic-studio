import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps } from 'react';
import type { StripStage } from './StripStage';
import type { Strip } from '../../api/types';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch } from '../../test/utils';
import CanvasTab from './CanvasTab';
vi.mock('../episode/EpisodePage', () => ({ useEpisodeContext: () => ({ episode, series }) }));
vi.mock('./useImage', () => ({ useImage: () => ({ width: 1600, height: 900 }) }));
vi.mock('./StripStage', () => ({
  StripStage: (props: ComponentProps<typeof StripStage>) => (
    <div>
      <button onClick={() => props.onSelect({ type: 'panel', id: 'p0' })}>select panel</button>
      <button onClick={() => props.onSelect({ type: 'letter', id: 'letter_1' })}>
        select text
      </button>
      <button onClick={() => props.onPanelBox('p0', [0, 200, 800, 1267])}>move panel</button>
      <button onClick={() => props.onSelect(null)}>deselect</button>
      <output data-testid="strip">{JSON.stringify(props.strip)}</output>
    </div>
  ),
}));
afterEach(() => vi.unstubAllGlobals());
const report = {
  problems: 0,
  missing: [],
  face_hits: [],
  overlaps: [],
  order: [],
  outside: [],
  cut: [],
};
function mount(routes: Record<string, unknown> = {}) {
  const calls = mockFetch({ 'GET /api/episodes/ep_1/strip/report': report, ...routes });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter([{ path: '/', element: <CanvasTab /> }]);
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return calls;
}
async function choose(menu: string, action: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: menu }));
  await user.click(screen.getByRole('menuitem', { name: action }));
}

describe('canvas save and layout ordering', () => {
  it('inserts at the current scroll position, selects the placeholder and leaves other layers alone', async () => {
    const calls = mount();
    const viewport = document.querySelector<HTMLElement>('.canvas-scroll')!;
    viewport.style.padding = '24px';
    Object.defineProperties(viewport, {
      clientWidth: { value: 252 },
      clientHeight: { value: 228 },
    });
    viewport.scrollLeft = 264;
    viewport.scrollTop = 480;
    await choose(i18n.t('canvas.insert'), i18n.t('canvas.addText'));
    const input = screen.getByRole('textbox', {
      name: i18n.t('canvas.text'),
    }) as HTMLTextAreaElement;
    await waitFor(() => expect(input).toHaveFocus());
    expect(input.value.slice(input.selectionStart, input.selectionEnd)).toBe('…');
    fireEvent.change(input, { target: { value: '一封迟到的信。' } });
    const draft: Strip = JSON.parse(screen.getByTestId('strip').textContent!);
    const [original, added] = draft.lettering;
    expect(original).toEqual(episode.strip.lettering[0]);
    expect(added.text).toBe('一封迟到的信。');
    expect(added.box[0]).toBeGreaterThanOrEqual(440);
    expect(added.box[2]).toBeLessThanOrEqual(780);
    expect(added.box[1]).toBeGreaterThanOrEqual(800);
    expect(added.box[3]).toBeLessThanOrEqual(1100);
    expect(calls.filter((call) => call.method !== 'GET')).toHaveLength(0);
  });

  it('does not silently relayout the server while a different local layout is unsaved', () => {
    const calls = mount();
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.width')), { target: { value: '900' } });
    const relayout = screen.getByRole('button', { name: i18n.t('canvas.autoLayout') });
    expect(relayout).toBeDisabled();
    expect(relayout).toHaveAttribute('title', i18n.t('canvas.saveBeforeLayout'));
    fireEvent.click(relayout);
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });
  it('keeps edits made during an in-flight save dirty and visible', async () => {
    let finish!: (value: unknown) => void;
    const calls = mount({
      'PUT /api/episodes/ep_1/strip': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.change(width, { target: { value: '1000' } });
    finish(calls.find((c) => c.method === 'PUT')!.body);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
    expect(width).toHaveValue(1000);
    expect(screen.getByText(i18n.t('canvas.unsaved'))).toBeInTheDocument();
  });

  it('allows undo across a save and redo to the clean checkpoint', async () => {
    mount({ 'PUT /api/episodes/ep_1/strip': { ...episode.strip, width: 900 } });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    const save = screen.getByRole('button', { name: i18n.t('common.save') });
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(width).toHaveValue(800);
    expect(save).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.redo') }));
    expect(width).toHaveValue(900);
    expect(save).toBeDisabled();
  });

  it('keeps an undo made during save dirty when the request completes', async () => {
    let finish!: (value: unknown) => void;
    const calls = mount({
      'PUT /api/episodes/ep_1/strip': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.save') }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    finish(calls.find((c) => c.method === 'PUT')!.body);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeEnabled(),
    );
    expect(width).toHaveValue(800);
  });

  it('retains the draft and undo history after a failed save', async () => {
    mount({
      'PUT /api/episodes/ep_1/strip': () => {
        throw new Error('offline');
      },
    });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.save') }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeEnabled(),
    );
    expect(width).toHaveValue(900);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(width).toHaveValue(800);
  });

  it('keeps edits made while layout runs and acknowledges the new server geometry', async () => {
    let finish!: (value: unknown) => void;
    mount({
      'POST /api/episodes/ep_1/strip/layout': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    await choose(i18n.t('canvas.autoLayout'), i18n.t('canvas.relayoutAll'));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeDisabled();
    finish({ ...episode.strip, height: 1800 });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeEnabled(),
    );
    expect(width).toHaveValue(900);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(JSON.parse(screen.getByTestId('strip').textContent!).height).toBe(1800);
    expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull();
  });

  it('undoes moves and lettering deletion; a fresh edit discards the redo branch', async () => {
    mount();
    const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
    fireEvent.click(screen.getByRole('button', { name: 'move panel' }));
    expect(strip().panel_boxes.p0[1]).toBe(200);
    await choose(i18n.t('canvas.insert'), i18n.t('canvas.addText'));
    const id = strip().lettering.at(-1)!.id;
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.delete') }));
    expect(strip().lettering.some((l) => l.id === id)).toBe(false);
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    fireEvent.click(undo);
    expect(strip().lettering.some((l) => l.id === id)).toBe(true);
    fireEvent.click(undo);
    fireEvent.click(undo);
    expect(strip().panel_boxes.p0).toEqual(episode.strip.panel_boxes.p0);
    expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull();
    await choose(i18n.t('canvas.insert'), i18n.t('canvas.addText'));
    expect(screen.getByRole('button', { name: i18n.t('canvas.redo') })).toBeDisabled();
  });

  it('frames an image without stretching, saves the crop, and can undo reset', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': () => strip() });
    const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
    fireEvent.click(screen.getByRole('button', { name: 'select panel' }));
    expect(screen.getByLabelText(i18n.t('canvas.cropY'))).toBeDisabled();
    expect(screen.getByLabelText(i18n.t('canvas.cropX'))).toBeEnabled();
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.cropZoom')), { target: { value: '2' } });
    expect(screen.getByLabelText(i18n.t('canvas.cropY'))).toBeEnabled();
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.cropX')), { target: { value: '1' } });
    const crop = strip().crops.p0;
    expect(crop[2]).toBeCloseTo(1);
    expect(((crop[2] - crop[0]) * 1600) / ((crop[3] - crop[1]) * 900)).toBeCloseTo(800 / 1067);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.save') }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect((calls.find((c) => c.method === 'PUT')!.body as Strip).crops.p0).toEqual(crop);
    expect(calls.find((c) => c.method === 'PUT')!.url).toBe(
      `/api/episodes/ep_1/strip?base_revision=${episode.revision}`,
    );
    await waitFor(() => expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.cropReset') }));
    expect(strip().crops.p0).toBeUndefined();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(strip().crops.p0).toEqual(crop);
    expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull();
  });

  it('handles canvas shortcuts without taking undo from typing, IME or dialogs', () => {
    mount();
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    const scope = width.closest('.canvas-layout')!;
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.keyDown(width, { key: 'z', ctrlKey: true });
    expect(width).toHaveValue(900);
    fireEvent.keyDown(scope, { key: 'z', ctrlKey: true, isComposing: true });
    expect(width).toHaveValue(900);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    fireEvent.keyDown(scope, { key: 'z', ctrlKey: true });
    expect(width).toHaveValue(900);
    dialog.remove();
    fireEvent.keyDown(scope, { key: 'z', metaKey: true });
    expect(width).toHaveValue(800);
    fireEvent.keyDown(scope, { key: 'z', metaKey: true, shiftKey: true });
    expect(width).toHaveValue(900);
    fireEvent.keyDown(scope, { key: 'z', ctrlKey: true });
    fireEvent.keyDown(scope, { key: 'y', ctrlKey: true });
    expect(width).toHaveValue(900);
  });

  it('aligns and synchronizes only selected layers in independent undo steps', async () => {
    mount();
    const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
    await choose(i18n.t('canvas.insert'), i18n.t('canvas.addText'));
    const second = strip().lettering[1].id;
    await choose(i18n.t('canvas.insert'), i18n.t('canvas.addSfx'));
    const untouched = strip().lettering[2];
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.fontSize')), { target: { value: '24' } });
    fireEvent.click(screen.getByText(i18n.t('canvas.letterSelection')));
    fireEvent.click(
      screen.getByRole('checkbox', { name: i18n.t('canvas.selectLetter', { n: 2, text: '…' }) }),
    );
    expect(screen.getByText('2 / 3')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.syncLetterStyle') }));
    expect(strip().lettering.find((layer) => layer.id === second)!.font_size).toBe(24);
    expect(strip().lettering[2]).toEqual(untouched);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(strip().lettering[1].font_size).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.redo') }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.alignments.left') }));
    expect(strip().lettering[0].box[0]).toBe(strip().lettering[1].box[0]);
    expect(strip().lettering[2]).toEqual(untouched);
  });

  it('discards an avoidance response when the canvas changed while it was pending', async () => {
    let finish!: (value: unknown) => void;
    const calls = mount({
      'POST /api/episodes/ep_1/strip/avoid-lettering': () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    });
    const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.avoidBubbles') }));
    await waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(calls.find((call) => call.url.includes('avoid-lettering'))!.body).toMatchObject({
      base_revision: episode.revision,
      layer_ids: ['letter_1'],
    });
    fireEvent.click(screen.getByRole('button', { name: 'deselect' }));
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.width')), { target: { value: '900' } });
    const moved = structuredClone(episode.strip);
    moved.lettering[0].box = [20, 400, 260, 500];
    finish({ revision: episode.revision, strip: moved, unresolved: [] });
    await waitFor(() => expect(strip().width).toBe(900));
    expect(strip().lettering[0].box).toEqual(episode.strip.lettering[0].box);
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  it('keeps a draft and its undo history after a revision conflict', async () => {
    mount({
      'PUT /api/episodes/ep_1/strip': () =>
        new Response(JSON.stringify({ detail: 'episode changed' }), { status: 409 }),
    });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.save') }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeEnabled(),
    );
    expect(width).toHaveValue(900);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(width).toHaveValue(800);
  });
});
