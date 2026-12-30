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
vi.mock('./useImage', () => ({ useImage: () => ({ data: { width: 1600, height: 900 } }) }));
vi.mock('./StripStage', () => ({
  StripStage: (props: ComponentProps<typeof StripStage>) => (
    <div>
      <button onClick={() => props.onSelect({ type: 'panel', id: 'p0' })}>select panel</button>
      <button onClick={() => props.onSelect({ type: 'letter', id: 'letter_1' })}>
        select text
      </button>
      <button onClick={() => props.onLetter('letter_1', { box: [20, 400, 260, 500] })}>
        move text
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
  text_overflow: [],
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

describe('saved layout readability', () => {
  const route = 'GET /api/episodes/ep_1/strip/report';
  const issueButton = (count: number) =>
    screen.findByRole('button', {
      name: i18n.t('canvas.problemsN', { count }),
    });
  it('finds text that exceeds its own frame without offering to move it onto the canvas', async () => {
    mount({ [route]: { ...report, problems: 1, text_overflow: ['letter_1'] } });
    fireEvent.click(await issueButton(1));
    expect(screen.getByText(i18n.t('canvas.problems.text_overflow'))).toBeVisible();
    expect(screen.getByText(i18n.t('canvas.issueHint.text_overflow'))).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /欢迎光临/ }));
    expect(await screen.findByDisplayValue('欢迎光临')).toBeVisible();
    expect(screen.queryByRole('button', { name: i18n.t('canvas.moveIntoView') })).toBeNull();
    expect(screen.getByRole('button', { name: i18n.t('canvas.undo') })).toBeDisabled();
  });
  it('locates a panel and a lettering layer without creating an edit or stealing typing focus', async () => {
    const calls = mount({
      [route]: {
        ...report,
        problems: 2,
        panels: 1,
        layers: 1,
        missing: [{ panel_id: 'p0', text: '这封信给你。' }],
        face_hits: [{ layer_id: 'letter_1', ratio: 0.481 }],
      },
    });
    const viewport = document.querySelector<HTMLElement>('.canvas-scroll')!;
    viewport.style.padding = '24px';
    Object.defineProperties(viewport, {
      clientWidth: { value: 252 },
      clientHeight: { value: 228 },
    });
    fireEvent.click(await issueButton(2));
    const copy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: copy },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.copy') }));
    expect(copy).toHaveBeenCalledWith('这封信给你。');
    Reflect.deleteProperty(navigator, 'clipboard');
    fireEvent.click(screen.getByRole('button', { name: /这封信给你/ }));
    expect(await screen.findByRole('heading', { name: i18n.t('canvas.crop') })).toBeVisible();
    expect(viewport.scrollTop).toBeCloseTo(332.1);
    fireEvent.click(await issueButton(2));
    expect(screen.getByText(/48.1%/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /欢迎光临/ }));
    expect(await screen.findByDisplayValue('欢迎光临')).not.toHaveFocus();
    expect(viewport.scrollTop).toBeCloseTo(72);
    expect(viewport.scrollLeft).toBeCloseTo(270);
    expect(screen.getByRole('complementary', { name: i18n.t('canvas.properties') })).toHaveFocus();
    expect(screen.getByRole('button', { name: i18n.t('canvas.undo') })).toBeDisabled();
    expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeDisabled();
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it('paginates long reports, reloads missing targets and restores focus on dismissal', async () => {
    let stale = true;
    mount({
      [route]: () =>
        stale
          ? { ...report, problems: 1, outside: ['not-in-this-draft'] }
          : { ...report, problems: 26, cut: Array(26).fill('letter_1') },
    });
    fireEvent.click(await issueButton(1));
    stale = false;
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.refreshIssue') }));
    await waitFor(() => expect(screen.getAllByText('欢迎光临')).toHaveLength(25));
    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('canvas.moreIssues', { count: 1 }) }),
    );
    expect(screen.getAllByText('欢迎光临')).toHaveLength(26);
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.close') }));
    const trigger = await issueButton(26);
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('can retry an offline check, and hides the saved count as soon as a draft changes', async () => {
    let offline = true;
    mount({
      [route]: () => {
        if (offline) throw new Error('offline');
        return { ...report, problems: 1, cut: ['letter_1'] };
      },
    });
    const retry = await screen.findByRole('button', { name: i18n.t('canvas.reportRetry') });
    offline = false;
    fireEvent.click(retry);
    const trigger = await issueButton(1);
    fireEvent.change(screen.getByLabelText(i18n.t('canvas.width')), { target: { value: '950' } });
    expect(trigger).not.toBeInTheDocument();
    expect(screen.getByText(i18n.t('canvas.unsaved'))).toBeVisible();
  });
});

describe('canvas measurement fields', () => {
  const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
  const fill = (field: HTMLElement, value: string) =>
    fireEvent.change(field, { target: { value } });

  it('keeps partial widths local and undoes a completed edit once', () => {
    mount();
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    width.focus();
    for (const text of ['', '9', '96', '960.5', '2401']) {
      fill(width, text);
      expect(width).toHaveAttribute('aria-invalid', 'true');
      expect(width).toHaveAccessibleDescription(
        i18n.t('canvas.integerRange', { min: 320, max: 2400 }),
      );
      expect(strip().width).toBe(800);
      expect(undo).toBeDisabled();
      expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeDisabled();
    }
    fill(width, '960');
    expect(width).not.toHaveAttribute('aria-invalid');
    expect(strip().width).toBe(960);
    fill(width, '96');
    fireEvent.click(undo);
    expect(width).toHaveValue(800);
    expect(undo).toBeDisabled();
  });

  it('returns to the invalid field before saving other changes, and supports touch and Escape to restore', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': (body: unknown) => body });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    const margin = screen.getByLabelText(i18n.t('canvas.margin'));
    const save = screen.getByRole('button', { name: i18n.t('common.save') });
    fill(width, '320');
    fill(margin, '');
    expect(strip().margin).toBe(24);
    fireEvent.click(save);
    expect(margin).toHaveFocus();
    fireEvent.keyDown(margin, { key: 'Escape' });
    expect(margin).toHaveValue(24);
    fill(margin, '-1');
    fireEvent.keyDown(width, { key: 's', ctrlKey: true });
    expect(margin).toHaveFocus();
    fireEvent.click(
      screen.getByRole('button', { name: i18n.t('canvas.restoreValue', { value: 24 }) }),
    );
    expect(margin).toHaveValue(24);
    fill(margin, '0');
    fireEvent.click(save);
    await waitFor(() => expect(save).toBeDisabled());
    expect(calls.filter((item) => item.method === 'PUT').map((item) => item.body)).toEqual([
      expect.objectContaining({ width: 320, margin: 0 }),
    ]);
  });

  it('does not send an automatic layout while a measurement is incomplete', async () => {
    const calls = mount();
    fill(screen.getByLabelText(i18n.t('canvas.margin')), '401');
    await choose(i18n.t('canvas.autoLayout'), i18n.t('canvas.relayoutAll'));
    expect(calls.filter((item) => item.method !== 'GET')).toHaveLength(0);
    expect(strip().margin).toBe(24);
  });

  it('preserves the last printable color while typing and accepts short hex and a picker selection', () => {
    mount();
    const color = screen.getByLabelText(i18n.t('canvas.background'));
    const picker = screen.getByLabelText(i18n.t('canvas.pickBackground'));
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    fill(color, 'navy');
    expect(color).toHaveAccessibleDescription(i18n.t('canvas.backgroundFormat'));
    expect(undo).toBeDisabled();
    expect(strip().background).toBe('#ffffff');
    fill(color, ' #248 ');
    expect(color).toHaveValue('#248');
    expect(picker).toHaveValue('#224488');
    expect(strip().background).toBe('#248');
    fill(color, '#2489');
    expect(strip().background).toBe('#248');
    fireEvent.click(screen.getByRole('button', { name: i18n.t('common.save') }));
    expect(color).toHaveFocus();
    fireEvent.keyDown(color, { key: 'Escape' });
    expect(color).toHaveValue('#248');
    fill(color, '');
    fill(picker, '#123456');
    expect(color).toHaveValue('#123456');
    expect(color).not.toHaveAttribute('aria-invalid');
    expect(strip().background).toBe('#123456');
    fireEvent.click(undo);
    expect(color).toHaveValue('#248');
    fireEvent.click(undo);
    expect(color).toHaveValue('#ffffff');
  });
});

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
    expect(screen.getByText(i18n.t('common.saving'))).toBeVisible();
    fireEvent.change(width, { target: { value: '1000' } });
    finish(calls.find((c) => c.method === 'PUT')!.body);
    await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled());
    expect(width).toHaveValue(1000);
    expect(screen.getByText(i18n.t('canvas.unsaved'))).toBeInTheDocument();
    expect(screen.queryByText(i18n.t('common.saved'))).toBeNull();
  });

  it('allows undo across a save and redo to the clean checkpoint', async () => {
    mount({ 'PUT /api/episodes/ep_1/strip': { ...episode.strip, width: 900 } });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '900' } });
    const save = screen.getByRole('button', { name: i18n.t('common.save') });
    fireEvent.click(save);
    await waitFor(() => expect(save).toHaveAccessibleName(i18n.t('common.saved')));
    expect(screen.queryByText(i18n.t('canvas.unsaved'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.undo') }));
    expect(width).toHaveValue(800);
    expect(save).toBeEnabled();
    expect(save).toHaveAccessibleName(i18n.t('common.save'));
    expect(screen.queryByText(i18n.t('common.saved'))).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.redo') }));
    expect(width).toHaveValue(900);
    expect(save).toBeDisabled();
    expect(save).toHaveAccessibleName(i18n.t('common.saved'));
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

  it('undoes each slider drag or held key once, including a trailing input on release', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'select panel' }));
    const zoom = screen.getByLabelText(i18n.t('canvas.cropZoom'));
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    const change = (value: string) => fireEvent.input(zoom, { target: { value } });
    fireEvent.pointerDown(zoom);
    fireEvent.blur(screen.getByLabelText(i18n.t('canvas.cropX')));
    change('1.65');
    change('2.93');
    fireEvent.pointerUp(document.body);
    change('4.02');
    fireEvent.pointerDown(zoom);
    change('4.22');
    change('5');
    fireEvent.pointerCancel(zoom);
    fireEvent.keyDown(zoom, { key: 'ArrowRight' });
    change('5.01');
    fireEvent.keyDown(zoom, { key: 'ArrowRight', repeat: true });
    change('5.02');
    fireEvent.keyUp(zoom, { key: 'ArrowRight' });
    fireEvent.click(undo);
    expect(Number((zoom as HTMLInputElement).value)).toBeCloseTo(5);
    fireEvent.click(undo);
    expect(Number((zoom as HTMLInputElement).value)).toBeCloseTo(4.02);
    fireEvent.click(undo);
    expect(zoom).toHaveValue('1');
    expect(undo).toBeDisabled();
    expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeDisabled();
    // Despite the equal visual result, an explicit crop is different from automatic framing.
    fireEvent.pointerDown(zoom);
    change('1.55');
    change('1');
    fireEvent.pointerUp(zoom);
    expect(screen.getByRole('button', { name: i18n.t('canvas.cropReset') })).toBeDisabled();
    expect(undo).toBeDisabled();
    expect(screen.getByRole('button', { name: i18n.t('common.save') })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.redo') }));
    expect(Number((zoom as HTMLInputElement).value)).toBeCloseTo(4.02);
  });

  it('separates typing across a pause, blur and unrelated canvas action', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    const text = screen.getByDisplayValue('欢迎光临');
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    const now = vi.spyOn(performance, 'now').mockReturnValue(100);
    const enter = (value: string) => fireEvent.input(text, { target: { value } });
    try {
      text.focus();
      fireEvent.compositionStart(text);
      enter('雨');
      enter('雨停');
      fireEvent.compositionEnd(text);
      now.mockReturnValue(2500);
      enter('雨停以');
      enter('雨停以后');
      text.blur();
      text.focus();
      enter('雨停以后。');
      fireEvent.click(screen.getByRole('button', { name: 'move panel' }));
      fireEvent.click(undo);
      expect(text).toHaveValue('雨停以后。');
      fireEvent.click(undo);
      expect(text).toHaveValue('雨停以后');
      fireEvent.click(undo);
      expect(text).toHaveValue('雨停');
      fireEvent.click(undo);
      expect(text).toHaveValue('欢迎光临');
      expect(undo).toBeDisabled();
    } finally {
      now.mockRestore();
    }
  });

  it('returns to the strip before closing the reader and keeps text edits undoable', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    const text = screen.getByDisplayValue('欢迎光临');
    const scope = text.closest('.canvas-layout')!;
    text.focus();
    fireEvent.input(text, { target: { value: '带上雨伞。' } });
    const changed = screen.getByTestId('strip').textContent;
    expect(fireEvent.keyDown(text, { key: 'Escape', isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(text, { key: 'Escape', keyCode: 229 })).toBe(true);
    const menu = document.body.appendChild(document.createElement('div'));
    menu.setAttribute('role', 'menu');
    expect(fireEvent.keyDown(text, { key: 'Escape' })).toBe(true);
    menu.remove();
    expect(text).toHaveFocus();
    expect(fireEvent.keyDown(text, { key: 'Escape' })).toBe(false);
    expect(scope).toHaveFocus();
    expect(screen.getByLabelText(i18n.t('canvas.width'))).toBeInTheDocument();
    expect(screen.getByTestId('strip').textContent).toEqual(changed);
    expect(fireEvent.keyDown(scope, { key: 'Escape', repeat: true })).toBe(false);
    expect(fireEvent.keyDown(scope, { key: 'Escape' })).toBe(true);
    fireEvent.keyDown(scope, { key: 'z', ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    expect(screen.getByDisplayValue('欢迎光临')).toBeInTheDocument();
  });

  it('clears a panel selection without adding history and leaves an inner dialog alone', () => {
    mount();
    const panel = screen.getByRole('button', { name: 'select panel' });
    fireEvent.click(panel);
    const dialog = document.body.appendChild(document.createElement('dialog'));
    dialog.open = true;
    expect(fireEvent.keyDown(panel, { key: 'Escape' })).toBe(true);
    dialog.remove();
    expect(screen.getByLabelText(i18n.t('canvas.cropX'))).toBeInTheDocument();
    expect(fireEvent.keyDown(panel, { key: 'Escape' })).toBe(false);
    expect(screen.getByLabelText(i18n.t('canvas.width'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: i18n.t('canvas.undo') })).toBeDisabled();
  });

  it('handles undo, redo and save after a stage drag without native mouse focus', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': (body: unknown) => body });
    const strip = (): Strip => JSON.parse(screen.getByTestId('strip').textContent!);
    const select = screen.getByRole('button', { name: 'select text' });
    render(<button>open canvas</button>);
    screen.getByRole('button', { name: 'open canvas' }).focus();
    // Invoke the stage callbacks without moving focus to the mock buttons.
    fireEvent.click(select);
    fireEvent.click(screen.getByRole('button', { name: 'move text' }));
    expect(select.closest('.canvas-layout')).toHaveFocus();
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(strip().lettering[0].box).toEqual(episode.strip.lettering[0].box);
    await userEvent.keyboard('{Control>}y{/Control}');
    expect(strip().lettering[0].box).toEqual([20, 400, 260, 500]);
    await userEvent.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    expect((calls.find((c) => c.method === 'PUT')!.body as Strip).lettering).toEqual(
      strip().lettering,
    );
  });

  it('leaves typing alone during a swipe and blurs the field before a stage selection', () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    const text = screen.getByDisplayValue('欢迎光临');
    const viewport = document.querySelector<HTMLElement>('.canvas-scroll')!;
    const blur = vi.fn();
    text.addEventListener('blur', blur);
    text.focus();
    fireEvent.input(text, { target: { value: '天色暗了，' } });
    fireEvent.pointerDown(viewport, { pointerType: 'touch' });
    fireEvent.pointerCancel(viewport, { pointerType: 'touch' });
    fireEvent.scroll(viewport, { target: { scrollTop: 320 } });
    expect(text).toHaveFocus();
    expect(fireEvent.keyDown(text, { key: 'z', ctrlKey: true })).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'select panel' }));
    expect(blur).toHaveBeenCalledTimes(1);
    expect(viewport.closest('.canvas-layout')).toHaveFocus();
    expect(viewport.scrollTop).toBe(320);
    fireEvent.click(screen.getByRole('button', { name: 'select text' }));
    expect(screen.getByDisplayValue('天色暗了，')).toBeInTheDocument();
  });

  it('keeps shortcuts on the canvas after clicking the last undo and redo steps', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': (body: unknown) => body });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    const scope = width.closest('.canvas-layout')!;
    fireEvent.change(width, { target: { value: '960' } });
    for (const action of ['canvas.undo', 'canvas.redo'] as const) {
      const button = screen.getByRole('button', { name: i18n.t(action) });
      button.focus();
      fireEvent.click(button);
      expect(button).toBeDisabled();
      await waitFor(() => expect(scope).toHaveFocus());
    }
    for (const mod of [
      { altKey: true },
      { shiftKey: true },
      { keyCode: 229 },
      { isComposing: true },
    ]) {
      expect(fireEvent.keyDown(scope, { ctrlKey: true, key: 's', ...mod })).toBe(true);
    }
    expect(calls.some((item) => item.method === 'PUT')).toBe(false);
    await userEvent.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(calls.filter((item) => item.method === 'PUT')).toHaveLength(1));
    expect(calls.find((item) => item.method === 'PUT')?.body).toMatchObject({ width: 960 });
  });

  it('keeps undo and redo on the canvas when saving disables the focused button', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': (body: unknown) => body });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    const save = screen.getByRole('button', { name: i18n.t('common.save') });
    fireEvent.change(width, { target: { value: '960' } });
    save.focus();
    fireEvent.click(save);
    expect(width.closest('.canvas-layout')).toHaveFocus();
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    await waitFor(() => expect(save).toBeDisabled());
    await userEvent.keyboard('{Control>}z{/Control}');
    expect(width).toHaveValue(800);
    expect(save).toBeEnabled();
    await userEvent.keyboard('{Control>}y{/Control}');
    expect(width).toHaveValue(960);
    expect(save).toBeDisabled();
  });

  it('leaves keyboard saves and subsequent typing in the inspector', async () => {
    const calls = mount({ 'PUT /api/episodes/ep_1/strip': (body: unknown) => body });
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    width.focus();
    fireEvent.change(width, { target: { value: '960' } });
    await userEvent.keyboard('{Control>}s{/Control}');
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(1));
    expect(width).toHaveFocus();
    expect(fireEvent.keyDown(width, { key: 'z', ctrlKey: true })).toBe(true);
    expect(width).toHaveValue(960);
  });

  it('does not steal focus from another control after a history click', async () => {
    mount();
    const width = screen.getByLabelText(i18n.t('canvas.width'));
    fireEvent.change(width, { target: { value: '960' } });
    const undo = screen.getByRole('button', { name: i18n.t('canvas.undo') });
    undo.focus();
    fireEvent.click(undo);
    width.focus();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(width).toHaveFocus();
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
