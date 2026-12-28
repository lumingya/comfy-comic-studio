import { useId, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../app/icons';
import { shortcutBlocked } from '../../app/shortcuts';
import { toastError } from '../../components/toast';

/** The name field and its two actions are one focus boundary. */
export function WorkshopName({
  label,
  inputLabel,
  inputRef,
  editing,
  name,
  failed,
  onStart,
  onChange,
  onCommit,
  onSave,
  onCancel,
  children,
  menu,
}: {
  label: string;
  inputLabel: string;
  inputRef: RefObject<HTMLInputElement | null>;
  editing: boolean;
  name: string;
  failed?: boolean;
  onStart: () => void;
  onChange?: (value: string) => void;
  onCommit: (value: string) => void | Promise<void>;
  onSave: (value: string) => void | Promise<void>;
  onCancel: () => void;
  children: ReactNode;
  menu: ReactNode;
}) {
  const { t } = useTranslation();
  const errorId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const committing = useRef(false);
  const [invalid, setInvalid] = useState(false);
  const action = editing ? t('ws.done') : t('ws.rename');
  const restore = () => trigger.current?.focus({ preventScroll: true });
  const cancel = () => {
    if (committing.current) return;
    setInvalid(false);
    restore();
    onCancel();
  };
  const commit = async (explicit: boolean, keepEditing = false) => {
    const field = inputRef.current;
    if (!field || committing.current || (!explicit && failed)) return;
    if (!field.value.trim()) {
      setInvalid(true);
      if (explicit) field.focus({ preventScroll: true });
      return;
    }
    committing.current = true;
    if (explicit && !keepEditing) restore();
    try {
      await (keepEditing ? onSave : onCommit)(field.value.trim());
    } catch (error) {
      toastError(error);
    } finally {
      committing.current = false;
    }
  };
  return (
    <div
      className="workshop-name"
      onBlur={(event) => {
        if (editing && !event.currentTarget.contains(event.relatedTarget)) void commit(false);
      }}
      onKeyDown={(event) => {
        if (!editing || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel();
        } else if (event.target === inputRef.current && event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          void commit(true);
        } else if (
          (event.ctrlKey || event.metaKey) &&
          !event.shiftKey &&
          !event.altKey &&
          event.key.toLowerCase() === 's' &&
          !shortcutBlocked(event, event.currentTarget, true)
        ) {
          event.preventDefault();
          if (!event.repeat) void commit(true, true);
        }
      }}
    >
      <label>
        {label}
        {editing ? (
          <input
            ref={inputRef}
            autoFocus
            aria-label={inputLabel}
            aria-invalid={invalid || undefined}
            aria-describedby={invalid ? errorId : undefined}
            {...(onChange ? { value: name } : { defaultValue: name })}
            onChange={(e) => {
              setInvalid(false);
              onChange?.(e.target.value);
            }}
          />
        ) : (
          children
        )}
      </label>
      <button
        type="button"
        ref={trigger}
        className={editing ? 'btn icon active' : 'btn ghost icon'}
        aria-label={action}
        title={action}
        onMouseDown={(e) => {
          if (editing) e.preventDefault();
        }}
        onClick={(event) => {
          if (event.detail > 1) return;
          if (editing) void commit(true);
          else {
            setInvalid(false);
            onStart();
          }
        }}
      >
        <Icon name={editing ? 'check' : 'edit'} />
      </button>
      {editing ? (
        <button
          type="button"
          className="btn ghost icon"
          aria-label={t('common.cancel')}
          title={t('common.cancel')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={cancel}
        >
          <Icon name="close" />
        </button>
      ) : null}
      <span className="workshop-item-menu" hidden={editing}>
        {menu}
      </span>
      {editing && invalid ? (
        <span id={errorId} className="save-state error" role="alert">
          {t('workshopSource.titleRequired')}
        </span>
      ) : null}
    </div>
  );
}
