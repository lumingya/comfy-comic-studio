import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { LetteringLayer } from '../../api/types';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { LetterInspector, SfxEditor } from './LetterInspector';
import { DEFAULT_STYLE } from './sfx';

function mount(sourceText: string | null, patch: Partial<LetteringLayer> = {}) {
  const initial: LetteringLayer = {
    ...episode.strip.lettering[0],
    text: 'Hello Ada',
    source_text: sourceText,
    source_location_id: 'loc',
    box: [10, 20, 110, 80],
    locked: false,
    ...patch,
  };
  const onEdit = vi.fn();
  function Editor() {
    const [letter, setLetter] = useState(initial);
    return (
      <LetterInspector
        letter={letter}
        stripWidth={800}
        series={series}
        onEdit={(patch) => {
          onEdit(patch);
          setLetter((current) => ({ ...current, ...patch }));
        }}
        onDelete={vi.fn()}
      />
    );
  }
  renderWithProviders(<Editor />);
  return onEdit;
}

describe('letter inspector source text', () => {
  it('only fits after confirmation and keeps the original source and position', () => {
    const context = {
      font: '',
      measureText: (s: string) => ({
        width: Number(context.font.match(/(\d+)px/)?.[1]) * Array.from(s).length,
      }),
    };
    vi.stubGlobal('CanvasRenderingContext2D', class {});
    const get = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue(context as unknown as CanvasRenderingContext2D);
    try {
      const edit = mount('{name}，你到哪里了？', {
        kind: 'caption',
        text: '小雨，你到哪里了？',
        box: [10, 20, 180, 76],
        font_size: 34,
      });
      expect(edit).not.toHaveBeenCalled();
      expect(screen.getByRole('status')).toHaveTextContent(i18n.t('canvas.tightText'));
      fireEvent.click(screen.getByRole('button', { name: /\d+ px/ }));
      const size = edit.mock.calls[0][0].font_size;
      expect(size).toBeLessThan(34);
      expect(size).toBeGreaterThanOrEqual(10);
      expect(edit).toHaveBeenCalledExactlyOnceWith({ font_size: size, locked: true });
      expect(screen.getByRole('textbox')).toHaveValue('{name}，你到哪里了？');
      expect(screen.queryByRole('status')).toBeNull();
    } finally {
      get.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('omits the inactive vertical switch on a caption without changing its saved direction', () => {
    const edit = mount(null, { kind: 'caption', vertical: true });
    expect(screen.queryByRole('switch', { name: i18n.t('canvas.vertical') })).toBeNull();
    expect(edit).not.toHaveBeenCalled();
  });

  it('keeps the vertical switch active for thought bubbles', () => {
    const edit = mount(null, { kind: 'thought', vertical: false });
    fireEvent.click(screen.getByRole('switch', { name: i18n.t('canvas.vertical') }));
    expect(edit).toHaveBeenCalledExactlyOnceWith({ vertical: true, locked: true });
  });

  it.each([
    { source: 'Hello {character}', expected: 'Hello {character}' },
    { source: '', expected: '' },
    { source: null, expected: 'Hello Ada' },
  ])('displays $expected when source_text is $source', ({ source, expected }) => {
    const onEdit = mount(source);

    expect(screen.getByRole('textbox')).toHaveValue(expected);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('locks a manual text edit and clears its source before displaying the edited text', () => {
    const onEdit = mount('Hello {character}');

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Goodbye Ada' } });

    expect(onEdit).toHaveBeenCalledExactlyOnceWith({
      text: 'Goodbye Ada',
      source_text: null,
      source_location_id: null,
      locked: true,
    });
    expect(screen.getByRole('textbox')).toHaveValue('Goodbye Ada');
  });

  it('locks a tail geometry edit while retaining its source text', () => {
    const onEdit = mount('Hello {character}');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.addTail') }));

    expect(onEdit).toHaveBeenCalledExactlyOnceWith({ tail_to: [90, 140], locked: true });
    expect(screen.getByRole('textbox')).toHaveValue('Hello {character}');
    expect(screen.getByRole('button', { name: i18n.t('canvas.removeTail') })).toBeInTheDocument();
  });

  it('only locks valid font sizes and lets a cleared size go back to automatic', () => {
    const edit = mount('Hello {character}');
    const size = screen.getByLabelText(i18n.t('canvas.fontSize'));
    fireEvent.change(size, { target: { value: '2' } });
    expect(size).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(size, { target: { value: '' } });
    expect(edit).not.toHaveBeenCalled();
    expect(size).not.toHaveAttribute('aria-invalid');
    fireEvent.change(size, { target: { value: '20' } });
    expect(edit).toHaveBeenCalledExactlyOnceWith({ font_size: 20, locked: true });
    fireEvent.change(size, { target: { value: '' } });
    expect(edit).toHaveBeenLastCalledWith({ font_size: null, locked: true });
  });

  it('can dismiss a native bad input without leaving an automatic font size', () => {
    const edit = mount(null);
    const size = screen.getByLabelText(i18n.t('canvas.fontSize'));
    let incomplete = true;
    Object.defineProperty(size, 'validity', { get: () => ({ badInput: incomplete }) });
    fireEvent.input(size);
    expect(size).toHaveAttribute('aria-invalid', 'true');
    expect(fireEvent.keyDown(size, { key: 'Escape' })).toBe(false);
    expect(size).not.toHaveAttribute('aria-invalid');
    fireEvent.input(size);
    incomplete = false;
    fireEvent.input(size);
    expect(size).not.toHaveAttribute('aria-invalid');
    expect(edit).not.toHaveBeenCalled();
  });

  it('keeps an SFX preset intact for rejected values and accepts negative spacing', () => {
    mockFetch({ 'GET /api/lettering/sfx-presets': {} });
    try {
      const change = vi.fn();
      renderWithProviders(<SfxEditor style={DEFAULT_STYLE} onChange={change} />);
      const stroke = screen.getByLabelText(i18n.t('sfx.strokeWidth'));
      const spacing = screen.getByLabelText(i18n.t('sfx.spacing'));
      fireEvent.change(stroke, { target: { value: '41' } });
      fireEvent.change(spacing, { target: { value: '-41' } });
      expect(change).not.toHaveBeenCalled();
      fireEvent.change(spacing, { target: { value: '-40' } });
      expect(change).toHaveBeenCalledExactlyOnceWith({
        ...DEFAULT_STYLE,
        letter_spacing: -40,
        preset: '',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
