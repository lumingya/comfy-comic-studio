import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import { limitTitle } from '../app/format';

type Props = Omit<
  ComponentPropsWithoutRef<'input'>,
  'value' | 'onChange' | 'maxLength' | 'type'
> & {
  value: string;
  onChange: (value: string) => void;
  limit?: number;
};

/** Fallback for IME commits and browsers without cancelable beforeinput. */
function fitEdit(input: HTMLInputElement, previous: string, limit: number) {
  const value = input.value;
  if (value.length <= limit || Array.from(value).length <= limit) return value;
  const caret = input.selectionStart ?? value.length;
  const tail = value.slice(caret);
  const end = previous.endsWith(tail) ? caret : value.length;
  const prefix = value.slice(0, end);
  const available = Math.max(0, limit - Array.from(value.slice(end)).length);
  let kept = limitTitle(prefix, available);
  // A combining mark added to a full title must not erase the existing base letter.
  const before = previous.slice(0, previous.length - (value.length - end));
  if (
    prefix.startsWith(before) &&
    kept.length < before.length &&
    Array.from(before).length <= available
  )
    kept = before;
  input.setRangeText('', kept.length, end, 'end');
  return input.value;
}

/** The API counts Unicode code points. Native maxlength counts UTF-16 units. */
export function TitleInput({ value, onChange, limit = 120, className = 'input', ...props }: Props) {
  const ref = useRef<HTMLInputElement>(null);
  const [composition, setComposition] = useState<string | null>(null);
  const commit = (input: HTMLInputElement) => onChange(fitEdit(input, value, limit));
  useEffect(() => {
    const input = ref.current!;
    // Clip only the insertion. A native edit preserves both the suffix and undo history.
    const insert = (event: InputEvent) => {
      if (
        !event.cancelable ||
        event.isComposing ||
        !event.data ||
        !event.inputType.startsWith('insert')
      )
        return;
      const { selectionStart: start, selectionEnd: end, value } = input;
      if (start === null || end === null) return;
      const outside = value.slice(0, start) + value.slice(end);
      const room = Math.max(0, limit - Array.from(outside).length);
      const text = event.data.replace(/[\r\n]/g, '');
      const fit = limitTitle(text, room);
      if (fit === text) return;
      if (!fit || input.ownerDocument.execCommand?.('insertText', false, fit))
        event.preventDefault();
    };
    input.addEventListener('beforeinput', insert);
    return () => input.removeEventListener('beforeinput', insert);
  }, [limit]);
  return (
    <input
      {...props}
      ref={ref}
      className={className}
      value={composition ?? value}
      maxLength={limit * 2}
      onCompositionStart={(event) => setComposition(event.currentTarget.value)}
      onCompositionEnd={(event) => {
        setComposition(null);
        commit(event.currentTarget);
      }}
      onChange={(event) => {
        if (composition !== null) setComposition(event.currentTarget.value);
        else commit(event.currentTarget);
      }}
    />
  );
}
