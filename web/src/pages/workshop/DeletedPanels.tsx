import { useQueryClient } from '@tanstack/react-query';
import { Copy, RotateCcw, RotateCw } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, assetUrl } from '../../api/client';
import type { components } from '../../api/schema';
import { undoPanelDeletion, useDeletionPreview, usePanelDeletions } from '../../api/series';
import { copyText } from '../../app/clipboard';
import { QueryError } from '../../app/errors';
import { flushEditors } from '../../app/useAutoDraft';
import { Field, Loading, Select } from '../../components/ui';

type Draft = components['schemas']['DeletedPanel'];

function DeletedDraft({ panel }: { panel: Draft }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const fields = [
    [t('common.description'), panel.description],
    [t('ws.story.prompt'), panel.prompt],
    [t('ws.story.negative'), panel.negative],
    [t('ws.story.caption'), panel.dialogues.join('\n')],
  ].filter(([, value]) => value.trim());
  const copy = async () => {
    setError(null);
    try {
      await copyText(fields.map(([, value]) => value).join('\n'));
      setCopied(true);
    } catch (failure) {
      setError(failure);
    }
  };
  const position = t('recovery.originalPosition', { n: panel.position });
  return (
    <li className="deleted-draft">
      <div className="deleted-draft-heading">
        <strong>{position}</strong>
        {panel.lettering_count ? (
          <span className="small muted">
            {t('recovery.panelLetters', { count: panel.lettering_count })}
          </span>
        ) : null}
        {fields.length ? (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => void copy()}
            aria-label={t('recovery.copyDraft', { n: panel.position })}
          >
            <Copy size={13} />{' '}
            <span aria-live="polite">{t(copied ? 'common.copied' : 'recovery.copyText')}</span>
          </button>
        ) : null}
      </div>
      <div className="deleted-draft-content">
        {panel.asset_id ? (
          <img
            loading="lazy"
            src={assetUrl(panel.asset_id, 256)}
            alt={t('recovery.panelPreview')}
          />
        ) : null}
        {fields.length ? (
          <dl>
            {fields.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd dir="auto">{value}</dd>
              </div>
            ))}
          </dl>
        ) : !panel.asset_id ? (
          <span className="small muted">{t('recovery.emptyDraft')}</span>
        ) : null}
      </div>
      {error ? <QueryError error={error} /> : null}
    </li>
  );
}

export function DeletedPanels({
  episodeId,
  title,
  onBusy,
}: {
  episodeId: string;
  title?: string;
  onBusy: (value: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const list = usePanelDeletions(episodeId);
  const [selected, setSelected] = useState<number>();
  const [restored, setRestored] = useState(0);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const lock = useRef(false);
  const revision = restored
    ? undefined
    : (list.data?.find((item) => item.deletion_revision === selected)?.deletion_revision ??
      list.data?.[0]?.deletion_revision);
  const query = useDeletionPreview(episodeId, revision);
  const preview = revision === query.data?.deletion_revision ? query.data : undefined;
  const refresh = async () => {
    setError(null);
    setRestored(0);
    const updated = await list.refetch();
    if (updated.data?.some((item) => item.deletion_revision === revision)) await query.refetch();
  };
  const restore = async () => {
    if (!preview || preview.conflict || lock.current || error) return;
    lock.current = true;
    setSaving(true);
    onBusy(true);
    setRestored(0);
    try {
      await flushEditors();
      await undoPanelDeletion(
        qc,
        episodeId,
        preview.panels.map((p) => p.id),
        preview.deletion_revision,
        preview.current_revision,
      );
      setRestored(preview.panels.length);
      setSelected(undefined);
    } catch (failure) {
      setError(failure);
    } finally {
      onBusy(false);
      lock.current = false;
      setSaving(false);
    }
  };
  const loading = list.isFetching || query.isFetching;
  return (
    <section className="deleted-panels" aria-label={t('recovery.recent')}>
      {title && <h3>{title}</h3>}
      <p className="small muted">{t('recovery.retention')}</p>
      {restored ? (
        <>
          <p role="status" className="notice ok">
            {t('recovery.panelsRestored', { count: restored })}
          </p>
          {list.data?.length && !list.isFetching && !list.isError ? (
            <div>
              <button type="button" className="btn" onClick={() => setRestored(0)}>
                {t('recovery.seeOthers')}
              </button>
            </div>
          ) : null}
        </>
      ) : null}
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <QueryError error={list.error} onRetry={list.refetch} />
      ) : !revision ? (
        !restored ? (
          <p>{t('recovery.noneDeleted')}</p>
        ) : null
      ) : (
        <>
          <div className="deleted-panel-tools">
            <Field label={t('recovery.deletion')}>
              <Select
                value={String(revision)}
                disabled={saving}
                onChange={(value) => {
                  setError(null);
                  setRestored(0);
                  setSelected(Number(value));
                }}
                options={list.data.map((item) => ({
                  value: String(item.deletion_revision),
                  label: t('recovery.deletionLabel', {
                    when: new Date(item.deleted_at).toLocaleString(i18n.language),
                    count: item.count,
                    revision: item.deletion_revision,
                  }),
                }))}
              />
            </Field>
            <button
              className="btn"
              type="button"
              disabled={saving || loading}
              onClick={() => void refresh()}
            >
              <RotateCw size={14} />
              {t('recovery.refresh')}
            </button>
            <button
              type="button"
              className="btn primary"
              onClick={() => void restore()}
              disabled={
                loading || saving || !!error || !preview || !!preview.conflict || query.isError
              }
            >
              <RotateCcw size={14} />
              {t(saving ? 'recovery.restoring' : 'recovery.restorePanels')}
            </button>
          </div>
          {error ? (
            <QueryError
              error={
                error instanceof ApiError && error.status === 409
                  ? t('recovery.deletionChanged')
                  : error
              }
            />
          ) : null}
          {query.isPending ? (
            <Loading />
          ) : query.isError ? (
            <QueryError error={query.error} />
          ) : preview ? (
            <>
              {preview.conflict && (
                <p className="notice warn" role="alert">
                  {preview.conflict}
                </p>
              )}
              <ol className="deleted-drafts" key={revision}>
                {preview.panels.map((panel) => (
                  <DeletedDraft panel={panel} key={panel.id} />
                ))}
              </ol>
            </>
          ) : null}
        </>
      )}
    </section>
  );
}
