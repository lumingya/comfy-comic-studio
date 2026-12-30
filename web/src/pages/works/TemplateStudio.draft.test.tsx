import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TemplateStudio } from './TemplateStudio';
import { mockFetch } from '../../test/utils';
import { ConfirmHost } from '../../components/confirm';
import { toast, useToasts } from '../../components/toast';
import i18n from '../../i18n';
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
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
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
  expect(document.querySelector('.template-library-select select')).toBeDisabled();
  expect(document.querySelector('.template-library-tools button')).toBeDisabled();
  await act(async () => saved.resolve(null));
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('first'));
  expect(stored.title).toBe('first');
  expect(document.querySelector('.template-footer .primary')).toBeDisabled();
  expect(
    document.querySelector('.template-workbench [data-notice-slot] + .template-footer'),
  ).toBeTruthy();
  expect(useToasts.getState().items).toMatchObject([{ text: expect.stringContaining('first') }]);
  toast('Other action');
  fireEvent.change(document.getElementById('et-title')!, { target: { value: 'second' } });
  expect(useToasts.getState().items).toMatchObject([{ text: 'Other action' }]);
});
it('preserves edits and focus through repeated Escape and cancellation inside the native studio', async () => {
  const calls = mockFetch({ 'GET /api/album-templates/user-test': tpl });
  const onClose = vi.fn(() => ({
    confirmation: document.querySelector('.dialog-frame'),
    drawerHidden: screen.getByTestId('drawer').closest('[aria-hidden="true"]'),
  }));
  render(
    <QueryClientProvider client={client()}>
      <button data-testid="drawer">Templates</button>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={onClose}
      />
      <ConfirmHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
  const title = document.getElementById('et-title')!;
  const studio = title.closest('dialog')!;
  studio.open = true;
  const matches = studio.matches.bind(studio);
  studio.matches = (selector) => (selector === ':modal' ? studio.open : matches(selector));
  title.focus();
  fireEvent.change(title, { target: { value: '日落手记' } });
  const discard = i18n.t('reader.studio.discardTitle');
  expect(fireEvent.keyDown(title, { key: 'Escape', isComposing: true })).toBe(true);
  expect(screen.queryByText(discard)).toBeNull();
  for (let i = 0; i < 2; i++) {
    expect(fireEvent.keyDown(title, { key: 'Escape' })).toBe(false);
    expect(studio).toContainElement(await screen.findByText(discard));
    if (i === 0) fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    else fireEvent.click(screen.getByText(i18n.t('common.cancel')));
    await waitFor(() => expect(title).toHaveFocus());
    expect(title).toHaveValue('日落手记');
    expect(studio.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
  }
  studio.showModal = vi.fn(() => {
    studio.open = true;
  });
  fireEvent(studio, new Event('cancel', { cancelable: false }));
  studio.open = false;
  fireEvent(studio, new Event('close'));
  expect(studio.open).toBe(true);
  expect(studio).toContainElement(await screen.findByText(discard));
  expect(screen.getByTestId('drawer').closest('[aria-hidden="true"]')).not.toBeNull();
  fireEvent.click(screen.getByText(i18n.t('reader.studio.discard')));
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  expect(onClose).toHaveReturnedWith({ confirmation: null, drawerHidden: null });
  expect(calls.some((call) => call.method === 'POST')).toBe(false);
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
  expect(document.querySelector('.album-preview-frame')).toBeNull();
  fireEvent.click(screen.getByLabelText(i18n.t('reader.studio.readFullscreen')));
  expect(document.querySelector('.album-preview-frame')).toHaveAttribute(
    'srcdoc',
    '<p>OLD ARTWORK</p>',
  );
  fireEvent.click(screen.getByLabelText(i18n.t('reader.studio.closePreview')));
  expect(document.querySelector('.album-preview-frame')).toBeNull();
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
it('retries the current draft preview without saving or losing the edits', async () => {
  let attempts = 0;
  const calls = mockFetch({
    'GET /api/album-templates/user-test': tpl,
    'POST /api/export/album': () => {
      if (++attempts === 1) return new Response('<p>First</p>');
      if (attempts === 2) throw new TypeError('Failed to fetch');
      return new Response('<p>Reconnected</p>');
    },
  });
  render(
    <QueryClientProvider client={client()}>
      <TemplateStudio
        templates={[{ ...tpl, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: 'ep_1', lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  // jsdom does not implement showModal. Expose the dialog to role and focus queries.
  document.querySelector<HTMLDialogElement>('.template-dialog')!.open = true;
  await screen.findByTitle(i18n.t('reader.studio.livePreview'));
  const title = document.getElementById('et-title')!;
  fireEvent.change(title, { target: { value: 'Edited' } });
  const retry = await screen.findByRole('button', { name: '重试预览' });
  expect(screen.getByRole('alert')).toHaveTextContent('预览连接中断');
  expect(document.querySelector('.preview-viewport')).toHaveTextContent('预览暂不可用');
  fireEvent.click(retry);
  await waitFor(() =>
    expect(document.querySelector('#template-preview')).toHaveAttribute(
      'srcdoc',
      '<p>Reconnected</p>',
    ),
  );
  expect(document.getElementById('template-save-status')).toHaveFocus();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(title).toHaveValue('Edited');
  expect(document.querySelector('.template-footer .primary')).toBeEnabled();
  const posts = calls.filter((c) => c.method === 'POST');
  expect(posts).toHaveLength(3);
  expect(posts[2]).toMatchObject({
    url: '/api/export/album',
    body: { template: { title: 'Edited' } },
  });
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

it('PROBE keeps a saved builtin copy user-owned before the parent list refreshes', async () => {
  const reload = deferred<any>();
  let gets = 0;
  const submitted: any[] = [];
  mockFetch({
    'GET /api/album-templates/builtin': () => (++gets === 1 ? tpl : reload.promise),
    'POST /api/album-templates': (body: unknown) => {
      submitted.push(body);
      return { ...(body as any), source: 'user' };
    },
  });
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...tpl, id: 'builtin', layout_name: 'gallery', source: 'builtin' }]}
        initialId="builtin"
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
  fireEvent.change(document.getElementById('et-title')!, { target: { value: 'first' } });
  fireEvent.click(document.querySelector('.template-footer .primary')!);
  await waitFor(() => expect(submitted).toHaveLength(1));
  await waitFor(() => expect(gets).toBe(2));
  await waitFor(() => expect(document.getElementById('et-title')).not.toBeDisabled());
  fireEvent.change(document.getElementById('et-description')!, {
    target: { value: 'second edit' },
  });
  fireEvent.click(document.querySelector('.template-footer .primary')!);
  await waitFor(() => expect(submitted).toHaveLength(2));
  expect(submitted[1].id).toBe(submitted[0].id);
  expect(submitted[1]).toMatchObject({ title: 'first', description: 'second edit' });
  await act(async () => reload.resolve({ ...tpl, id: submitted[0].id, title: 'first' }));
  void q;
});

it('keeps a full-length copy identifiable and active when its draft row is clicked', async () => {
  const original = { ...tpl, title: '风'.repeat(76) + '📮终章篇' };
  mockFetch({
    'GET /api/album-templates/user-test': original,
    'POST /api/album-templates': (body: unknown) => ({ ...(body as any), source: 'user' }),
  });
  const q = client();
  render(
    <QueryClientProvider client={q}>
      <TemplateStudio
        templates={[{ ...original, layout_name: 'gallery', source: 'user' }]}
        initialId={tpl.id}
        preview={{ episodeId: undefined, lettered: false, captions: true }}
        onSaved={() => {}}
        onClose={() => {}}
      />
      <ConfirmHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(document.getElementById('et-title')).toHaveValue(original.title));
  fireEvent.click(document.querySelectorAll('.template-tools .ibtn')[0]!);
  await waitFor(() => expect(document.querySelectorAll('.template-library-item')).toHaveLength(2));
  const draft = document.querySelectorAll('.template-library-item')[1]!;
  const draftTitle = draft.querySelector('strong')!.textContent;
  expect(draftTitle).toBe('风'.repeat(76) + '📮 副本');
  expect(document.querySelector('.template-library-select select')).toHaveDisplayValue(draftTitle);
  fireEvent.click(draft);
  expect(screen.queryByText(i18n.t('reader.studio.discardTitle'))).toBeNull();
  expect(document.getElementById('et-title')).toHaveValue(draftTitle);
});

it.each(['duplicate', 'create'] as const)(
  'PROBE preserves saved template ownership after %s and Revert while the library is stale',
  async (action) => {
    const base = { ...tpl, id: 'builtin' };
    const submitted: any[] = [];
    const routes: Record<string, unknown | ((body: unknown) => unknown)> = {
      'GET /api/album-templates/builtin': base,
      'POST /api/album-templates': (body: unknown) => {
        const saved = { ...(body as any), source: 'user' };
        submitted.push(body);
        routes[`GET /api/album-templates/${saved.id}`] = saved;
        return saved;
      },
    };
    const calls = mockFetch(routes);
    const q = client();
    render(
      <QueryClientProvider client={q}>
        <TemplateStudio
          templates={[{ ...base, layout_name: 'gallery', source: 'builtin' }]}
          initialId="builtin"
          preview={{ episodeId: undefined, lettered: false, captions: true }}
          onSaved={() => {}}
          onClose={() => {}}
        />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('original'));
    fireEvent.change(document.getElementById('et-title')!, { target: { value: 'saved user' } });
    fireEvent.click(document.querySelector('.template-footer .primary')!);
    await waitFor(() => expect(submitted).toHaveLength(1));
    const savedId = submitted[0].id;
    await waitFor(() =>
      expect(q.getQueryState(['album-templates', savedId])?.status).toBe('success'),
    );

    if (action === 'duplicate') {
      fireEvent.click(document.querySelectorAll('.template-tools .ibtn')[0]!);
    } else {
      fireEvent.click(document.querySelector('.template-library-tools button')!);
    }
    await waitFor(() =>
      expect(document.querySelectorAll('.template-library-item')).toHaveLength(2),
    );
    fireEvent.click(document.querySelector('.template-footer button')!);
    await waitFor(() => expect(document.getElementById('et-title')).toHaveValue('saved user'));
    fireEvent.change(document.getElementById('et-description')!, {
      target: { value: `${action} after revert` },
    });
    fireEvent.click(document.querySelector('.template-footer .primary')!);
    await waitFor(() => expect(submitted).toHaveLength(2));
    expect(submitted[1].id).toBe(savedId);
    expect(submitted[1].description).toBe(`${action} after revert`);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(2);
  },
);
