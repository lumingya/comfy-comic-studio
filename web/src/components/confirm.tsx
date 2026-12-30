import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { create } from 'zustand';
import { Modal, restoreDialogFocus } from './ui';

export interface ConfirmOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  /** Red confirm button for irreversible actions. */
  danger?: boolean;
  /** Restore a caller-owned trigger after a dismissed dialog releases its focus scope. */
  onCancelAutoFocus?: () => void;
  /** Opt in when confirmation keeps the user on the same screen. */
  onConfirmAutoFocus?: () => void;
}

interface Pending extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

const useConfirmStore = create<{ pending: Pending | null }>(() => ({ pending: null }));

function rememberOpener() {
  const opener = document.activeElement;
  return () => restoreDialogFocus(opener);
}

/** Ask before an irreversible action: `if (await confirm({...})) doIt()`. */
export function confirm(options: ConfirmOptions): Promise<boolean> {
  useConfirmStore.getState().pending?.resolve(false);
  const onCancelAutoFocus = options.onCancelAutoFocus ?? rememberOpener();
  return new Promise((resolve) =>
    useConfirmStore.setState({ pending: { ...options, onCancelAutoFocus, resolve } }),
  );
}

export interface PromptOptions {
  title: string;
  /** Label of the single text field, e.g. 资产名称. */
  label: string;
  value?: string;
  placeholder?: string;
  confirmLabel?: string;
  /** Blank input cannot be confirmed (legacy textModal: 名称不能为空). */
  required?: boolean;
}

interface PendingPrompt extends PromptOptions {
  onCancelAutoFocus: () => void;
  resolve: (value: string | null) => void;
}

const usePromptStore = create<{ pending: PendingPrompt | null }>(() => ({ pending: null }));

/** Ask for one line of text (the legacy `textModal`); resolves `null` when dismissed. */
export function promptText(options: PromptOptions): Promise<string | null> {
  usePromptStore.getState().pending?.resolve(null);
  const onCancelAutoFocus = rememberOpener();
  return new Promise((resolve) =>
    usePromptStore.setState({ pending: { ...options, onCancelAutoFocus, resolve } }),
  );
}

function PromptHost() {
  const { t } = useTranslation();
  const pending = usePromptStore((s) => s.pending);
  // Radix keeps the dialog mounted while it fades out. Keep the same copy and layout.
  const [closing, setClosing] = useState<PromptOptions & { onCancelAutoFocus?: () => void }>();
  const copy = pending ?? closing;
  const [text, setText] = useState('');
  useLayoutEffect(() => {
    if (pending) setText(pending.value ?? '');
  }, [pending]);
  const blocked = !!copy?.required && !text.trim();
  function settlePrompt(value: string | null) {
    const current = usePromptStore.getState().pending;
    if (!current) return;
    setClosing({
      ...current,
      onCancelAutoFocus: value === null ? current.onCancelAutoFocus : undefined,
    });
    usePromptStore.setState({ pending: null });
    current.resolve(value);
  }
  const submit = () => {
    if (blocked) return;
    settlePrompt(text.trim());
  };
  return (
    <Modal
      open={!!pending}
      onOpenChange={(open) => !open && settlePrompt(null)}
      onCloseAutoFocus={() => {
        setClosing(undefined);
        if (!usePromptStore.getState().pending) closing?.onCancelAutoFocus?.();
      }}
      title={copy?.title ?? ''}
      footer={
        <>
          <button type="button" className="btn ghost" onClick={() => settlePrompt(null)}>
            {t('common.cancel')}
          </button>
          <button type="submit" form="prompt-text-form" className="btn primary" disabled={blocked}>
            {copy?.confirmLabel ?? t('common.confirm')}
          </button>
        </>
      }
    >
      <form
        id="prompt-text-form"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className="field">
          <span className="label">{copy?.label}</span>
          <input
            autoFocus
            value={text}
            placeholder={copy?.placeholder}
            onChange={(e) => setText(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
          />
        </label>
      </form>
    </Modal>
  );
}

/** Mounted once in the shell. */
export function ConfirmHost() {
  const { t } = useTranslation();
  const pending = useConfirmStore((s) => s.pending);
  const initialButton = useRef<HTMLButtonElement>(null);
  const [closing, setClosing] = useState<{ copy: ConfirmOptions; restore?: () => void }>();
  const copy = pending ?? closing?.copy;
  function settle(ok: boolean) {
    const current = useConfirmStore.getState().pending;
    if (!current) return;
    // Radix unmounts the focus scope after the closing animation, once pending is null.
    setClosing({
      copy: current,
      restore: ok ? current.onConfirmAutoFocus : current.onCancelAutoFocus,
    });
    useConfirmStore.setState({ pending: null });
    current.resolve(ok);
  }
  return (
    <>
      <Modal
        open={!!pending}
        onOpenChange={(open) => !open && settle(false)}
        onOpenAutoFocus={(event) => {
          // An outer modal still traps React's autoFocus until Radix activates this scope.
          event.preventDefault();
          initialButton.current?.focus({ preventScroll: true });
        }}
        onCloseAutoFocus={(event) => {
          const restore = closing?.restore;
          setClosing(undefined);
          if (!restore || useConfirmStore.getState().pending) return;
          event.preventDefault();
          restore();
        }}
        title={copy?.title ?? ''}
        description={copy?.description}
        footer={
          <>
            {/* Enter must not destroy anything: destructive dialogs start on Cancel. */}
            <button
              className="btn ghost"
              ref={copy?.danger ? initialButton : undefined}
              onClick={() => settle(false)}
            >
              {t('common.cancel')}
            </button>
            <button
              className={`btn ${copy?.danger ? 'danger solid' : 'primary'}`}
              ref={copy?.danger ? undefined : initialButton}
              onClick={() => settle(true)}
            >
              {copy?.confirmLabel ?? t('common.confirm')}
            </button>
          </>
        }
      >
        {null}
      </Modal>
      <PromptHost />
    </>
  );
}
