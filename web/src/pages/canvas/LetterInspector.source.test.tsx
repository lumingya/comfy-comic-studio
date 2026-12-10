import { fireEvent, screen } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { LetteringLayer } from '../../api/types';
import i18n from '../../i18n';
import { episode, series } from '../../test/fixtures';
import { renderWithProviders } from '../../test/utils';
import { LetterInspector } from './LetterInspector';

function mount(sourceText: string | null) {
  const initial: LetteringLayer = {
    ...episode.strip.lettering[0],
    text: 'Hello Ada',
    source_text: sourceText,
    source_location_id: 'loc',
    box: [10, 20, 110, 80],
    locked: false,
  };
  const onEdit = vi.fn();
  function Editor() {
    const [letter, setLetter] = useState(initial);
    return (
      <LetterInspector
        letter={letter}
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
});
