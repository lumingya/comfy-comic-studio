import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

type Props = { label: string; min: number; max: number } & (
  | { automatic?: false; value: number; onChange: (value: number) => void }
  | { automatic: true; value: number | null; onChange: (value: number | null) => void }
);

/** Keep incomplete numbers out of the strip, including its undo and save snapshots. */
export function CanvasNumberField(props: Props) {
  const { label, min, max, value } = props;
  const { t } = useTranslation();
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<string>();
  const invalid = pending !== undefined;
  useEffect(() => setPending(undefined), [value]);

  const restore = () => {
    setPending(undefined);
    // A native number field may display a lone minus sign while its value is still ''.
    if (input.current?.validity.badInput) input.current.value = String(value ?? '');
    input.current?.focus();
  };
  return (
    <div className="field">
      <span>
        <label htmlFor={id}>{label}</label>
      </span>
      <input
        id={id}
        ref={input}
        className="input"
        type="number"
        inputMode={min >= 0 ? 'numeric' : undefined}
        required={!props.automatic}
        min={min}
        max={max}
        step={1}
        placeholder={props.automatic ? t('common.auto') : undefined}
        value={pending ?? value ?? ''}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? `${id}-hint` : undefined}
        onInput={({ currentTarget: field }) => {
          // React omits change events between an empty field and bad input
          // such as "-" or "1e" because both read as an empty string.
          if (!props.automatic || field.value !== '' || (pending ?? value ?? '') !== '') return;
          setPending(field.validity.badInput ? '' : undefined);
          if (!field.validity.badInput && value !== null) props.onChange(null);
        }}
        onChange={({ currentTarget: field }) => {
          if (props.automatic && field.value === '' && !field.validity.badInput) {
            setPending(undefined);
            if (value !== null) props.onChange(null);
            return;
          }
          const next = field.valueAsNumber;
          if (!Number.isInteger(next) || next < min || next > max) {
            setPending(field.value);
            return;
          }
          setPending(undefined);
          if (next !== value) props.onChange(next);
        }}
        onKeyDown={(e) => {
          if (invalid && e.key === 'Escape' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            e.stopPropagation();
            restore();
          }
        }}
      />
      {invalid && (
        <small>
          <span id={`${id}-hint`} role="status">
            {t('canvas.integerRange', { min, max })}
          </span>{' '}
          <button type="button" className="link-button" onClick={restore}>
            {t('canvas.restoreValue', { value: value ?? t('common.auto') })}
          </button>
        </small>
      )}
    </div>
  );
}
