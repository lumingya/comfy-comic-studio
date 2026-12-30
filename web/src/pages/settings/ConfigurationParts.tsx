import { ChevronDown } from 'lucide-react';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { UNSAFE_DataRouterContext } from 'react-router-dom';
import { useUnsavedGuard } from '../../app/autosave';
import { confirm } from '../../components/confirm';
import { TextInput } from '../../components/ui';

/** A saved key is a server sentinel, never editable password text. */
export function SecretInput({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const saved = value === '••••••';
  return (
    <span className="config-secret">
      <TextInput
        mono
        type="password"
        autoComplete="new-password"
        value={saved ? '' : value}
        placeholder={saved ? t('config.secret.saved') : ''}
        onChange={onChange}
      />
      {value ? (
        <button type="button" className="btn ghost sm" onClick={() => onChange('')}>
          {t('config.secret.clear')}
        </button>
      ) : null}
    </span>
  );
}

/** The app uses a data router; isolated section previews may only have a MemoryRouter. */
export function ConfigurationGuard({ dirty }: { dirty: boolean }) {
  const router = useContext(UNSAFE_DataRouterContext);
  return router ? <RouteGuard dirty={dirty} /> : null;
}

function RouteGuard({ dirty }: { dirty: boolean }) {
  useUnsavedGuard(dirty, true);
  return null;
}

export function Advanced({
  title,
  hint,
  children,
  lazy = false,
}: {
  title: string;
  hint?: string;
  children: ReactNode | (() => ReactNode);
  lazy?: boolean;
}) {
  const [visited, setVisited] = useState(!lazy);
  return (
    <details
      className="config-advanced"
      onToggle={(event) => {
        if (event.currentTarget.open) setVisited(true);
      }}
    >
      <summary>
        <span className="grow">
          <strong>{title}</strong>
          {hint ? <small>{hint}</small> : null}
        </span>
        <ChevronDown size={16} aria-hidden />
      </summary>
      {visited ? (
        <div className="config-advanced-body">
          {typeof children === 'function' ? children() : children}
        </div>
      ) : null}
    </details>
  );
}

export function ConfigurationSaveBar({
  dirty,
  pending,
  busy = false,
  invalid = false,
  issue,
  onCancel,
}: {
  dirty: boolean;
  pending: boolean;
  busy?: boolean;
  invalid?: boolean;
  issue?: { label: string; onClick: () => void };
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement>(null);
  const visible = dirty || pending;
  useLayoutEffect(() => {
    const bar = barRef.current;
    const form = bar?.closest('form');
    if (!visible || !bar || !form) return;
    let frame = 0;
    const reveal = () => {
      const field = document.activeElement;
      if (!(field instanceof HTMLElement) || !form.contains(field) || bar.contains(field)) return;
      const bounds = field.getBoundingClientRect();
      if (!bounds.width || !bounds.height) return;
      const actions = bar.getBoundingClientRect();
      const gap = 8;
      const availableTop =
        (document.getElementById('topbar')?.getBoundingClientRect().bottom ?? 0) + gap;
      const overlapsActions = bounds.right > actions.left && bounds.left < actions.right;
      const availableBottom = (overlapsActions ? actions.top : window.innerHeight) - gap;
      const label = field
        .closest('label.field')
        ?.querySelector(':scope > span')
        ?.getBoundingClientRect();
      const top =
        label && bounds.bottom - label.top <= availableBottom - availableTop
          ? Math.min(label.top, bounds.top)
          : bounds.top;
      if (top < availableTop)
        window.scrollBy({ top: Math.floor(top - availableTop), behavior: 'instant' });
      else if (bounds.bottom > availableBottom) {
        const shift = Math.min(bounds.bottom - availableBottom, top - availableTop);
        if (shift > 0) window.scrollBy({ top: Math.ceil(shift), behavior: 'instant' });
      }
    };
    const afterFocus = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(reveal);
    };
    // Wait for native focus scrolling, but correct layout changes in the same paint.
    const layout = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(reveal);
    layout?.observe(form);
    layout?.observe(bar);
    form.addEventListener('focusin', afterFocus);
    window.addEventListener('resize', afterFocus);
    afterFocus();
    return () => {
      cancelAnimationFrame(frame);
      layout?.disconnect();
      form.removeEventListener('focusin', afterFocus);
      window.removeEventListener('resize', afterFocus);
    };
  }, [visible]);
  if (!visible) return null;
  return (
    <div ref={barRef} className="config-save-bar" role="status">
      {issue && !pending ? (
        <button
          className="config-save-issue grow"
          type="button"
          onClick={issue.onClick}
          title={issue.label}
        >
          {issue.label}
        </button>
      ) : (
        <span className={`grow small ${dirty ? 'warn-text' : 'muted'}`}>
          {pending ? t('config.saving') : t('config.unsaved')}
        </span>
      )}
      {dirty ? (
        <button type="button" className="btn ghost" disabled={pending || busy} onClick={onCancel}>
          {t('common.cancel')}
        </button>
      ) : null}
      <button type="submit" className="btn primary" disabled={!dirty || pending || busy || invalid}>
        {t('common.save')}
      </button>
    </div>
  );
}

export function useDiscardChanges() {
  const { t } = useTranslation();
  return (dirty: boolean, onConfirmAutoFocus?: () => void) =>
    !dirty ||
    confirm({
      title: t('common.unsavedTitle'),
      description: t('common.unsavedBody'),
      confirmLabel: t('common.leave'),
      danger: true,
      onConfirmAutoFocus,
    });
}

export function validHttpUrl(value: string, optional = false): boolean {
  if (!value.trim()) return optional;
  try {
    const url = new URL(value.trim());
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function jsonObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('JSON must be an object');
  }
  return value as Record<string, unknown>;
}

export function saveJson(value: unknown, filename: string) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
