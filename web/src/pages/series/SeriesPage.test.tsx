import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import EpisodesTab from './EpisodesTab';
import SeriesPage from './SeriesPage';

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: URL, encoding: 'utf8') => string;
}>('node:fs');
const moduleUrl = import.meta.url;
const css = readFileSync(new URL('./SeriesPage.css', moduleUrl), 'utf8');
const style = document.createElement('style');
const subtitle = '雨后的小镇，年轻邮差捡起一封被风遗落的信。'.repeat(4);
const episode = {
  id: 'ep1',
  order: 0,
  title: '雨停以后，信会抵达',
  panel_count: 4,
  adopted_count: 3,
  updated_at: series.updated_at,
};

afterEach(() => {
  style.remove();
  vi.unstubAllGlobals();
});

function mount(width: number) {
  style.textContent = css;
  document.head.append(style);
  // jsdom parses container queries but has no layout engine to evaluate their widths.
  const sheet = style.sheet!;
  for (const rule of Array.from(sheet.cssRules)) {
    if (!rule.cssText.startsWith('@container ')) continue;
    const group = rule as CSSContainerRule;
    const limit = group.conditionText.match(/^episodes \(max-width: (\d+)px\)$/);
    if (!limit || width > Number(limit[1])) continue;
    for (const child of Array.from(group.cssRules)) {
      sheet.insertRule(child.cssText, sheet.cssRules.length);
    }
  }
  const path = `/api/series/${series.id}`;
  const calls = mockFetch({
    [`GET ${path}`]: { ...series, subtitle },
    [`GET ${path}/episodes`]: { items: [episode], total: 1, limit: 50, offset: 0 },
    [`PATCH ${path}`]: { ...series, subtitle: subtitle + '尾' },
  });
  renderWithProviders(
    <Routes>
      <Route path="/series/:seriesId" element={<SeriesPage />}>
        <Route path="episodes" element={<EpisodesTab />} />
      </Route>
    </Routes>,
    `/series/${series.id}/episodes`,
  );
  return calls;
}

it.each([
  [481, 'cover main progress', 'cover main time'],
  [262, 'cover main main', 'progress progress time'],
] as const)('keeps episode details and controls in a %i px list', async (width, top, bottom) => {
  mount(width);
  const link = await screen.findByRole('link', { name: new RegExp(episode.title) });
  const row = within(link);
  const section = link.closest('section')!;
  expect(getComputedStyle(section).getPropertyValue('container')).toBe('episodes / inline-size');
  const areas = getComputedStyle(link).gridTemplateAreas;
  expect(areas).toContain(top);
  expect(areas).toContain(bottom);
  expect(row.getByText(i18n.t('series.episodeNo', { n: 1 }))).toHaveStyle('white-space: nowrap');
  expect(row.getByText(i18n.t('series.adoptedOf', { done: 3, total: 4 }))).toBeVisible();
  expect(row.getByTitle(episode.updated_at)).toBeVisible();
  expect(screen.getByRole('button', { name: i18n.t('longform.organize') })).toBeEnabled();
});

it('ellipsizes the idle subtitle and edits its complete value at the caret', async () => {
  const user = userEvent.setup();
  const calls = mount(481);
  const input = await screen.findByRole('textbox', { name: i18n.t('works.subtitle') });
  // jsdom caches computed styles across focus changes. Match the actual rule instead.
  const ellipsized = () =>
    Array.from(style.sheet!.cssRules).some(
      (rule) =>
        rule instanceof CSSStyleRule &&
        rule.style.getPropertyValue('text-overflow') === 'ellipsis' &&
        input.matches(rule.selectorText),
    );
  expect(ellipsized()).toBe(true);
  await user.click(input);
  expect(input).toHaveFocus();
  expect(ellipsized()).toBe(false);
  await user.keyboard('{End}尾{Enter}');
  await waitFor(() => {
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.body).toEqual({ subtitle: subtitle + '尾' });
  });
  expect(ellipsized()).toBe(true);
});
