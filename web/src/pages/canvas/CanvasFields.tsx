import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { hexColor, stripBackground } from './backdrop';

function FieldHint(props: {
  id: string;
  message: string;
  restore: () => void;
  value: string | number;
}) {
  const { t } = useTranslation();
  const hint = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const node = hint.current;
    const pane = node?.closest<HTMLElement>('.canvas-inspector');
    if (!node || !pane) return;
    // Leave the stage still when the last field in a short inspector needs more room.
    const overflow = node.getBoundingClientRect().bottom - pane.getBoundingClientRect().bottom;
    if (overflow > 0) pane.scrollTop += overflow + 12;
  }, []);
  return (
    <small ref={hint}>
      <span id={props.id} role="status">
        {props.message}
      </span>{' '}
      <button type="button" className="link-button" onClick={props.restore}>
        {t('canvas.restoreValue', { value: props.value })}
      </button>
    </small>
  );
}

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
        <FieldHint
          id={`${id}-hint`}
          message={t('canvas.integerRange', { min, max })}
          restore={restore}
          value={value ?? t('common.auto')}
        />
      )}
    </div>
  );
}

export function CanvasBackgroundField({
  value,
  onChange,
}: {
  value: string;
  onChange: (color: string) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const [pending, setPending] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const invalid = pending !== undefined;
  const fallback = !hexColor(value);
  useEffect(() => setPending(undefined), [value]);

  const restore = () => {
    setPending(undefined);
    input.current?.focus();
  };
  const choose = (color: string) => {
    setPending(undefined);
    if (color !== value) onChange(color);
  };
  return (
    <div className="field">
      <span>
        <label htmlFor={id}>{t('canvas.background')}</label>
      </span>
      <div className="row">
        <label className="color-field">
          <input
            type="color"
            aria-label={t('canvas.pickBackground')}
            title={t('canvas.pickBackground')}
            value={stripBackground(value)}
            onChange={(e) => choose(e.currentTarget.value)}
          />
        </label>
        <input
          ref={input}
          id={id}
          className="input code grow"
          value={pending ?? value}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid || fallback ? `${id}-hint` : undefined}
          onChange={({ currentTarget: field }) => {
            const color = field.value.trim();
            if (hexColor(color)) choose(color);
            else setPending(field.value);
          }}
          onKeyDown={(e) => {
            if (invalid && e.key === 'Escape' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.stopPropagation();
              restore();
            }
          }}
        />
      </div>
      {invalid ? (
        <FieldHint
          id={`${id}-hint`}
          message={t('canvas.backgroundFormat')}
          restore={restore}
          value={value}
        />
      ) : fallback ? (
        <small id={`${id}-hint`}>{t('canvas.backgroundFallback')}</small>
      ) : null}
    </div>
  );
}
