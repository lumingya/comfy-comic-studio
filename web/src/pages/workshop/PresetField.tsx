import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

/** Keep incomplete names local. Never write a stale input over a refreshed field. */
export function PresetField({
  value,
  onCommit,
  normalize = (text) => text.trim(),
  validate,
  ...input
}: {
  value: string;
  onCommit: (value: string) => void;
  normalize?: (value: string) => string;
  validate?: (value: string) => string | undefined;
  className?: string;
  id?: string;
  autoFocus?: boolean;
  'aria-label'?: string;
}) {
  const { t } = useTranslation();
  const [edit, setEdit] = useState<{ base: string; text: string } | null>(null);
  const errorId = useId();
  const next = edit ? normalize(edit.text) : value;
  const error =
    edit && next !== value
      ? edit.base !== value
        ? t('ws.presets.fieldChanged', { value })
        : validate?.(next)
      : undefined;
  const commit = () => {
    if (!edit || error) return;
    setEdit(null);
    if (next !== value) onCommit(next);
  };
  return (
    <>
      <input
        {...input}
        value={edit?.text ?? value}
        onFocus={input.autoFocus ? (event) => event.currentTarget.select() : undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        onChange={(event) => setEdit({ base: edit?.base ?? value, text: event.target.value })}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.keyCode === 229 || event.nativeEvent.isComposing) return;
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setEdit(null);
          } else if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            if (!error) event.currentTarget.blur();
          } else if (
            (event.ctrlKey || event.metaKey) &&
            !event.shiftKey &&
            !event.altKey &&
            event.key.toLowerCase() === 's' &&
            !event.repeat
          ) {
            // The page shortcut flushes the shared draft after this field commits.
            commit();
          }
        }}
      />
      {error ? (
        <span className="save-state error" id={errorId} role="alert">
          {error}
        </span>
      ) : null}
    </>
  );
}
