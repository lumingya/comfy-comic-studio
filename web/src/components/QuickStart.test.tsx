import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { hasOpenedBook, rememberOpenedBook } from '../app/onboarding';
import HomePage from '../pages/home/HomePage';
import {
  configInstance,
  configProfile,
  configSettings,
  configurationRoutes,
} from '../test/configuration';
import { series } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { QuickStart, useQuickStart } from './HelpDrawer';

const rain = { ...series, id: 'series_album_edition_rain_letter', adopted_count: 4 };
const letter = { ...series, id: 'series_album_edition_letter', adopted_count: 1 };
const personal = { ...series, id: 'series_album_personal', adopted_count: 1 };

beforeEach(() => localStorage.clear());

afterEach(() => {
  useQuickStart.setState({ open: false });
  vi.unstubAllGlobals();
});

function Guide() {
  const location = useLocation();
  return (
    <>
      <output>{location.pathname + location.search}</output>
      <QuickStart />
    </>
  );
}

function withBooks(books: Array<typeof rain>) {
  mockFetch(
    configurationRoutes({
      'GET /api/workshop': { ...series, id: 'ws', kind: 'workshop', default_profile_id: null },
      'GET /api/series/ws/episodes': { items: [] },
      'GET /api/series': books,
    }),
  );
}

it('does not count the two bundled albums as a first work or a click as a successful read', async () => {
  withBooks([letter, rain]);
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const create = dialog.querySelector('[data-check="create"]');
  await waitFor(() => expect(create).toHaveClass('is-todo'));
  fireEvent.click(within(dialog).getByRole('button', { name: '阅读与编辑' }));
  expect(screen.getByRole('status')).toHaveTextContent(`/gallery/${rain.id}`);
  expect(hasOpenedBook(rain.id)).toBe(false);
});

it('keeps the sample open and export targets stable after another album moves to the front', async () => {
  withBooks([personal, letter, rain]);
  rememberOpenedBook(rain.id);
  rememberOpenedBook(personal.id);
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const create = dialog.querySelector('[data-check="create"]');
  await waitFor(() => expect(create).toHaveClass('is-done'));
  expect(dialog.querySelector('[data-check="reader"]')).toHaveClass('is-done');
  expect(dialog).toHaveTextContent('已打开这本示例画册');
  fireEvent.click(within(dialog).getByRole('button', { name: /^导出画册/ }));
  expect(screen.getByRole('status')).toHaveTextContent(`/gallery/${rain.id}/export`);
});

it('recognizes a single personal album and keeps reading available without samples', async () => {
  withBooks([personal]);
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const create = dialog.querySelector('[data-check="create"]');
  await waitFor(() => expect(create).toHaveClass('is-done'));
  expect(dialog).toHaveTextContent('翻开一本已有画册');
  fireEvent.click(within(dialog).getByRole('button', { name: '阅读与编辑' }));
  expect(screen.getByRole('status')).toHaveTextContent(`/gallery/${personal.id}`);
});

it('uses the same readable sample priority on the home page', async () => {
  withBooks([personal, letter, { ...rain, adopted_count: 0 }]);
  renderWithProviders(
    <>
      <Guide />
      <HomePage />
    </>,
  );
  const open = await screen.findByRole('button', { name: `${letter.title} 翻开一本已有画册` });
  expect(open).toBeEnabled();
  fireEvent.click(open);
  expect(screen.getByRole('status')).toHaveTextContent(`/gallery/${letter.id}`);
});

it('opens the configured cloud channel from the completed service step', async () => {
  const calls = mockFetch(
    configurationRoutes({
      'GET /api/profiles': [configProfile],
      'GET /api/settings': configSettings,
      'GET /api/workshop': { ...series, id: 'ws', kind: 'workshop', default_profile_id: null },
      'GET /api/series/ws/episodes': { items: [] },
      'GET /api/series': [],
      'GET /api/instances': { instances: [configInstance] },
    }),
  );
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const service = dialog.querySelector<HTMLElement>('[data-check="service"]')!;
  await waitFor(() => expect(service).toHaveClass('is-done'));
  expect(service).toHaveTextContent('主力图像服务');
  fireEvent.click(within(service).getByRole('button', { name: '选择服务' }));
  expect(screen.getByRole('status')).toHaveTextContent('/engine?tab=channels');
  expect(calls.some((call) => call.url.endsWith('/health'))).toBe(false);
});

it('counts a configured source without presenting a shipped sample as a successful image trial', async () => {
  const calls = mockFetch(
    configurationRoutes({
      'GET /api/profiles': [],
      'GET /api/settings': {
        ...configSettings,
        image_channels: [configSettings.image_channels![1]],
      },
      'GET /api/workshop': { ...series, id: 'ws', kind: 'workshop', default_profile_id: null },
      'GET /api/series/ws/episodes': { items: [] },
      'GET /api/series': [rain],
      'GET /api/jobs': [],
    }),
  );
  useQuickStart.setState({ open: true });
  renderWithProviders(<Guide />);
  const dialog = await screen.findByRole('dialog');
  const source = dialog.querySelector<HTMLElement>('[data-check="workflow"]')!;
  const reader = dialog.querySelector<HTMLElement>('[data-check="reader"]')!;
  await waitFor(() => expect(source).toHaveClass('is-done'));
  await waitFor(() => expect(reader).toHaveTextContent('示例'));
  expect(source).toHaveTextContent('选择出图来源');
  expect(source).toHaveTextContent('纯云端不需要 ComfyUI 工作流');
  expect(source).not.toHaveTextContent(/试画|已有画面|雨夜便利店/);
  expect(reader).toHaveClass('is-todo');
  expect(within(dialog).queryByText(/选工作流并试画一张|开始试画/)).toBeNull();
  fireEvent.click(within(source).getByRole('button', { name: '创建生成任务' }));
  expect(screen.getByRole('status')).toHaveTextContent('/workshop/assembly?new=1');
  expect(calls.every((call) => call.method === 'GET')).toBe(true);
  expect(calls.some((call) => call.url.includes('/jobs'))).toBe(false);
});
