import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TemplateStudio } from './TemplateStudio';
import { ConfirmHost } from '../../components/confirm';
import { mockFetch } from '../../test/utils';

const clients: QueryClient[] = [];
function client() {
  const q = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity }, mutations: { retry: false } },
  });
  clients.push(q);
  return q;
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
afterEach(() => {
  cleanup();
  clients.forEach((q) => q.clear());
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('preserves template B draft when deletion of template A finishes late', async () => {
  const tpl = {
    id: 'a',
    title: 'Alpha',
    description: '',
    author: '',
    version: '1',
    layout: 'gallery',
    html: '<article>{{title}}</article>',
    assets: {},
    options: {
      accent: '#111111',
      background: '#ffffff',
      paper: '#ffffff',
      text: '#000000',
      width: 1080,
      gap: 40,
      radius: 8,
      font: 'serif',
    },
  };
  const other = { ...tpl, id: 'b', title: 'Beta' };
  const deletion = deferred<Response>();
  const calls = mockFetch({
    'GET /api/album-templates/a': tpl,
    'GET /api/album-templates/b': other,
    'DELETE /api/album-templates/a': () => deletion.promise,
  });
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={
          [tpl, other].map((x) => ({ ...x, source: 'user', layout_name: 'gallery' })) as any
        }
        initialId="a"
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
      <ConfirmHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('Alpha'));
  fireEvent.click(document.querySelector('.template-tools .ibtn:last-child')!);
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).not.toBeNull());
  fireEvent.click(document.querySelector('[role="dialog"] .danger')!);
  await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
  fireEvent.click(document.querySelectorAll('.template-library-item')[1]);
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('Beta'));
  fireEvent.change(document.getElementById('et-description')!, {
    target: { value: 'UNSAVED B DRAFT' },
  });
  expect(document.getElementById('et-description')).toHaveValue('UNSAVED B DRAFT');
  await act(async () => deletion.resolve(new Response(null, { status: 204 })));
  await waitFor(() =>
    expect(document.getElementById('et-description')).toHaveValue('UNSAVED B DRAFT'),
  );
  expect(document.querySelector('.template-footer .primary')).not.toBeDisabled();
});

// Reviewer red evidence: external reviews/round4/frontend-r4-a.md F1/F2;
// its real React probes observed a fresh onSaved ID and Revert to deleted A.
it.each(['create', 'duplicate'] as const)(
  'preserves %s draft, publishes a saved ID and reverts to B after deleting A',
  async (action) => {
    const tpl = {
      id: 'a',
      title: 'Alpha',
      description: '',
      author: '',
      version: '1',
      layout: 'gallery',
      html: '<article>{{title}}</article>',
      assets: {},
      options: {
        accent: '#111111',
        background: '#ffffff',
        paper: '#ffffff',
        text: '#000000',
        width: 1080,
        gap: 40,
        radius: 8,
        font: 'serif',
      },
    };

    const other = { ...tpl, id: 'b', title: 'Beta' };
    const deletion = deferred<Response>();
    let deleted = false;
    const onSaved = vi.fn();
    const calls = mockFetch({
      'GET /api/album-templates/a': () =>
        deleted ? new Response('{"detail":"gone"}', { status: 404 }) : tpl,
      'GET /api/album-templates/b': other,
      'DELETE /api/album-templates/a': () => deletion.promise,
    });
    render(
      <QueryClientProvider client={client()}>
        <TemplateStudio
          templates={
            [tpl, other].map((x) => ({ ...x, source: 'user', layout_name: 'gallery' })) as any
          }
          initialId="a"
          preview={{ episodeId: undefined, lettered: false, captions: true }}
          onSaved={onSaved}
          onClose={() => {}}
        />
        <ConfirmHost />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('Alpha'));
    fireEvent.click(document.querySelector('.template-tools .ibtn:last-child')!);
    await waitFor(() => expect(document.querySelector('[role="dialog"] .danger')).not.toBeNull());
    fireEvent.click(document.querySelector('[role="dialog"] .danger')!);
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    fireEvent.click(
      document.querySelector(
        action === 'create' ? '.template-library-tools button' : '.template-tools .ibtn',
      )!,
    );
    await waitFor(() =>
      expect(document.querySelectorAll('.template-library-item')).toHaveLength(3),
    );
    fireEvent.change(document.getElementById('et-description')!, {
      target: { value: 'FRESH UNSAVED' },
    });
    const draftTitle = (document.getElementById('et-title') as HTMLInputElement).value;
    deleted = true;
    await act(async () => deletion.resolve(new Response(null, { status: 204 })));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(document.getElementById('et-description')).toHaveValue('FRESH UNSAVED');
    expect(document.getElementById('et-title')).toHaveValue(draftTitle);
    expect(document.querySelector('.template-footer .primary')).not.toBeDisabled();
    expect(onSaved.mock.calls.map(([id]) => id)).toEqual(['b']);
    fireEvent.click(document.querySelector('.template-footer button')!);
    await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('Beta'));
    expect(document.querySelector('.query-error')).toBeNull();
    expect(document.querySelector('.template-library-item.active')).toHaveTextContent('Beta');
  },
);
