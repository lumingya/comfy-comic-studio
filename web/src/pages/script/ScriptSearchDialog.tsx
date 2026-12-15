import { useQueryClient } from '@tanstack/react-query';
import { ArrowUpRight, ChevronLeft, ChevronRight, Lock, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { editPanelText, episodeQuery } from '../../api/series';
import type { Episode, PanelTextChange } from '../../api/types';
import { flushEditors } from '../../app/useAutoDraft';
import { toast, toastError } from '../../components/toast';
import { Modal, Select } from '../../components/ui';
import { findScriptText, type ScriptMatch, type SearchFilter } from './scriptSearch';
import './script-search.css';

const fields = ['all', 'description', 'dialogue', 'positive', 'negative'] as const;
const perPage = 24;

function MatchText({ match }: { match: ScriptMatch }) {
  const { t } = useTranslation();
  const { before, first, change } = match;
  const [expanded, setExpanded] = useState(false);
  const start = expanded ? 0 : Math.max(0, first.start - 70);
  const end = expanded ? before.length : first.end + 110;
  const afterStart = Math.min(start, Math.max(0, (change?.after.length ?? 0) - 100));
  const long = start > 0 || end < before.length || (change?.after.length ?? 0) > end;
  return (
    <div className="script-match-text">
      <div dir="auto">
        {start > 0 && '…'}
        {before.slice(start, first.start)}
        <mark>{before.slice(first.start, first.end)}</mark>
        {before.slice(first.end, end)}
        {end < before.length && '…'}
      </div>
      {change && (
        <div className="script-match-after" dir="auto">
          <span className="sr-only">{t('batch.after')}</span>
          {afterStart > 0 && '…'}
          {change.after.slice(afterStart, expanded ? undefined : end) || t('scriptFind.cleared')}
          {!expanded && end < change.after.length && '…'}
        </div>
      )}
      {(long || expanded) && (
        <button type="button" className="btn ghost sm" onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'scriptFind.collapse' : 'scriptFind.expand')}
        </button>
      )}
    </div>
  );
}

interface SearchProps {
  initial: Episode;
  selected: string[];
  initialQuery: string;
  returnFocus?: RefObject<HTMLElement | null>;
  onJump: (match: ScriptMatch) => void;
  onClose: () => void;
}

export function ScriptSearchDialog({
  initial,
  selected,
  initialQuery,
  returnFocus,
  onJump,
  onClose,
}: SearchProps) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [snapshot, setSnapshot] = useState(initial);
  const [query, setQuery] = useState(initialQuery);
  const [replacement, setReplacement] = useState('');
  const [replace, setReplace] = useState(false);
  const [remove, setRemove] = useState(false);
  const [field, setField] = useState<SearchFilter>('all');
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [limited, setLimited] = useState(selected.length > 0);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [error, setError] = useState('');
  const lock = useRef(false);
  const jumping = useRef(false);
  const search = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLOListElement>(null);
  const changing = replace && (!!replacement || remove);
  const matches = useMemo(
    () =>
      findScriptText(snapshot, {
        query,
        field,
        caseSensitive,
        panelIds: limited ? new Set(selected) : undefined,
        replacement: changing ? replacement : undefined,
      }),
    [snapshot, query, field, caseSensitive, limited, selected, changing, replacement],
  );
  const editable = matches.filter((m) => m.change);
  const changes: PanelTextChange[] = editable
    .filter((m) => !excluded.has(m.key))
    .map((m) => m.change!);
  const pages = Math.max(1, Math.ceil(matches.length / perPage));
  const canSubmit = changes.length > 0 && changes.length <= 10000 && !busy && !stale;
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [page, query, field, caseSensitive, limited]);
  const reset = () => {
    setPage(0);
    setExcluded(new Set());
    if (!stale) setError('');
  };
  const toggle = (key: string) => {
    const next = new Set(excluded);
    if (!next.delete(key)) next.add(key);
    setExcluded(next);
  };
  const jump = (match: ScriptMatch) => {
    if (busy || stale) return;
    jumping.current = true;
    onJump(match);
  };
  const run = async (refresh = false) => {
    if (lock.current || (!refresh && !canSubmit)) return;
    lock.current = true;
    setBusy(true);
    setError('');
    let submitted = false;
    try {
      await flushEditors();
      if (refresh) {
        const latest = await qc.fetchQuery({ ...episodeQuery(snapshot.id), staleTime: 0 });
        setSnapshot(latest);
        setPage(0);
        setExcluded(
          new Set(findScriptText(latest, { query, caseSensitive, field }).map((m) => m.key)),
        );
        setStale(false);
        return;
      }
      submitted = true;
      const saved = await editPanelText(qc, snapshot.id, { revision: snapshot.revision, changes });
      const inverse = changes.map((item) => ({ ...item, before: item.after, after: item.before }));
      let undoing = false;
      const undo = async () => {
        if (undoing) return;
        undoing = true;
        try {
          await flushEditors();
          await editPanelText(qc, snapshot.id, { revision: saved.revision, changes: inverse });
          toast(t('scriptFind.undone'));
        } catch (failure) {
          if (failure instanceof ApiError && failure.status === 409)
            toastError(new Error(t('scriptFind.undoConflict')));
          else toastError(failure);
        }
      };
      onClose();
      toast(t('scriptFind.done', { count: changes.length }), {
        duration: 10000,
        action: { label: t('common.undo'), onClick: () => void undo() },
      });
    } catch (failure) {
      if (submitted && failure instanceof ApiError && failure.status === 409) setStale(true);
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
      lock.current = false;
    }
  };
  const itemLabel = (match: ScriptMatch) => {
    const line = match.dialogueIndex === undefined ? '' : ' ' + (match.dialogueIndex + 1);
    return (
      t('batch.previewPanel', { n: match.number }) + ' · ' + t(`scriptFind.${match.field}`) + line
    );
  };

  return (
    <Modal
      id="script-find"
      open
      title={t('scriptFind.title')}
      onOpenChange={(open) => !open && onClose()}
      closeDisabled={busy}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        search.current?.focus();
        search.current?.select();
      }}
      onCloseAutoFocus={(event) => {
        if (jumping.current) event.preventDefault();
        else if (returnFocus?.current?.isConnected) {
          event.preventDefault();
          returnFocus.current.focus({ preventScroll: true });
        }
      }}
      footer={
        <>
          <button type="button" className="btn ghost" disabled={busy} onClick={onClose}>
            {t('common.close')}
          </button>
          {stale ? (
            <button className="btn primary" disabled={busy} onClick={() => void run(true)}>
              {t('recovery.refresh')}
            </button>
          ) : replace ? (
            <button className="btn primary" disabled={!canSubmit} onClick={() => void run()}>
              {t('scriptFind.apply', { count: changes.length })}
            </button>
          ) : null}
        </>
      }
    >
      <fieldset className="script-find-controls" disabled={busy}>
        <div className="script-find-entry">
          <label>
            <Search size={16} aria-hidden />
            <input
              ref={search}
              className="input"
              type="search"
              autoComplete="off"
              aria-label={t('scriptFind.find')}
              placeholder={t('scriptFind.find')}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                reset();
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229)
                  return;
                event.preventDefault();
                if (!replace && matches.length) jump(matches[page * perPage]);
              }}
            />
          </label>
          <button
            type="button"
            className="btn sm"
            aria-pressed={replace}
            onClick={() => {
              setReplace(!replace);
              setRemove(false);
            }}
          >
            {t('scriptFind.replace')}
          </button>
        </div>
        {replace && (
          <div className="script-find-entry">
            <input
              className="input"
              autoComplete="off"
              aria-label={t('scriptFind.with')}
              placeholder={t('scriptFind.with')}
              value={replacement}
              onChange={(event) => {
                setReplacement(event.target.value);
                setRemove(false);
              }}
            />
            {!replacement && (
              <label className="small">
                <input
                  type="checkbox"
                  checked={remove}
                  onChange={(e) => setRemove(e.target.checked)}
                />
                {t('scriptFind.erase')}
              </label>
            )}
          </div>
        )}
        <div className="script-find-filters small">
          <Select
            value={field}
            onChange={(value) => {
              setField(value);
              reset();
            }}
            aria-label={t('scriptFind.scope')}
            options={fields.map((value) => ({ value, label: t(`scriptFind.${value}`) }))}
          />
          <label>
            <input
              type="checkbox"
              checked={caseSensitive}
              onChange={(e) => {
                setCaseSensitive(e.target.checked);
                reset();
              }}
            />
            {t('scriptFind.case')}
          </label>
          {!!selected.length && (
            <label>
              <input
                type="checkbox"
                checked={limited}
                onChange={(e) => {
                  setLimited(e.target.checked);
                  reset();
                }}
              />
              {t('scriptFind.selected', { count: selected.length })}
            </label>
          )}
        </div>
      </fieldset>
      {replace && <p className="script-find-help small muted">{t('scriptFind.safety')}</p>}
      {(stale || error || changes.length > 10000) && (
        <p className="script-find-error small" role="alert">
          {stale && t('scriptFind.refresh')} {error}{' '}
          {changes.length > 10000 && t('scriptFind.narrow')}
        </p>
      )}
      <div className="script-find-status small">
        <span aria-live="polite">
          {!query
            ? t('scriptFind.empty')
            : !matches.length
              ? t('scriptFind.none')
              : t('scriptFind.found', {
                  count: matches.reduce((n, m) => n + m.count, 0),
                  panels: new Set(matches.map((m) => m.panelId)).size,
                })}
        </span>
        {changing && !!editable.length && (
          <span>
            {changes.length < editable.length && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy || stale}
                onClick={() => setExcluded(new Set())}
              >
                {t('scriptFind.select')}
              </button>
            )}
            {!!changes.length && (
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy || stale}
                onClick={() => setExcluded(new Set(editable.map((m) => m.key)))}
              >
                {t('scriptFind.clear')}
              </button>
            )}
          </span>
        )}
      </div>
      {!!matches.length && (
        <ol className="script-match-list" ref={list}>
          {matches.slice(page * perPage, (page + 1) * perPage).map((m) => (
            <li key={m.key}>
              <div className="script-match-heading small">
                {m.change && (
                  <input
                    type="checkbox"
                    aria-label={itemLabel(m)}
                    disabled={busy || stale}
                    checked={!excluded.has(m.key)}
                    onChange={() => toggle(m.key)}
                  />
                )}
                {m.reason === 'locked' && <Lock size={12} aria-hidden />}
                <button
                  type="button"
                  className="btn ghost sm"
                  onClick={() => jump(m)}
                  aria-label={t('scriptFind.jump', { field: itemLabel(m) })}
                  disabled={busy || stale}
                >
                  {itemLabel(m)}
                  <ArrowUpRight size={13} />
                </button>
                <span className="muted">
                  {m.reason
                    ? t(`scriptFind.${m.reason}`)
                    : m.skipped
                      ? t('scriptFind.skipped', { count: m.skipped })
                      : m.count > 1
                        ? t('scriptFind.multiple', { count: m.count })
                        : null}
                </span>
              </div>
              <MatchText match={m} />
            </li>
          ))}
        </ol>
      )}
      {pages > 1 && (
        <div className="script-find-pages small">
          <button
            className="btn icon sm"
            disabled={!page || busy}
            onClick={() => setPage(page - 1)}
            aria-label={t('scriptFind.prev')}
          >
            <ChevronLeft size={15} />
          </button>
          <span>
            {page + 1} / {pages}
          </span>
          <button
            className="btn icon sm"
            disabled={page === pages - 1 || busy}
            onClick={() => setPage(page + 1)}
            aria-label={t('scriptFind.next')}
          >
            <ChevronRight size={15} />
          </button>
        </div>
      )}
    </Modal>
  );
}
