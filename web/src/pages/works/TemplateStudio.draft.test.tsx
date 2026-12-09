import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TemplateStudio } from './TemplateStudio';
import { mockFetch } from '../../test/utils';
const clients: QueryClient[] = [];
function client() {
  const q = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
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
  clients.forEach((c) => c.clear());
  vi.unstubAllGlobals();
});
const tpl = {
  id: 'user-test',
  title: 'original',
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
it('locks editing and template actions while the submitted snapshot is saving', async () => {
  const saved = deferred<any>();
  let stored = structuredClone(tpl);
  const calls = mockFetch({
    'GET /api/album-templates/user-test': () => stored,
    'POST /api/album-templates': async (body: unknown) => {
      await saved.promise;
      stored = body as any;
      return { ...stored, source: 'user' };
    },
  });
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
  fireEvent.change(document.getElementById('et-title')!, { target: { value: 'first' } });
  fireEvent.click(document.querySelector('.template-footer .primary')!);
  await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
  expect(document.getElementById('et-title')).toBeDisabled();
  expect(document.querySelector('.template-library-item')).toBeDisabled();
  expect(document.querySelector('.template-library-tools button')).toBeDisabled();
  await act(async () => saved.resolve(null));
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('first'));
  expect(stored.title).toBe('first');
  expect(document.querySelector('.template-footer .primary')).toBeDisabled();
});
it('fetches current artwork when reopening the studio', async () => {
  let artwork = '<p>OLD ARTWORK</p>';
  const calls = mockFetch({
    'GET /api/album-templates/user-test': tpl,
    'POST /api/export/album': () => new Response(artwork),
  });
  const q = client();
  const ui = () => (
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: 'ep_1', lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>
  );
  const view = render(ui());
  await waitFor(() =>
    expect(document.querySelector('#template-preview')).toHaveAttribute(
      'srcdoc',
      '<p>OLD ARTWORK</p>',
    ),
  );
  view.unmount();
  artwork = '<p>NEW ARTWORK</p>';
  // Match the job-event invalidation roots after adopting a new candidate.
  await q.invalidateQueries({ queryKey: ['episode', 'ep_1'] });
  await q.invalidateQueries({ queryKey: ['series'] });
  render(ui());
  await waitFor(() =>
    expect(document.querySelector('#template-preview')).toHaveAttribute(
      'srcdoc',
      '<p>NEW ARTWORK</p>',
    ),
  );
  expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2);
});
it('shows template fetch errors with a working retry', async () => {
  const routes: Record<string, unknown> = {
    'GET /api/album-templates/user-test': new Response('{"detail":"offline"}', { status: 503 }),
  };
  const calls = mockFetch(routes);
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(q.getQueryState(['album-templates', tpl.id])?.status).toBe('error'));
  expect(document.querySelector('[role="alert"]')).toHaveTextContent('offline');
  expect(document.getElementById('et-title')).toBeNull();
  routes['GET /api/album-templates/user-test'] = tpl;
  fireEvent.click(document.querySelector('.query-error button')!);
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
  expect(calls).toHaveLength(2);
});

it('PROBE keeps saved fields while post-save GET is pending, then allows further edits', async () => {
  const reload = deferred<any>();
  let gets = 0;
  const submitted: any[] = [];
  mockFetch({
    'GET /api/album-templates/user-test': () => (++gets === 1 ? tpl : reload.promise),
    'POST /api/album-templates': (body: unknown) => {
      submitted.push(body);
      return { ...(body as any), source: 'user' };
    },
  });
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
  fireEvent.change(document.getElementById('et-title')!, { target: { value: 'first' } });
  fireEvent.click(document.querySelector('.template-footer .primary')!);
  await waitFor(() => expect(gets).toBe(2));
  await waitFor(() => expect(document.getElementById('et-title')).not.toBeDisabled());
  fireEvent.change(document.getElementById('et-description')!, {
    target: { value: 'second edit' },
  });
  await act(async () => reload.resolve({ ...tpl, title: 'first' }));
  fireEvent.click(document.querySelector('.template-footer .primary')!);
  await waitFor(() => expect(submitted).toHaveLength(2));
  expect(submitted[1]).toMatchObject({ title: 'first', description: 'second edit' });
});
it('PROBE reports a failed GET with cached template and offers retry', async () => {
  mockFetch({
    'GET /api/album-templates/user-test': new Response('{"detail":"cached reload offline"}', {
      status: 503,
    }),
  });
  const q = client();
  q.setQueryData(['album-templates', tpl.id], tpl, { updatedAt: 1 });
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(q.getQueryState(['album-templates', tpl.id])?.status).toBe('error'));
  expect(document.querySelector('.query-error')).not.toBeNull();
});
