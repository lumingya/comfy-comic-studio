import { fireEvent, render, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { AlbumTemplateDoc, AlbumTemplateInfo } from '../../api/open';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { TemplateEditorFields } from './TemplateEditorFields';
import { TemplateStudio } from './TemplateStudio';

const template: AlbumTemplateDoc = {
  id: 'export-monograph',
  formatVersion: 1,
  title: 'Monograph',
  description: '',
  author: '',
  version: '3.0.0',
  layout: 'gallery',
  options: {
    accent: '#8b5a3c',
    background: '#f5f1e9',
    paper: '#fcfbf7',
    text: '#1a1816',
    width: 1080,
    gap: 48,
    radius: 8,
    font: 'serif',
    subtitle: '',
    cover_crop: true,
    cover_focal_x: 50,
    cover_focal_y: 50,
    chapter_header: true,
  },
  html: '<article data-mio-curated-edition><h1>{{title}}</h1>.edition-heading</article>',
  assets: {},
};

it('lets generic template authors opt in to the opening view without changing legacy defaults', () => {
  const onChange = vi.fn();
  const fields = (tpl: AlbumTemplateDoc) => (
    <TemplateEditorFields tpl={tpl} tab="design" builtin onChange={onChange} />
  );
  const view = render(fields(template));
  const label = '打开 HTML 时的版式';
  expect(view.getByLabelText(label)).not.toBeChecked();
  fireEvent.click(view.container.querySelector('.export-advanced input')!);
  expect(onChange.mock.calls[0][0].controls).not.toContain('initial_view');
  fireEvent.click(view.getByLabelText(label));
  expect(onChange).toHaveBeenLastCalledWith({
    ...template,
    controls: ['captions', 'prompts', 'signature', 'theme_color', 'border', 'initial_view'],
  });
  view.rerender(fields({ ...template, reader: 'midnight' }));
  expect(view.queryByLabelText(label)).toBeNull();
});

it('edits subtitle, focal crop and chapter header as template options', () => {
  const onChange = vi.fn();
  const { container } = render(
    <TemplateEditorFields tpl={template} tab="design" builtin onChange={onChange} />,
  );

  fireEvent.change(container.querySelector<HTMLInputElement>('#et-subtitle')!, {
    target: { value: '暮色来信' },
  });
  fireEvent.change(container.querySelector<HTMLInputElement>('#et-cover-focus-x')!, {
    target: { value: '24' },
  });
  fireEvent.change(container.querySelector<HTMLInputElement>('#et-cover-focus-y')!, {
    target: { value: '76' },
  });
  fireEvent.click(container.querySelector<HTMLInputElement>('#et-chapter-header')!);

  expect(onChange).toHaveBeenLastCalledWith({
    ...template,
    options: {
      ...template.options,
      chapter_header: false,
    },
  });
  expect(onChange).toHaveBeenCalledWith({
    ...template,
    options: { ...template.options, subtitle: '暮色来信' },
  });
  expect(onChange).toHaveBeenCalledWith({
    ...template,
    options: { ...template.options, cover_focal_x: 24 },
  });
  expect(onChange).toHaveBeenCalledWith({
    ...template,
    options: { ...template.options, cover_focal_y: 76 },
  });
});

it('lets the template author turn off the final override without losing the reader', () => {
  const onChange = vi.fn();
  const tpl = {
    ...template,
    reader: 'midnight',
    controls: ['captions'],
  } satisfies AlbumTemplateDoc;
  const view = renderWithProviders(
    <TemplateEditorFields tpl={tpl} tab="design" builtin onChange={onChange} />,
  );
  fireEvent.click(view.getByText('允许用户调整的导出选项'));
  expect(view.getByLabelText('附带提示词')).not.toBeChecked();
  fireEvent.click(view.getByLabelText('包含旁白与台词'));
  expect(onChange).toHaveBeenCalledWith({ ...tpl, controls: [] });
});

it('refreshes the unsaved live preview after a design edit without saving the template', async () => {
  const calls = mockFetch({
    'GET /api/album-templates/export-monograph': template,
    'POST /api/export/album': (body: unknown) => {
      const draft = (body as { template: AlbumTemplateDoc }).template;
      return new Response(`<!doctype html><p>${draft.options.subtitle}</p>`);
    },
  });
  const onSaved = vi.fn();
  renderWithProviders(
    <TemplateStudio
      templates={[{ ...template, source: 'builtin', layout_name: 'Gallery' } as AlbumTemplateInfo]}
      initialId={template.id}
      preview={{ episodeId: 'episode', lettered: true, captions: false }}
      onSaved={onSaved}
      onClose={vi.fn()}
    />,
  );

  await waitFor(() =>
    expect(
      calls.filter((call) => call.method === 'POST' && call.url === '/api/export/album'),
    ).toHaveLength(1),
  );
  fireEvent.change(document.getElementById('et-subtitle')!, {
    target: { value: '暮色专刊' },
  });

  await waitFor(() =>
    expect(
      calls.filter((call) => call.method === 'POST' && call.url === '/api/export/album'),
    ).toHaveLength(2),
  );
  const previewCalls = calls.filter(
    (call) => call.method === 'POST' && call.url === '/api/export/album',
  );
  expect((previewCalls[1].body as { template: AlbumTemplateDoc }).template.options.subtitle).toBe(
    '暮色专刊',
  );
  await waitFor(() =>
    expect(document.getElementById('template-preview')).toHaveAttribute(
      'srcdoc',
      expect.stringContaining('暮色专刊'),
    ),
  );
  expect(calls.some((call) => call.method === 'POST' && call.url.includes('/import'))).toBe(false);
  expect(onSaved).not.toHaveBeenCalled();
});
