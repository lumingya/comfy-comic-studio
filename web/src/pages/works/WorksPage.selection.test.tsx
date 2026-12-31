import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useLocation, useNavigate } from 'react-router-dom';
import type { SeriesCard } from '../../api/types';
import { useUI } from '../../app/ui-store';
import { confirm } from '../../components/confirm';
import { useToasts } from '../../components/toast';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import WorksPage from './WorksPage';

vi.mock('../../components/confirm', () => ({ confirm: vi.fn().mockResolvedValue(false) }));

const books: SeriesCard[] = ['甲册', '乙册', '丙册'].map((title, i) => ({
  ...(series as unknown as SeriesCard),
  id: `book_${i}`,
  title,
  cover_asset_id: null,
  episode_count: 1,
  updated_at: `2026-09-${28 - i}T00:00:00`,
}));

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output aria-label="测试路径">{location.pathname}</output>
      <button onClick={() => navigate('/gallery')}>返回画册集</button>
    </>
  );
}

function RouteMountProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      {location.pathname.startsWith('/gallery') ? (
        <WorksPage />
      ) : (
        <button onClick={() => navigate('/gallery')}>重新打开画册集</button>
      )}
      <button onClick={() => navigate('/away')}>离开画册集</button>
      <LocationProbe />
    </>
  );
}

async function mount(view: 'grid' | 'showcase' = 'grid', routeAware = false, items = books) {
  useUI.setState({ worksView: view, starred: [] });
  const calls = mockFetch({
    'GET /api/series': items,
    'GET /api/album-templates': [],
    'GET /api/settings': { collection_title: '交互测试画册集' },
    'GET /api/update': {},
    'GET /api/jobs': [],
    'GET /api/series/book_0/episodes': { items: [], total: 0, offset: 0, limit: 50 },
    'DELETE /api/series/book_0': {},
  });
  renderWithProviders(
    routeAware ? (
      <RouteMountProbe />
    ) : (
      <>
        <WorksPage />
        <LocationProbe />
      </>
    ),
    '/gallery',
  );
  await screen.findByRole('article', { name: items[0].title });
  return calls;
}
const card = (name = '甲册') => screen.getByRole('article', { name });
const cover = (name = '甲册') => within(card(name)).getByRole('button', { name });
const picked = () => [...document.querySelectorAll('[data-shelf-id][aria-selected="true"]')];
const key = (value: string, mods = {}) =>
  fireEvent.keyDown(document.activeElement ?? window, { key: value, ...mods });
const root = () => document.getElementById('gallery-results')!;

beforeEach(() => vi.mocked(confirm).mockClear());
afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach((item) => useToasts.getState().dismiss(item.id));
});

describe('legacy shelf selection', () => {
  it('right-click is only a temporary context highlight; one Escape dismisses it and restores card focus', async () => {
    await mount();
    fireEvent.contextMenu(card(), { clientX: 200, clientY: 200 });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    expect(card()).not.toHaveAttribute('aria-selected', 'true');
    expect(card()).toHaveClass('is-context');
    key('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(card()).not.toHaveClass('is-context');
    expect(picked()).toHaveLength(0);
    expect(card()).toHaveFocus();
  });

  it('opens the single export screen without downloading from the menu', async () => {
    const calls = await mount();
    fireEvent.contextMenu(card());
    const menu = screen.getByRole('menu');
    fireEvent.click(within(menu).getByRole('menuitem', { name: '导出' }));
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_0/export');
    expect(calls.some((call) => call.url.includes('/bundle') || call.url.includes('/export'))).toBe(
      false,
    );
  });

  it('offers a single batch export choice and hides refill for a complete selection', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.contextMenu(card());
    const menu = screen.getByRole('menu');
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['批量星标', '批量重命名…', '导出', '取消选择Esc', '移入回收站Del']);
  });

  it('keeps Ctrl+A available while its duplicate menu entry is removed', async () => {
    await mount();
    root().focus();
    key('a', { ctrlKey: true });
    expect(picked()).toHaveLength(3);
    fireEvent.contextMenu(card());
    expect(
      within(screen.getByRole('menu')).queryByRole('menuitem', { name: /选择当前筛选结果/ }),
    ).toBeNull();
  });

  it('Escape first closes the menu, then clears an intentional multi-selection', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.contextMenu(card(), { clientX: 200, clientY: 200 });
    key('Escape');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(picked()).toHaveLength(2);
    expect(card()).toHaveFocus();
    key('Escape');
    expect(picked()).toHaveLength(0);
    expect(screen.queryByText('已选择 2 本')).toBeNull();
  });

  it('Escape on the collection title cancels its draft and clears selection without saving', async () => {
    const calls = await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    const title = screen.getByRole('textbox', { name: '重命名画册集' });
    title.focus();
    fireEvent.change(title, { target: { value: '临时标题' } });
    key('Escape');
    expect(title).toHaveValue('交互测试画册集');
    expect(picked()).toHaveLength(0);
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it('a plain click on a title opens that album and clears an existing selection', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.click(within(card('丙册')).getByRole('heading'));
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_2');
    expect(picked()).toHaveLength(0);
  });

  it('plain cover activation clears selection instead of leaving it behind the reader', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.click(cover());
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_0');
    expect(picked()).toHaveLength(0);
  });

  it('blank shelf click clears selection; blank right-click keeps its batch target', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.contextMenu(root(), { clientX: 100, clientY: 250 });
    expect(screen.getByRole('menu')).toHaveTextContent('已选择 2 本');
    key('Escape');
    fireEvent.click(root());
    expect(picked()).toHaveLength(0);
  });

  it('right-click outside a multi-selection replaces only the menu target, not the persistent selection', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    fireEvent.contextMenu(card('丙册'));
    expect(screen.getByRole('menu')).toHaveTextContent('丙册');
    expect(picked()).toHaveLength(0);
    key('Escape');
    expect(picked()).toHaveLength(0);
  });

  it('Ctrl/Command right-click adds a target without toggling an already selected one off', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.contextMenu(card('乙册'), { ctrlKey: true });
    expect(picked()).toHaveLength(2);
    expect(screen.getByRole('menu')).toHaveTextContent('已选择 2 本');
    key('Escape');
    fireEvent.contextMenu(card('甲册'), { metaKey: true });
    expect(picked()).toHaveLength(2);
  });

  it('card-body Ctrl/Command and Shift clicks use the same ordered selection as the cover', async () => {
    await mount();
    fireEvent.click(within(card()).getByRole('heading'), { metaKey: true });
    fireEvent.click(within(card('丙册')).getByRole('heading'), { shiftKey: true });
    expect(picked()).toHaveLength(3);
    fireEvent.click(within(card('乙册')).getByRole('heading'), { ctrlKey: true });
    expect(picked()).toHaveLength(2);
    expect(card('乙册')).not.toHaveAttribute('aria-selected', 'true');
  });

  it('Space toggles a focused card; Enter opens it without leaving a selection', async () => {
    await mount();
    card().focus();
    key(' ');
    expect(picked()).toEqual([card()]);
    key('Enter');
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_0');
    expect(picked()).toHaveLength(0);
  });

  it('moves focus from the ninth card to bulk export with Tab then Enter', async () => {
    const user = userEvent.setup();
    const albums = Array.from({ length: 10 }, (_, i) => ({
      ...books[0],
      id: `album_${i + 1}`,
      title: `第 ${i + 1} 本`,
      created_at: `2026-09-${28 - i}T00:00:00`,
    }));
    useUI.setState({ shelfSort: 'createdAt' });
    const calls = await mount('grid', false, albums);
    const [eighth, ninth] = screen.getAllByRole('article').slice(7);
    eighth.focus();
    await user.keyboard(' ');
    ninth.focus();
    await user.keyboard(' ');
    expect(ninth).toHaveFocus();
    expect(picked()).toEqual([eighth, ninth]);
    await user.tab();
    expect(within(ninth).getByRole('button', { name: '跳到批量操作' })).toHaveFocus();
    await user.keyboard('{Enter}');
    const toolbar = screen.getByRole('toolbar', { name: '画册选择' });
    const exportButton = within(toolbar).getByRole('button', { name: '导出' });
    expect(exportButton).toHaveFocus();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(picked()).toEqual([eighth, ninth]);
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);

    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: '导出 2 本画册' });
    expect(dialog).toHaveTextContent('第 8 本');
    expect(dialog).toHaveTextContent('第 9 本');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(exportButton).toHaveFocus());
    expect(picked()).toEqual([eighth, ninth]);
  });

  it('keeps range selection and reorder on the card, then exits from the jump with Escape', async () => {
    const user = userEvent.setup();
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { shiftKey: true });
    const second = card('乙册');
    expect(second).toHaveFocus();
    expect(picked()).toEqual([card(), second]);
    expect(cover('乙册').querySelector('.bulk-check svg')).toBeInTheDocument();
    expect(cover('丙册').querySelector('.bulk-check')).toBeNull();
    key(' ', { shiftKey: true });
    expect(second).toHaveAttribute('aria-grabbed', 'true');
    key('Escape');
    expect(second).not.toHaveAttribute('aria-grabbed');
    expect(picked()).toEqual([card(), second]);
    await user.tab();
    const jump = within(second).getByRole('button', { name: '跳到批量操作' });
    expect(jump).toHaveFocus();
    await user.tab({ shift: true });
    expect(second).toHaveFocus();
    await user.tab();
    await user.keyboard('{Escape}');
    expect(second).toHaveFocus();
    expect(picked()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: '跳到批量操作' })).toBeNull();
    await user.tab();
    expect(cover('乙册')).toHaveFocus();
    expect(cover('乙册').querySelector('.bulk-check')).toBeNull();
  });

  it('keeps the keyboard target in view when the grid changes columns without following stale focus', async () => {
    const user = userEvent.setup();
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { shiftKey: true });
    await user.tab();
    await user.tab();
    const target = cover('乙册');
    expect(target).toHaveFocus();
    target.scrollIntoView = vi.fn();
    fireEvent.resize(window);
    expect(target.scrollIntoView).toHaveBeenCalledWith(
      expect.objectContaining({ block: 'nearest', inline: 'nearest' }),
    );
    expect(target).toHaveFocus();
    expect(picked()).toEqual([card(), card('乙册')]);

    const toolbar = screen.getByRole('toolbar', { name: '画册选择' });
    const action = within(toolbar).getByRole('button', { name: '导出' });
    action.scrollIntoView = vi.fn();
    action.focus();
    fireEvent.resize(window);
    expect(target.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(action.scrollIntoView).not.toHaveBeenCalled();
    expect(action).toHaveFocus();
  });

  it('the single-selected album has a status and can be opened from shelf focus with Enter', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    expect(screen.getByText('已选择 1 本')).toBeInTheDocument();
    root().focus();
    key('Enter');
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_0');
  });

  it('Escape and select-all work in the showcase too, without switching the presentation layout', async () => {
    await mount('showcase');
    fireEvent.contextMenu(card());
    expect(screen.getByRole('menu')).toBeInTheDocument();
    key('Escape');
    expect(card()).toHaveFocus();
    key(' ', { ctrlKey: true });
    expect(picked()).toHaveLength(1);
    expect(useUI.getState().worksView).toBe('showcase');
    expect(card()).toHaveClass('shelf-exhibit');
    key('Escape');
    expect(picked()).toHaveLength(0);
  });

  it('only plain Delete from the shelf moves selected albums to trash without confirmation', async () => {
    const calls = await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    key('Backspace');
    key('Delete', { ctrlKey: true });
    key('Delete', { altKey: true });
    const search = screen.getByRole('searchbox');
    search.focus();
    key('Delete');
    key('a', { ctrlKey: true });
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    expect(picked()).toHaveLength(1);
    root().focus();
    key('Delete');
    await waitFor(() =>
      expect(calls.filter((call) => call.method === 'DELETE')).toMatchObject([
        { url: '/api/series/book_0' },
      ]),
    );
    expect(confirm).not.toHaveBeenCalled();
  });

  it('blocks shelf shortcuts while a context menu or another dialog is open', async () => {
    const calls = await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.contextMenu(card());
    key('a', { ctrlKey: true });
    key('Delete');
    expect(picked()).toHaveLength(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    key('Escape');
    const dialog = document.createElement('dialog');
    dialog.open = true;
    document.body.append(dialog);
    try {
      key('a', { ctrlKey: true });
      key('Delete');
      key('Escape');
      expect(picked()).toHaveLength(1);
      expect(confirm).not.toHaveBeenCalled();
      expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    } finally {
      dialog.remove();
    }
  });

  it('keeps star/menu controls out of desktop selection and removes selection when filtering hides its album', async () => {
    await mount();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.click(within(card('乙册')).getByRole('button', { name: '星标收藏' }));
    expect(picked()).toEqual([card()]);
    expect(useUI.getState().starred).toEqual(['book_1']);
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '丙册' } });
    expect(picked()).toHaveLength(0);
    expect(screen.queryByText('已选择 1 本')).toBeNull();
  });
});

class Pointer extends MouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? 'mouse';
  }
}
function positions() {
  vi.stubGlobal('PointerEvent', Pointer);
  const rect = (x: number, y: number, width: number, height: number) => ({
    x,
    y,
    width,
    height,
    left: x,
    right: x + width,
    top: y,
    bottom: y + height,
    toJSON: () => ({}),
  });
  vi.spyOn(root(), 'getBoundingClientRect').mockReturnValue(rect(0, 0, 600, 500));
  ['甲册', '乙册', '丙册'].forEach((name, i) =>
    vi
      .spyOn(card(name), 'getBoundingClientRect')
      .mockReturnValue(rect(20 + i * 120, 100, 100, 100)),
  );
}
const pointer = { pointerId: 1, pointerType: 'mouse', button: 0 };
const movePointer = (x: number, y: number) =>
  fireEvent.pointerMove(window, { ...pointer, buttons: 1, clientX: x, clientY: y });

describe('shelf marquee and touch fallback', () => {
  it('drags from a gap, keeps the status layout still, and suppresses the release click', async () => {
    await mount();
    positions();
    fireEvent.pointerDown(root(), { ...pointer, clientX: 14, clientY: 90 });
    movePointer(235, 190);
    expect(picked()).toEqual([card('甲册'), card('乙册')]);
    expect(document.querySelector('.shelf-marquee')).toBeInTheDocument();
    expect(screen.queryByText('已选择 2 本')).toBeNull();
    fireEvent.pointerUp(window, pointer);
    fireEvent.click(cover(), { detail: 1 });
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
    expect(document.querySelector('.shelf-marquee')).toBeNull();
    expect(screen.getByText('已选择 2 本')).toBeInTheDocument();
  });

  it('Ctrl-drag adds to a previous selection; pointer cancellation restores the snapshot', async () => {
    await mount();
    positions();
    fireEvent.click(cover('丙册'), { ctrlKey: true });
    fireEvent.pointerDown(root(), { ...pointer, ctrlKey: true, clientX: 14, clientY: 90 });
    movePointer(235, 190);
    expect(picked()).toHaveLength(3);
    fireEvent.pointerCancel(window, pointer);
    expect(picked()).toEqual([card('丙册')]);
    expect(document.querySelector('.shelf-marquee')).toBeNull();
  });

  it('Escape cancels an in-progress drag and clears selection, without accidentally opening the release target', async () => {
    await mount();
    positions();
    fireEvent.click(cover('丙册'), { ctrlKey: true });
    fireEvent.pointerDown(root(), { ...pointer, clientX: 14, clientY: 90 });
    movePointer(235, 190);
    key('Delete');
    expect(confirm).not.toHaveBeenCalled();
    key('Escape');
    fireEvent.pointerUp(window, pointer);
    fireEvent.click(cover(), { detail: 1 });
    expect(picked()).toHaveLength(0);
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
    expect(document.body).not.toHaveClass('shelf-marquee-active');
  });

  it('Escape cancels a mouse-down even before the marquee threshold', async () => {
    await mount();
    positions();
    fireEvent.pointerDown(root(), { ...pointer, clientX: 14, clientY: 90 });
    key('Escape');
    fireEvent.pointerUp(window, pointer);
    fireEvent.click(cover(), { detail: 1 });
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
  });

  it('does not turn touch scrolling or star-button drags into a marquee', async () => {
    await mount();
    positions();
    fireEvent.pointerDown(cover(), { ...pointer, pointerType: 'touch', clientX: 30, clientY: 110 });
    fireEvent.pointerMove(window, { ...pointer, pointerType: 'touch', clientX: 235, clientY: 190 });
    fireEvent.pointerUp(window, { ...pointer, pointerType: 'touch' });
    const star = within(card()).getByRole('button', { name: '星标收藏' });
    fireEvent.pointerDown(star, { ...pointer, clientX: 30, clientY: 110 });
    fireEvent.pointerMove(window, { ...pointer, clientX: 235, clientY: 190 });
    fireEvent.pointerUp(window, pointer);
    expect(picked()).toHaveLength(0);
    expect(document.querySelector('.shelf-marquee')).toBeNull();
  });

  it('keeps the explicit tap-to-select mode for coarse pointers, but not as a desktop requirement', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(pointer: coarse)',
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '批量管理' }));
    fireEvent.click(cover());
    expect(picked()).toHaveLength(1);
    expect(card()).toHaveFocus();
    await userEvent.tab();
    expect(within(card()).getByRole('button', { name: '跳到批量操作' })).toHaveFocus();
    await userEvent.keyboard(' ');
    const toolbar = screen.getByRole('toolbar', { name: '画册选择' });
    expect(within(toolbar).getByRole('button', { name: '导出' })).toHaveFocus();
    expect(picked()).toHaveLength(1);
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
    const search = screen.getByRole('searchbox');
    search.focus();
    key('Escape', { isComposing: true });
    expect(picked()).toHaveLength(1);
    key('Escape');
    expect(picked()).toHaveLength(0);
    expect(search).toHaveFocus();
    expect(screen.getByRole('button', { name: '批量管理' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
  });
});

describe('shelf direct reorder', () => {
  it('lifts a cover after 6px, reorders at its marker and never opens the release target', async () => {
    await mount();
    positions();
    const source = cover();
    const dest = cover('乙册');
    const elementFromPoint = vi.fn((): HTMLElement => dest);
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: elementFromPoint,
    });
    try {
      fireEvent.pointerDown(source, { ...pointer, clientX: 30, clientY: 110 });
      movePointer(35, 110);
      expect(elementFromPoint).not.toHaveBeenCalled();
      movePointer(220, 110);
      expect(card()).toHaveClass('is-dragging');
      expect(card('乙册')).toHaveClass('is-drop-target', 'is-drop-after');
      expect(document.querySelector('.shelf-marquee')).toBeNull();
      elementFromPoint.mockReturnValue(root());
      movePointer(249, 110);
      expect(card('乙册')).toHaveClass('is-drop-target', 'is-drop-after');
      fireEvent.pointerUp(root(), pointer);
      fireEvent.click(dest, { detail: 1 });
      expect(useUI.getState().shelfSort).toBe('manual');
      expect(screen.getAllByRole('article').slice(0, 2)).toEqual([card('乙册'), card()]);
      expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
      expect(document.querySelector('.is-drop-target,.shelf-drag-ghost')).toBeNull();
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('cancels a card drag in selection mode without toggling or opening; a short click still opens', async () => {
    await mount();
    positions();
    fireEvent.click(cover(), { ctrlKey: true });
    fireEvent.pointerDown(cover(), { ...pointer, clientX: 30, clientY: 110 });
    movePointer(60, 110);
    expect(document.querySelector('.shelf-marquee,.shelf-drag-ghost')).toBeNull();
    fireEvent.pointerUp(cover(), pointer);
    fireEvent.click(cover(), { detail: 1 });
    expect(picked()).toEqual([card()]);
    expect(screen.getByLabelText('测试路径')).toHaveTextContent(/^\/gallery$/);
    fireEvent.pointerDown(cover(), { ...pointer, clientX: 30, clientY: 110 });
    movePointer(34, 110);
    fireEvent.pointerUp(cover(), pointer);
    fireEvent.click(cover(), { detail: 1 });
    expect(screen.getByLabelText('测试路径')).toHaveTextContent('/gallery/book_0');
  });

  it('drags a selected group together, shows its count and offers undo', async () => {
    useUI.setState({ shelfSort: 'createdAt', shelfOrder: [] });
    await mount();
    positions();
    fireEvent.click(cover('甲册'), { ctrlKey: true });
    fireEvent.click(cover('乙册'), { ctrlKey: true });
    const before = screen.getAllByRole('article').map((item) => item.getAttribute('aria-label')!);
    const target = cover('丙册');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => target,
    });
    try {
      fireEvent.pointerDown(cover('甲册'), { ...pointer, clientX: 30, clientY: 110 });
      movePointer(350, 110);
      expect(document.querySelector('.shelf-drag-ghost')).toHaveAttribute('data-count', '2');
      expect(card('甲册')).toHaveClass('is-dragging');
      expect(card('乙册')).toHaveClass('is-dragging');
      expect(card('丙册')).toHaveClass('is-drop-target', 'is-drop-after');
      fireEvent.pointerUp(window, pointer);
      expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual(
        ['丙册', ...before.filter((name) => name !== '丙册')],
      );
      const undo = useToasts.getState().items.at(-1)?.action;
      expect(undo?.label).toBe('撤销');
      act(() => undo?.onClick());
      expect(useUI.getState().shelfSort).toBe('createdAt');
      expect(useUI.getState().shelfOrder).toEqual([]);
      expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual(
        before,
      );
    } finally {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
  });

  it('does not let an older reorder undo overwrite a newer reorder', async () => {
    useUI.setState({ shelfSort: 'createdAt', shelfOrder: [] });
    await mount();
    positions();
    let target = cover('乙册');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => target,
    });

    fireEvent.pointerDown(cover('甲册'), { ...pointer, clientX: 30, clientY: 110 });
    movePointer(220, 110);
    fireEvent.pointerUp(window, pointer);
    const oldUndo = useToasts.getState().items.at(-1)?.action;
    expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual([
      '乙册',
      '甲册',
      '丙册',
    ]);

    target = cover('丙册');
    fireEvent.pointerDown(cover('乙册'), { ...pointer, clientX: 150, clientY: 110 });
    movePointer(350, 110);
    fireEvent.pointerUp(window, pointer);
    const afterNewerReorder = screen
      .getAllByRole('article')
      .map((item) => item.getAttribute('aria-label'));
    expect(afterNewerReorder).toEqual(['甲册', '丙册', '乙册']);

    act(() => oldUndo?.onClick());
    expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual(
      afterNewerReorder,
    );
    expect(useUI.getState().shelfSort).toBe('manual');
    expect(useUI.getState().shelfOrder).toEqual(['book_0', 'book_2', 'book_1']);
    expect(useToasts.getState().items.at(-1)?.text).toBe('画册顺序已更改，未应用这次撤销。');
  });

  it('keeps an old undo stale across route unmount/remount when the order changes away and back', async () => {
    useUI.setState({ shelfSort: 'createdAt', shelfOrder: [] });
    await mount('grid', true);
    positions();
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => cover('乙册'),
    });

    fireEvent.pointerDown(cover('甲册'), { ...pointer, clientX: 30, clientY: 110 });
    movePointer(220, 110);
    fireEvent.pointerUp(window, pointer);
    const oldUndo = useToasts.getState().items.at(-1)?.action;
    const previousOrder = ['book_1', 'book_0', 'book_2'];
    expect(useUI.getState().shelfOrder).toEqual(previousOrder);

    fireEvent.click(screen.getByRole('button', { name: '离开画册集' }));
    expect(screen.queryByRole('article', { name: '甲册' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重新打开画册集' }));
    await screen.findByRole('article', { name: '甲册' });
    positions();

    act(() => useUI.getState().setShelfSort('createdAt'));
    expect(screen.getAllByRole('article').map((item) => item.getAttribute('aria-label'))).toEqual([
      '甲册',
      '乙册',
      '丙册',
    ]);
    fireEvent.pointerDown(cover('甲册'), { ...pointer, clientX: 30, clientY: 110 });
    movePointer(220, 110);
    fireEvent.pointerUp(window, pointer);
    expect(useUI.getState().shelfSort).toBe('manual');
    expect(useUI.getState().shelfOrder).toEqual(previousOrder);

    act(() => oldUndo?.onClick());
    expect(useUI.getState().shelfSort).toBe('manual');
    expect(useUI.getState().shelfOrder).toEqual(previousOrder);
    expect(useToasts.getState().items.at(-1)?.text).toBe('画册顺序已更改，未应用这次撤销。');
  });
});
