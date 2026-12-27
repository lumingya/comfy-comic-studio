import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TitleInput } from './TitleInput';

function mount(initial: string, limit = 5) {
  const changed = vi.fn();
  function Editor() {
    const [value, setValue] = useState(initial);
    return (
      <TitleInput
        value={value}
        limit={limit}
        onChange={(text) => {
          changed(text);
          setValue(text);
        }}
      />
    );
  }
  render(<Editor />);
  const input = screen.getByRole<HTMLInputElement>('textbox');
  input.focus();
  return { input, changed };
}

describe('Unicode title editing', () => {
  it.each([
    ['📮'.repeat(6), '📮'.repeat(5)],
    ['朝来晚风📮尾', '朝来晚风📮'],
    ['朝来晚风👋🏽尾', '朝来晚风'],
    ['朝来晚风e\u0301尾', '朝来晚风'],
    ['晚风👨‍👩‍👧‍👦', '晚风'],
  ])('keeps whole characters within the API limit when pasting %s', async (text, expected) => {
    const user = userEvent.setup();
    const { input } = mount('');
    await user.paste(text);
    expect(input).toHaveValue(expected);
    expect(input.selectionStart).toBe(expected.length);
  });

  it('trims the inserted text at the caret, preserving both ends and the cursor', async () => {
    const user = userEvent.setup();
    const { input } = mount('夏天📮');
    input.setSelectionRange(1, 2);
    await user.paste('夜小雨纷飞');
    expect(input).toHaveValue('夏夜小雨📮');
    expect(input.selectionStart).toBe(4);
    await user.paste('停');
    expect(input).toHaveValue('夏夜小雨📮');
    expect(input.selectionStart).toBe(4);
  });

  it('keeps the base letter if a combining mark would exceed the limit', async () => {
    const user = userEvent.setup();
    const { input } = mount('la vie', 6);
    input.setSelectionRange(6, 6);
    await user.paste('\u0301');
    expect(input).toHaveValue('la vie');
  });

  it('uses one native insertion for a shortened paste and leaves undo to the browser', () => {
    const { input } = mount('海边📮');
    input.setSelectionRange(1, 2);
    const original = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const command = vi.fn(() => true);
    Object.defineProperty(document, 'execCommand', { configurable: true, value: command });
    try {
      const paste = new InputEvent('beforeinput', {
        inputType: 'insertFromPaste',
        data: '浪卷起白沫',
        cancelable: true,
      });
      input.dispatchEvent(paste);
      expect(command).toHaveBeenCalledWith('insertText', false, '浪卷起');
      expect(paste.defaultPrevented).toBe(true);
      const undo = new InputEvent('beforeinput', { inputType: 'historyUndo', cancelable: true });
      input.dispatchEvent(undo);
      expect(undo.defaultPrevented).toBe(false);
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      if (original) Object.defineProperty(document, 'execCommand', original);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('lets an IME finish before applying the limit or sending a preview', () => {
    const { input, changed } = mount('山雨欲来');
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: '山雨欲来feng' } });
    expect(input).toHaveValue('山雨欲来feng');
    expect(changed).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '山雨欲来风满楼' } });
    fireEvent.compositionEnd(input);
    expect(changed).toHaveBeenCalledWith('山雨欲来风');
    expect(input).toHaveValue('山雨欲来风');
  });
});
