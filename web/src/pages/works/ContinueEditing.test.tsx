import { fireEvent, screen } from '@testing-library/react';
import { useLocation } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { editorPanel, rememberEditor } from '../script/editorPosition';
import { ContinueEditing } from './ContinueEditing';

function ResumeWork() {
  const { pathname, search } = useLocation();
  return (
    <>
      <ContinueEditing seriesId="work" compact />
      <output>{pathname + search}</output>
    </>
  );
}

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe('continue editing from the shelf', () => {
  it('reopens the exact chapter and panel after other works and long serials', async () => {
    rememberEditor('work', 'e78', 'p32');
    rememberEditor('other', 'other-episode', 'p2');
    const calls = mockFetch({
      'GET /api/episodes/e78': {
        id: 'e78',
        series_id: 'work',
        panels: [{ id: 'p1' }, { id: 'p32' }],
      },
    });
    renderWithProviders(<ResumeWork />);
    expect(calls).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: '继续创作' }));
    expect(await screen.findByText('/workshop/assembly/e78/script?panel=p32')).toBeVisible();
    expect(calls.map((call) => call.url)).toEqual(['/api/episodes/e78']);
    expect(editorPanel('work', 'e78', null, ['p1', 'p32'])).toBe('p32');
    expect(editorPanel('work', 'e78', 'p1', ['p1', 'p32'])).toBe('p1');
    expect(editorPanel('work', 'e78', null, ['p1'])).toBe('p1');
    expect(editorPanel('work', 'e79', null, ['p1', 'p32'])).toBe('p1');
  });

  it.each(['missing', 'moved'])('falls back within this work for a %s episode', async (status) => {
    rememberEditor('work', 'gone', 'p1');
    mockFetch({
      'GET /api/episodes/gone':
        status === 'missing'
          ? new Response('{}', { status: 404 })
          : { id: 'gone', series_id: 'other', panels: [{ id: 'p1' }] },
      'GET /api/series/work/episodes': { items: [{ id: 'first' }] },
    });
    renderWithProviders(<ResumeWork />);
    fireEvent.click(screen.getByRole('button', { name: '继续创作' }));
    expect(await screen.findByText('/workshop/assembly/first/script')).toBeVisible();
  });

  it('routes an empty work to chapter management even with a corrupted saved preference', async () => {
    localStorage.setItem('mio.lastEditor.work', '{broken');
    mockFetch({ 'GET /api/series/work/episodes': { items: [] } });
    renderWithProviders(<ResumeWork />);
    fireEvent.click(screen.getByRole('button', { name: '继续创作' }));
    expect(await screen.findByText('/series/work/episodes')).toBeVisible();
  });
});
