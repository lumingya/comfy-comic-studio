import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  applyVariable,
  findVariable,
  previewVariable,
  refreshOrganizedWork,
  type VariableCommand,
  type VariablePreview,
  type VariableSearch,
} from '../../api/longform';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { flushEditors } from '../../app/useAutoDraft';
import { toast } from '../../components/toast';
import { Field, Modal, Select, TextArea, TextInput } from '../../components/ui';
import './longform.css';

const validKey = (key: string) => /^[^\s{}]{1,64}$/u.test(key);

export function VariableToolsDialog({
  id,
  seriesId,
  onClose,
}: {
  id?: string;
  seriesId: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const episodes = useEpisodeDirectory(seriesId);
  const [key, setKey] = useState('');
  const [action, setAction] = useState<VariableCommand['action']>('rename');
  const [value, setValue] = useState('');
  const [includeLocked, setIncludeLocked] = useState(false);
  const [found, setFound] = useState<VariableSearch | null>(null);
  const [preview, setPreview] = useState<VariablePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const command: VariableCommand = { key, action, value, include_locked: includeLocked };
  const run = async (step: 'find' | 'preview' | 'apply') => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await flushEditors();
      if (step === 'find') {
        setPreview(null);
        setFound(await findVariable(seriesId, key));
      } else if (step === 'preview') {
        setPreview(await previewVariable(seriesId, command));
      } else if (preview && !preview.conflicts.length) {
        const result = await applyVariable(seriesId, { ...command, expected_head: preview.head });
        await refreshOrganizedWork(qc, seriesId, result.episodes, result.series);
        toast(t('longform.applied', { count: result.changes.length }));
        onClose();
      }
    } catch (cause) {
      setError(cause as Error);
      if (step !== 'find') setPreview(null);
    } finally {
      setBusy(false);
    }
  };
  const location = (owner: string, path: string) => {
    const title =
      owner === seriesId
        ? t('longform.work')
        : (episodes.data?.find((ep) => ep.id === owner)?.title ?? t('longform.episode'));
    const field = path
      .slice(1)
      .split('/')
      .map((part) => {
        const decoded = part.replace(/~1/g, '/').replace(/~0/g, '~');
        return /^\d+$/.test(decoded)
          ? String(Number(decoded) + 1)
          : t(`longform.fields.${decoded}`, { defaultValue: decoded });
      })
      .join(' · ');
    return `${title} — ${field}`;
  };
  const canPreview =
    !!found?.occurrences.length && (action === 'replace' || (validKey(value) && value !== key));
  return (
    <Modal
      id={id}
      open
      onOpenChange={(open) => !open && !busy && onClose()}
      title={t('longform.variablesTitle')}
      description={t('longform.variablesHint')}
      footer={
        <>
          <button className="btn ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          {preview ? (
            <button
              className="btn primary"
              disabled={busy || !!preview.conflicts.length || !preview.changes.length}
              onClick={() => void run('apply')}
            >
              {t('longform.apply', { count: preview.changes.length })}
            </button>
          ) : (
            <button
              className="btn primary"
              disabled={busy || !canPreview}
              onClick={() => void run('preview')}
            >
              {t('longform.preview')}
            </button>
          )}
        </>
      }
    >
      <fieldset disabled={busy} className="longform-fields">
        <div>
          <div className="row longform-search">
            <div className="grow">
              <Field label={t('longform.key')}>
                <TextInput
                  autoFocus
                  value={key}
                  maxLength={64}
                  onChange={(next) => {
                    setKey(next);
                    setFound(null);
                    setPreview(null);
                    setError(null);
                  }}
                />
              </Field>
            </div>
            <button className="btn" disabled={!validKey(key)} onClick={() => void run('find')}>
              {t('longform.find')}
            </button>
          </div>
          <small className="muted">{t('longform.keyHint')}</small>
        </div>
        {found ? (
          <p className="small muted" role="status">
            {t(found.occurrences.length ? 'longform.found' : 'longform.notFound', {
              count: found.occurrences.length,
            })}
          </p>
        ) : null}
        {found?.occurrences.length ? (
          <>
            <Field label={t('longform.action')}>
              <Select
                value={action}
                onChange={(next) => {
                  setAction(next);
                  setPreview(null);
                }}
                options={[
                  { value: 'rename', label: t('longform.rename') },
                  { value: 'replace', label: t('longform.replace') },
                ]}
              />
            </Field>
            <Field
              label={t(action === 'rename' ? 'longform.newKey' : 'longform.replacement')}
              hint={action === 'replace' ? t('longform.replaceHint') : undefined}
            >
              {action === 'rename' ? (
                <TextInput
                  value={value}
                  maxLength={64}
                  onChange={(next) => {
                    setValue(next);
                    setPreview(null);
                  }}
                />
              ) : (
                <TextArea
                  aria-label={t('longform.replacement')}
                  rows={3}
                  value={value}
                  onChange={(next) => {
                    setValue(next);
                    setPreview(null);
                  }}
                />
              )}
            </Field>
            <details>
              <summary>{t('longform.options')}</summary>
              <label className="row">
                <input
                  type="checkbox"
                  checked={includeLocked}
                  onChange={(event) => {
                    setIncludeLocked(event.target.checked);
                    setPreview(null);
                  }}
                />
                {t('longform.includeLocked')}
              </label>
            </details>
          </>
        ) : null}
      </fieldset>
      {busy ? (
        <p role="status" className="small muted">
          {t('common.loading')}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="notice error longform-issue">
          {error.message}
        </p>
      ) : null}
      {preview?.conflicts.length ? (
        <div role="alert" className="notice warn longform-issue">
          <strong>{t('longform.blocked')}</strong>
          <ul>
            {preview.conflicts.map((message) => (
              <li key={message}>{message}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {preview ? (
        <section className="longform-results" aria-label={t('longform.preview')}>
          <p className="small muted">
            {t(preview.changes.length ? 'longform.changes' : 'longform.noChanges', {
              count: preview.changes.length,
            })}
          </p>
          {preview.changes.map((change, index) => (
            <article key={index}>
              <strong className="small">
                {location(change.owner_id, change.path)}
                {change.locked ? ` · ${t('longform.locked')}` : ''}
              </strong>
              <dl className="longform-diff">
                <dt>{t('longform.before')}</dt>
                <dd>{change.before || t('longform.empty')}</dd>
                <dt>{t('longform.after')}</dt>
                <dd>{change.after || t('longform.empty')}</dd>
              </dl>
            </article>
          ))}
        </section>
      ) : found?.occurrences.length ? (
        <ul className="longform-results">
          {found.occurrences.map((item, index) => (
            <li key={index}>
              <span className="small muted">
                {location(item.owner_id, item.path)}
                {item.locked ? ` · ${t('longform.locked')}` : ''}
              </span>
              <div>{item.value}</div>
            </li>
          ))}
        </ul>
      ) : null}
      <details style={{ marginTop: 20 }}>
        <summary>{t('longform.scope')}</summary>
        <p className="small muted">{t('longform.scopeText')}</p>
      </details>
    </Modal>
  );
}
