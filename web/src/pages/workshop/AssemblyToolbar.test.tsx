import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ConcurrencyInput } from './AssemblyToolbar';

function mount(value: number | null) {
  const onCommit = vi.fn();
  render(
    <ConcurrencyInput
      value={value}
      placeholder="auto"
      caption="Concurrency"
      label="Concurrency"
      hint="Concurrency"
      onCommit={onCommit}
    />,
  );
  return { input: screen.getByRole('spinbutton'), onCommit };
}

describe('ConcurrencyInput', () => {
  it.each([2, null])('cancels an edit back to %s without saving it on blur', (saved) => {
    const { input, onCommit } = mount(saved);
    input.focus();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.keyDown(input, { key: 'Escape' });

    expect(input).toHaveValue(saved);
    expect(input).not.toHaveFocus();
    expect(onCommit).not.toHaveBeenCalled();

    input.focus();
    fireEvent.change(input, { target: { value: '7' } });
    fireEvent.blur(input);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(7);
  });

  it('still commits a new value with Enter', () => {
    const { input, onCommit } = mount(2);
    input.focus();
    fireEvent.change(input, { target: { value: '5' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(input).not.toHaveFocus();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(5);
  });
});
