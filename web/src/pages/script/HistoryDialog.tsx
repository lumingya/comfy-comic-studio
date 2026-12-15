import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Copy, RotateCcw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, assetUrl } from '../../api/client';
import { keys } from '../../api/keys';
import { episodeQuery, usePanelHistory, useRestorePanel } from '../../api/series';
import type { Episode, Panel, PanelVersion, Series } from '../../api/types';
import { copyText } from '../../app/clipboard';
import { QueryError } from '../../app/errors';
import { relativeTime } from '../../app/format';
import { toast } from '../../components/toast';
import { Loading, Modal } from '../../components/ui';
import { authoredPrompt } from './authoredPrompt';
import { panelChanges, type ChangeValue, type PanelChange } from './panelHistory';
import './history.css';

interface HistoryProps {
  episodeId: string;
  expectedRevision: number;
  panel: Panel;
  series?: Series;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function ComparedValue({
  value,
  title,
  copyLabel,
}: {
  value: ChangeValue;
  title: string;
  copyLabel?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const copy = async () => {
    setError(null);
    try {
      await copyText(value.text);
      setCopied(true);
    } catch (failure) {
      setCopied(false);
      setError(failure);
    }
  };
  return (
    <div className="history-value">
      <div className="history-value-title">
        <strong>{title}</strong>
        {copyLabel && value.text ? (
          <button
            type="button"
            className="btn ghost sm"
            onClick={() => void copy()}
            aria-label={t('history.copy', { field: copyLabel })}
          >
            <Copy size={13} />
            <span aria-live="polite">{t(copied ? 'common.copied' : 'common.copy')}</span>
          </button>
        ) : null}
      </div>
      {value.image ? (
        <img src={assetUrl(value.image, 384)} loading="lazy" alt={value.text} />
      ) : (
        <div dir="auto" className="history-text">
          {value.text || t('common.none')}
        </div>
      )}
      {value.note ? <div className="small muted">{value.note}</div> : null}
      {error ? <QueryError error={error} /> : null}
    </div>
  );
}

function Changes({ changes, revision }: { changes: PanelChange[]; revision: number }) {
  const { t } = useTranslation();
  return changes.length ? (
    <>
      {changes.map((change) => (
        <section key={change.label} className="history-field" aria-label={change.label}>
          <h4>{change.label}</h4>
          <div className="history-pair">
            <ComparedValue title={t('history.current')} value={change.current} />
            <ComparedValue
              title={t('history.saved', { n: revision })}
              value={change.saved}
              copyLabel={change.copy ? change.label : undefined}
            />
          </div>
        </section>
      ))}
    </>
  ) : (
    <p className="small muted">{t('history.same')}</p>
  );
}

export function HistoryDialog(props: HistoryProps) {
  return props.open ? (
    <HistoryContents key={JSON.stringify([props.episodeId, props.panel.id])} {...props} />
  ) : null;
}

function HistoryContents(props: HistoryProps) {
  const { t, i18n } = useTranslation();
  const qc = useQueryClient();
  const [expectedRevision, setExpectedRevision] = useState(
    () =>
      qc.getQueryData<Episode>(keys.episode(props.episodeId))?.revision ?? props.expectedRevision,
  );
  const [expanded, setExpanded] = useState<number | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const q = usePanelHistory(props.episodeId, props.panel.id, expectedRevision);
  const restore = useRestorePanel(props.episodeId);
  const entries = useMemo(() => {
    const [current, ...versions] = q.data ?? [];
    if (!current) return [];
    return versions.map((v) => ({ v, changes: panelChanges(v, current, t, props.series) }));
  }, [q.data, t, props.series]);
  const busy = restore.isPending || refreshing;
  const conflict = restore.error instanceof ApiError && restore.error.status === 409;
  const stale =
    expectedRevision !== props.expectedRevision ||
    (q.data?.[0] && q.data[0].episode_revision !== expectedRevision);
  const refresh = async () => {
    if (busy) return;
    setRefreshing(true);
    setError(null);
    try {
      const latest = await qc.fetchQuery({ ...episodeQuery(props.episodeId), staleTime: 0 });
      if (!latest.panels.some((p) => p.id === props.panel.id)) {
        props.onOpenChange(false);
        return;
      }
      if (latest.revision === expectedRevision) await q.refetch({ throwOnError: true });
      setExpectedRevision(latest.revision);
      setExpanded(null);
      restore.reset();
    } catch (failure) {
      setError(failure);
    } finally {
      setRefreshing(false);
    }
  };
  const recover = (v: PanelVersion) => {
    if (busy || stale || conflict || q.isError || q.isFetching) return;
    restore.mutate(
      { panelId: props.panel.id, revision: v.revision, expectedRevision },
      {
        onSuccess: () => {
          for (const key of ['checkpoints', 'series', 'strip-report', 'reading-preview']) {
            void qc.invalidateQueries({ queryKey: [key] });
          }
          toast(t('history.restored', { n: v.revision }));
          props.onOpenChange(false);
        },
      },
    );
  };
  return (
    <Modal
      open
      closeDisabled={busy}
      onOpenChange={props.onOpenChange}
      title={t('history.title')}
      description={t('recovery.panelProtection')}
      size="lg"
    >
      {q.isLoading ? <Loading /> : null}
      {q.error ? <QueryError error={q.error} onRetry={q.refetch} /> : null}
      {restore.error ? <QueryError error={restore.error} /> : null}
      {error ? <QueryError error={error} /> : null}
      {stale || conflict ? (
        <div className="notice warn history-stale">
          {stale ? <span role="alert">{t('recovery.changedSincePreview')}</span> : null}
          <button className="btn sm" disabled={busy} onClick={() => void refresh()}>
            {t('recovery.refresh')}
          </button>
        </div>
      ) : null}
      {q.data && !entries.length ? <p className="muted small">{t('history.none')}</p> : null}
      {entries.length ? (
        <ol className="version-list">
          {entries.map(({ v, changes }) => {
            const open = expanded === v.revision;
            const id = `panel-diff-${v.revision}`;
            const summary =
              changes.find((change) => change.copy && change.saved.text)?.saved.text ||
              authoredPrompt(v.panel.overrides).positive ||
              v.dialogue ||
              v.description ||
              t('recovery.emptyDraft');
            const title = changes
              .slice(0, 3)
              .map((change) => change.label)
              .join(' · ');
            return (
              <li key={v.revision}>
                <div className="history-row">
                  <button
                    type="button"
                    className="history-summary"
                    aria-controls={open ? id : undefined}
                    aria-expanded={open}
                    aria-label={t('history.compare', { n: v.revision })}
                    onClick={() => setExpanded(open ? null : v.revision)}
                  >
                    <span className="history-revision">
                      {v.asset_id ? (
                        <img
                          className="panel-thumb"
                          src={assetUrl(v.asset_id, 96)}
                          alt={t('recovery.panelPreview')}
                          loading="lazy"
                        />
                      ) : null}
                      <span>#{v.revision}</span>
                    </span>
                    <span className="history-overview">
                      <strong className="ellipsis">
                        {title || t('history.same')}
                        {changes.length > 3 ? ` +${changes.length - 3}` : ''}
                      </strong>
                      <span className="ellipsis" title={summary}>
                        {summary}
                      </span>
                      <span className="small muted">
                        <time
                          dateTime={v.created_at}
                          title={new Date(v.created_at).toLocaleString(i18n.language)}
                        >
                          {relativeTime(v.created_at, i18n.language)}
                        </time>
                        {v.lettering_count
                          ? ` · ${t('recovery.panelLetters', { count: v.lettering_count })}`
                          : null}
                      </span>
                    </span>
                    <ChevronDown size={16} aria-hidden />
                  </button>
                  <button
                    type="button"
                    className="btn ghost sm history-restore"
                    disabled={busy || !!stale || conflict || q.isError || q.isFetching}
                    onClick={() => recover(v)}
                  >
                    <RotateCcw size={13} /> {t('history.restore')}
                  </button>
                </div>
                {open && (
                  <div className="history-comparison" id={id}>
                    <Changes changes={changes} revision={v.revision} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      ) : null}
    </Modal>
  );
}
