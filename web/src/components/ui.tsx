import * as Dialog from '@radix-ui/react-dialog';
import * as Menu from '@radix-ui/react-dropdown-menu';
import { ChevronDown, MoreHorizontal, X } from 'lucide-react';
import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type SelectHTMLAttributes,
} from 'react';
import { useTranslation } from 'react-i18next';
import { topDialog, useTopDialog } from './topLayer';

export function Field(props: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{props.label}</span>
      {props.children}
      {props.hint ? <small>{props.hint}</small> : null}
    </label>
  );
}

interface TextProps {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  className?: string;
  mono?: boolean;
  type?: string;
  autoFocus?: boolean;
  onEnter?: () => void;
  'aria-label'?: string;
  // Plain <input> attributes forms commonly need; anything else stays deliberate.
  id?: string;
  name?: string;
  disabled?: boolean;
  readOnly?: boolean;
  maxLength?: number;
  autoComplete?: string;
  list?: string;
  onBlur?: () => void;
}

export function TextInput({ value, onChange, mono, className, onEnter, ...rest }: TextProps) {
  return (
    <input
      {...rest}
      className={`input ${mono ? 'code' : ''} ${className ?? ''}`}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && onEnter && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          if (!e.repeat) onEnter();
        }
      }}
    />
  );
}

export function NumberInput(props: {
  value: number | null | undefined;
  onChange: (value: number | null) => void;
  min?: number;
  max?: number;
  step?: number;
  placeholder?: string;
}) {
  return (
    <input
      className="input"
      type="number"
      min={props.min}
      max={props.max}
      step={props.step}
      placeholder={props.placeholder}
      value={props.value ?? ''}
      onChange={(e) => props.onChange(e.target.value === '' ? null : Number(e.target.value))}
    />
  );
}

export function TextArea(props: TextProps & { rows?: number }) {
  const { value, onChange, mono, className, rows, onEnter: _onEnter, ...rest } = props;
  return (
    <textarea
      {...rest}
      rows={rows}
      className={`textarea ${mono ? 'code' : ''} ${className ?? ''}`}
      value={value}
      onChange={(e: ChangeEvent<HTMLTextAreaElement>) => onChange(e.target.value)}
    />
  );
}

export function Select<T extends string>(
  props: {
    value: T;
    onChange: (value: T) => void;
    options: { value: T; label: string }[];
  } & Omit<SelectHTMLAttributes<HTMLSelectElement>, 'value' | 'onChange'>,
) {
  // Layout props (className / style) size the wrapper, which also draws the chevron.
  const { value, onChange, options, className, style, ...rest } = props;
  return (
    <span className={`select-wrap ${className ?? ''}`} style={style}>
      <select
        {...rest}
        className="select"
        value={value}
        onChange={(e) => onChange(e.target.value as T)}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </span>
  );
}

/** Comma / Enter separated tags; paste "a, b, c" to add several at once. */
export function TagInput(props: {
  value: string[];
  onChange: (value: string[]) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  const add = (text: string) => {
    const parts = text
      .split(/[,，\n]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .filter((s) => !props.value.includes(s));
    if (parts.length) props.onChange([...props.value, ...new Set(parts)]);
    setDraft('');
  };
  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      add(draft);
    } else if (e.key === 'Backspace' && !draft && props.value.length) {
      props.onChange(props.value.slice(0, -1));
    }
  };
  return (
    <div className="tag-input">
      {props.value.map((tag) => (
        <span className="chip" key={tag}>
          {tag}
          <button
            type="button"
            aria-label={`remove ${tag}`}
            onClick={() => props.onChange(props.value.filter((t) => t !== tag))}
          >
            <X size={11} />
          </button>
        </span>
      ))}
      <input
        value={draft}
        placeholder={props.value.length ? '' : props.placeholder}
        onChange={(e) =>
          e.target.value.includes(',') ? add(e.target.value) : setDraft(e.target.value)
        }
        onKeyDown={onKey}
        onBlur={() => draft && add(draft)}
      />
    </div>
  );
}

/** Radix releases focus after unmount. A new dialog or navigation may already own it. */
export function restoreDialogFocus(target: Element | null) {
  if (document.activeElement !== document.body || !(target instanceof HTMLElement)) return;
  if (!target.isConnected || target.closest('[inert], [hidden], [aria-hidden="true"]')) return;
  const host = topDialog();
  if (!host || host.contains(target)) target.focus({ preventScroll: true });
}

// Keep ownership on the particular content node, including nested and conditionally mounted dialogs.
type DialogOpener = { button: HTMLButtonElement; href: string; dialogId?: string };
const dialogOpeners = new WeakMap<Element, DialogOpener>();

function rememberDialogOpener(target: EventTarget | null, opener: DialogOpener) {
  const dialog = target instanceof Element && target.closest('.dialog-frame[role="dialog"]');
  if (!dialog || dialog.contains(opener.button) || dialogOpeners.has(dialog)) return;
  if (opener.dialogId && opener.dialogId !== dialog.id) return;
  dialogOpeners.set(dialog, opener);
}

function returnToDialogOpener(event: Event) {
  const dialog = event.target;
  if (event.defaultPrevented || !(dialog instanceof Element) || dialog.isConnected) return;
  const opener = dialogOpeners.get(dialog);
  if (opener?.href !== window.location.href) return;
  const { button } = opener;
  restoreDialogFocus(button);
  // A rotation can move the page opener off screen. Menus and outer dialogs own their scroll.
  if (
    document.activeElement !== button ||
    !button.matches('[aria-haspopup="dialog"]') ||
    button.closest('dialog, [role="dialog"]')
  ) {
    return;
  }
  const { top, bottom, left, right } = button.getBoundingClientRect();
  if (top < 0 || bottom > window.innerHeight || left < 0 || right > window.innerWidth) {
    // Keep the restored control clear of the sticky toolbar and fixed status bar.
    button.scrollIntoView?.({ block: 'center', inline: 'nearest' });
  }
}

export function Modal(props: {
  id?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  closeDisabled?: boolean;
  onOpenAutoFocus?: ComponentProps<typeof Dialog.Content>['onOpenAutoFocus'];
  onCloseAutoFocus?: ComponentProps<typeof Dialog.Content>['onCloseAutoFocus'];
  title: ReactNode;
  description?: ReactNode;
  size?: 'md' | 'lg';
  children: ReactNode;
  footer?: ReactNode;
}) {
  const { t } = useTranslation();
  // Inside an open modal <dialog> (the reader, …) a portal to <body> would sit behind it.
  const host = useTopDialog(props.open);
  return (
    <Dialog.Root
      open={props.open}
      onOpenChange={(open) => {
        if (open || !props.closeDisabled) props.onOpenChange(open);
      }}
    >
      <Dialog.Portal container={host}>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content
          id={props.id}
          className={`dialog dialog-frame ${props.size === 'lg' ? 'lg' : ''}`}
          onOpenAutoFocus={props.onOpenAutoFocus}
          onPointerDownOutside={(event) => {
            // A toast is portalled into this dialog from outside its React tree.
            if (
              event.target instanceof Element &&
              event.target.closest('.dialog-frame > .toasts')
            ) {
              event.preventDefault();
            }
          }}
          onFocusCapture={(event) => {
            const button = event.relatedTarget;
            if (
              button instanceof HTMLButtonElement &&
              button.matches('[aria-haspopup="dialog"][aria-expanded="true"]')
            ) {
              rememberDialogOpener(event.currentTarget, {
                button,
                href: window.location.href,
                dialogId: button.getAttribute('aria-controls') ?? undefined,
              });
            }
          }}
          onCloseAutoFocus={props.onCloseAutoFocus ?? returnToDialogOpener}
        >
          <header className="dialog-head">
            <Dialog.Close asChild>
              <button
                className="btn ghost icon sm dialog-close"
                aria-label={t('common.close')}
                disabled={props.closeDisabled}
              >
                <X size={16} />
              </button>
            </Dialog.Close>
            <Dialog.Title>{props.title}</Dialog.Title>
          </header>
          <div className="dialog-body" tabIndex={0}>
            {props.description ? (
              <Dialog.Description className="dialog-desc">{props.description}</Dialog.Description>
            ) : (
              <Dialog.Description className="sr-only" />
            )}
            {props.children}
          </div>
          {props.footer ? <div className="dialog-foot">{props.footer}</div> : null}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Switch(props: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
}) {
  return (
    <label className="row small soft" style={{ cursor: 'pointer' }}>
      <span className="switch">
        <input
          type="checkbox"
          role="switch"
          checked={props.checked}
          aria-checked={props.checked}
          onChange={(e) => props.onChange(e.target.checked)}
        />
        <span className="switch-track" aria-hidden="true" />
      </span>
      {props.label}
    </label>
  );
}

export interface MenuAction {
  label: ReactNode;
  icon?: ReactNode;
  onSelect: () => void;
  /** Identify the intended dialog when an action waits for a save before opening it. */
  dialogId?: string;
  danger?: boolean;
  disabled?: boolean;
}

export function ActionMenu(props: {
  actions: MenuAction[];
  label?: string;
  /** Show a labelled command in toolbars, otherwise use the compact overflow button. */
  triggerIcon?: ReactNode;
  disabled?: boolean;
  title?: string;
  triggerRef?: Ref<HTMLButtonElement>;
  onCloseAutoFocus?: ComponentProps<typeof Menu.Content>['onCloseAutoFocus'];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const host = useTopDialog(open);
  const trigger = useRef<HTMLButtonElement>(null);
  const selection = useRef<DialogOpener | null>(null);
  const handOff = (target: EventTarget | null) => {
    if (selection.current) rememberDialogOpener(target, selection.current);
    selection.current = null;
  };
  const pendingTap = useRef(false);
  const cancelTap = () => {
    pendingTap.current = false;
  };
  return (
    <Menu.Root open={open} onOpenChange={setOpen}>
      <Menu.Trigger
        ref={trigger}
        asChild
        disabled={props.disabled}
        onPointerDown={(e) => {
          // Radix opens on press. For touch, wait for the browser's click after a tap.
          pendingTap.current =
            e.pointerType === 'touch' && e.button === 0 && !e.ctrlKey && !e.defaultPrevented;
          if (pendingTap.current) e.preventDefault();
        }}
        onPointerCancel={cancelTap}
        onContextMenu={cancelTap}
        onClick={() => {
          if (!pendingTap.current) return;
          cancelTap();
          setOpen(!open);
        }}
      >
        <button
          ref={props.triggerRef}
          onBlur={(event) => handOff(event.relatedTarget)}
          type="button"
          className={props.triggerIcon ? 'btn menu-trigger' : 'btn ghost icon sm'}
          aria-label={props.label ?? t('common.more')}
          title={props.title ?? props.label ?? t('common.more')}
        >
          {props.triggerIcon ? (
            <>
              {props.triggerIcon}
              <span>{props.label}</span>
              <ChevronDown size={13} />
            </>
          ) : (
            <MoreHorizontal size={16} />
          )}
        </button>
      </Menu.Trigger>
      <Menu.Portal container={host}>
        <Menu.Content
          className="menu"
          align={props.triggerIcon ? 'start' : 'end'}
          collisionPadding={8}
          sideOffset={4}
          onCloseAutoFocus={(event) => {
            props.onCloseAutoFocus?.(event);
            if (event.defaultPrevented) {
              selection.current = null;
              return;
            }
            // The action can open a dialog before Radix releases the menu. For a slower
            // action, focus returns to the trigger first and its blur handles the handoff.
            const active = document.activeElement;
            if (
              active !== document.body ||
              trigger.current?.closest('[inert], [aria-hidden="true"]') ||
              (selection.current && selection.current.href !== window.location.href)
            ) {
              event.preventDefault();
              handOff(active);
            } else if (!selection.current?.dialogId) selection.current = null;
          }}
        >
          {props.actions.map((a, i) => (
            <Menu.Item
              key={i}
              className={`menu-item ${a.danger ? 'danger' : ''}`}
              disabled={a.disabled}
              aria-haspopup={a.dialogId ? 'dialog' : undefined}
              onSelect={(event) => {
                const button = trigger.current;
                if (button) {
                  selection.current = { button, href: window.location.href, dialogId: a.dialogId };
                }
                const select: (event: Event) => void = a.onSelect;
                select(event);
                if (event.defaultPrevented) selection.current = null;
              }}
            >
              {a.icon}
              {a.label}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  );
}

/** Empty state: optional icon and title, a line of guidance, and the next action. */
export function Empty(props: {
  children?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  title?: ReactNode;
  compact?: boolean;
}) {
  return (
    <div className={`empty ${props.compact ? 'compact' : ''}`}>
      {props.icon ? <div className="empty-icon">{props.icon}</div> : null}
      {props.title ? <div className="empty-title">{props.title}</div> : null}
      {props.children ? <div className="empty-body">{props.children}</div> : null}
      {props.action ? <div className="empty-action">{props.action}</div> : null}
    </div>
  );
}

export function Loading({ label }: { label?: ReactNode }) {
  const { t } = useTranslation();
  return (
    <div className="loading" role="status">
      <span className="spinner" />
      {label ?? t('common.loading')}
    </div>
  );
}

export function Progress({ value, className }: { value: number; className?: string }) {
  return (
    <div className={`progress ${className ?? ''}`}>
      <i style={{ width: `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%` }} />
    </div>
  );
}

/** Hidden file input behind a button. */
export function FilePick(props: {
  accept?: string;
  onFile: (file: File) => void;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button
        type="button"
        className={props.className ?? 'btn'}
        disabled={props.disabled}
        onClick={() => input.current?.click()}
      >
        {props.children}
      </button>
      <input
        ref={input}
        type="file"
        hidden
        accept={props.accept}
        disabled={props.disabled}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) props.onFile(file);
          e.target.value = '';
        }}
      />
    </>
  );
}

/**
 * A title edited in place: saves trimmed text on blur / Enter, Escape reverts, and an emptied
 * field snaps back to the saved value instead of saving nothing.
 */
export function InlineTitle(props: {
  value: string;
  onSave: (value: string) => void | Promise<unknown>;
  autoFocus?: boolean;
  onCancel?: () => void;
  onFinish?: () => void;
  label: string;
  className?: string;
  placeholder?: string;
  /** Optional fields (a subtitle) may be cleared. */
  allowEmpty?: boolean;
}) {
  const [draft, setDraft] = useState(props.value);
  const cancel = useRef(false);
  const dirty = useRef(false);
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!dirty.current) setDraft(props.value);
  }, [props.value]);
  const commit = () => {
    if (saving.current) return;
    const next = draft.trim();
    if (cancel.current || (!next && !props.allowEmpty)) {
      cancel.current = false;
      dirty.current = false;
      setFailed(false);
      setDraft(props.value);
      return;
    }
    setDraft(next);
    if (next === props.value) {
      dirty.current = false;
      props.onFinish?.();
      return;
    }
    saving.current = true;
    try {
      const result = props.onSave(next);
      if (result) {
        setPending(true);
        void result
          .then(
            () => {
              dirty.current = false;
              setFailed(false);
              props.onFinish?.();
            },
            () => {
              dirty.current = true;
              setFailed(true);
            },
          )
          .finally(() => {
            saving.current = false;
            setPending(false);
          });
      } else {
        saving.current = false;
        dirty.current = false;
        setFailed(false);
        props.onFinish?.();
      }
    } catch {
      saving.current = false;
      dirty.current = true;
      setFailed(true);
    }
  };
  return (
    <input
      className={props.className ?? 'input title'}
      autoFocus={props.autoFocus}
      value={draft}
      aria-label={props.label}
      title={props.label}
      placeholder={props.placeholder}
      disabled={pending}
      aria-busy={pending || undefined}
      aria-invalid={failed || undefined}
      onChange={(e) => {
        dirty.current = true;
        setDraft(e.target.value);
      }}
      onBlur={commit}
      onKeyDown={(e) => {
        // Enter while an IME is composing (e.g. Chinese pinyin) confirms the composition, not the title.
        if (e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          e.currentTarget.blur();
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          cancel.current = true;
          e.currentTarget.blur();
          props.onCancel?.();
        }
      }}
    />
  );
}
