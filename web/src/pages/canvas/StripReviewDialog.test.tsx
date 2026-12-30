import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { toastError, useToasts } from '../../components/toast';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { StripReviewDialog } from './StripReviewDialog';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach(({ id }) => useToasts.getState().dismiss(id));
});

it('keeps the copy target, draft choice and existing error intact on repeated copies', async () => {
  const user = userEvent.setup();
  const write = vi.spyOn(navigator.clipboard, 'writeText');
  const latest = structuredClone(episode);
  latest.revision++;
  latest.strip.lettering[0].text = '另一端的台词';
  const draft = structuredClone(episode.strip);
  draft.lettering[0].source_text = '原始台词';
  draft.lettering[0].text = '换行后的台词';
  mockFetch({ 'GET /api/episodes/ep_1': latest });
  toastError(new Error('气泡避让暂时失败'));
  const notices = useToasts.getState().items;
  renderWithProviders(
    <StripReviewDialog
      episode={episode}
      series={series}
      baseTakes={episode.takes}
      base={episode.strip}
      revision={episode.revision}
      draft={draft}
      onClose={vi.fn()}
      onCloseAutoFocus={vi.fn()}
      onResolved={vi.fn()}
    />,
  );
  const mine = await screen.findByRole('radio', { name: /我的草稿/ });
  await user.click(mine);
  const name = '复制草稿中的第 1 个文字图层';
  const button = screen.getByRole('button', { name });
  const status = screen.getByRole('status');
  const icon = button.querySelector('svg')!;
  expect(status).toBeEmptyDOMElement();
  await user.click(button);
  expect(status).toHaveTextContent('已复制');
  expect(button.querySelector('svg')).not.toBe(icon);
  for (const attr of ['width', 'height']) {
    expect(button.querySelector('svg')).toHaveAttribute(attr, icon.getAttribute(attr));
  }
  await user.click(button);
  await user.keyboard('{Enter} ');
  expect(write.mock.calls).toEqual(Array(4).fill(['原始台词']));
  expect(screen.getByRole('button', { name })).toBe(button);
  expect(button).toHaveFocus();
  expect(button).toBeEnabled();
  expect(button).toHaveTextContent(/^复制$/);
  expect(mine).toBeChecked();
  expect(useToasts.getState().items).toBe(notices);
  await user.click(screen.getByRole('radio', { name: /最新稿/ }));
  expect(status).toBeEmptyDOMElement();
});
