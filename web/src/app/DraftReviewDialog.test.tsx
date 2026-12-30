import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useToasts } from '../components/toast';
import { setLocale } from '../i18n';
import { episode } from '../test/fixtures';
import { mockFetch, renderWithProviders } from '../test/utils';
import { copyText } from './clipboard';
import { DraftReviewDialog } from './DraftReviewDialog';

vi.mock('./clipboard', () => ({ copyText: vi.fn() }));

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.mocked(copyText).mockReset();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
  await setLocale('zh-CN');
});

it('keeps the English label stable and replaces success with a local, retryable error', async () => {
  await setLocale('en');
  mockFetch({ 'GET /api/episodes/ep_1': episode });
  const tags = ['Rain', 'Night'];
  renderWithProviders(
    <DraftReviewDialog
      base={episode}
      fields={{ panel: { id: 'p0', values: { tags } } }}
      onClose={vi.fn()}
    />,
  );
  const button = await screen.findByRole('button', { name: 'Copy Tags from my draft' });
  const status = screen.getByRole('status');
  vi.useFakeTimers();
  vi.mocked(copyText).mockResolvedValue(undefined);
  const copy = () => act(async () => void fireEvent.click(button));
  await copy();
  expect(copyText).toHaveBeenCalledWith(JSON.stringify(tags, null, 2));
  expect(status).toHaveTextContent('Copied');
  expect(button).toHaveTextContent(/^Copy$/);
  act(() => void vi.advanceTimersByTime(1500));
  await copy();
  act(() => void vi.advanceTimersByTime(1000));
  expect(status).toHaveTextContent('Copied');
  act(() => void vi.advanceTimersByTime(1000));
  expect(status).toBeEmptyDOMElement();
  expect(useToasts.getState().items).toHaveLength(0);
  await copy();
  vi.mocked(copyText).mockRejectedValueOnce(new Error('Copy failed'));
  await copy();
  const error = 'Clipboard access is unavailable. Select the text and copy it manually.';
  expect(status).toBeEmptyDOMElement();
  expect(screen.getByRole('alert')).toHaveTextContent(error);
  expect(button).toHaveAccessibleDescription(error);
  expect(button).toHaveAccessibleName('Copy Tags from my draft');
  expect(button).toBeEnabled();
  act(() => void vi.advanceTimersByTime(2000));
  expect(screen.getByRole('alert')).toBeVisible();
  await copy();
  expect(button).not.toHaveAttribute('aria-describedby');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(status).toHaveTextContent('Copied');
  expect(useToasts.getState().items).toHaveLength(0);
});

it('keeps only the latest copy result for each field when writes finish out of order', async () => {
  mockFetch({ 'GET /api/episodes/ep_1': episode });
  renderWithProviders(
    <DraftReviewDialog
      base={episode}
      fields={{ title: '本地标题', synopsis: '本地简介\n{变量}🌊' }}
      onClose={vi.fn()}
    />,
  );
  const [title, synopsis] = await screen.findAllByRole('button', { name: /复制草稿中的/ });
  let finish!: () => void;
  let deny!: () => void;
  vi.mocked(copyText)
    .mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)))
    .mockRejectedValueOnce(new Error('Denied'))
    .mockReturnValueOnce(new Promise<void>((_, reject) => (deny = reject)))
    .mockResolvedValue(undefined);
  fireEvent.click(title);
  await act(async () => void fireEvent.click(title));
  fireEvent.click(synopsis);
  await act(async () => void fireEvent.click(synopsis));
  await act(async () => {
    finish();
    deny();
  });
  expect(copyText).toHaveBeenLastCalledWith('本地简介\n{变量}🌊');
  expect(title).toHaveAccessibleDescription(/手动复制/);
  expect(synopsis).not.toHaveAttribute('aria-describedby');
  expect(screen.getAllByRole('alert')).toHaveLength(1);
  expect(screen.getByText('已复制')).toBeInTheDocument();
  expect(useToasts.getState().items).toHaveLength(0);
});

it('clears confirmation on revision changes and ignores writes completed after closing', async () => {
  mockFetch({ 'GET /api/episodes/ep_1': { ...episode, revision: 6 } });
  const review = (revision: number) => (
    <DraftReviewDialog
      base={{ ...episode, revision }}
      fields={{ title: '本地标题' }}
      onClose={vi.fn()}
    />
  );
  const { rerender } = renderWithProviders(review(3));
  const target = () => screen.findByRole('button', { name: /复制草稿中的/ });
  vi.mocked(copyText).mockResolvedValue(undefined);
  const button = await target();
  await act(async () => void fireEvent.click(button));
  expect(screen.getByRole('status')).toHaveTextContent('已复制');
  rerender(review(4));
  expect(screen.getByRole('status')).toBeEmptyDOMElement();

  let finish!: () => void;
  vi.mocked(copyText).mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
  fireEvent.click(await target());
  rerender(<></>);
  rerender(review(4));
  await target();
  await act(async () => finish());
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  expect(useToasts.getState().items).toHaveLength(0);
});
