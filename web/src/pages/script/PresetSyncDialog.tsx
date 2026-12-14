import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useApplyPreset, usePresetDiff, type PresetSyncPreview } from '../../api/presetSync';
import type { Episode, Series } from '../../api/types';
import { QueryError } from '../../app/errors';
import { toast } from '../../components/toast';
import { Field, Loading, Modal, Select } from '../../components/ui';
import './preset-sync.css';

type PanelDiff = NonNullable<PresetSyncPreview['variables'][number]['panels']>[number];

function toggle(selection: Set<string>, id: string) {
  const next = new Set(selection);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

/** Group equal values, but keep the exact panel numbers and each reason for skipping a value. */
function groupChanges(panels: PanelDiff[], numbers: Map<string, number>) {
  const groups = new Map<string, { diff: PanelDiff; numbers: number[] }>();
  for (const diff of panels) {
    const id = JSON.stringify([
      diff.before,
      diff.after,
      diff.applicable,
      diff.changed,
      diff.reason_code,
      diff.reason,
    ]);
    if (!groups.has(id)) groups.set(id, { diff, numbers: [] });
    groups.get(id)!.numbers.push(numbers.get(diff.panel_id)!);
  }
  return [...groups.values()];
}

function ChangeList({ panels, numbers }: { panels: PanelDiff[]; numbers: Map<string, number> }) {
  const { t } = useTranslation();
  const value = (text: string | null) =>
    text === null ? t('presetSync.missing') : text || t('presetSync.empty');
  return (
    <ul className="preset-sync-changes small">
      {groupChanges(panels, numbers).map(({ diff, numbers }) => (
        <li key={diff.panel_id}>
          <span className="muted">{t('presetSync.panel', { n: numbers.join(', ') })}</span>
          <span className="preset-sync-value">{value(diff.before)}</span>
          {diff.changed && diff.reason_code !== 'removed' ? (
            <span
              className={
                diff.applicable ? 'preset-sync-value preset-sync-next' : 'preset-sync-value muted'
              }
            >
              → {value(diff.after)}
            </span>
          ) : null}
          {!diff.applicable || !diff.changed ? (
            <span className="muted">
              {diff.applicable
                ? t('presetSync.unchanged')
                : diff.reason_code
                  ? t(`presetSync.reason.${diff.reason_code}`)
                  : diff.reason || t('presetSync.protected')}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

export function PresetSyncDialog(props: {
  series: Series;
  episode: Episode;
  initialPanelIds: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const { series, episode, onClose } = props;
  const sources = series.preset_sources;
  const [sourceId, setSourceId] = useState(sources[0].id);
  const source = sources.find((s) => s.id === sourceId) ?? sources[0];
  const [panels, setPanels] = useState(() => new Set(props.initialPanelIds));
  const [variables, setVariables] = useState(() => new Set<string>());
  const target = {
    source_series_id: source.source_series_id,
    preset_id: source.preset_id,
    album_id: series.id,
    episode_id: episode.id,
  };
  const query = usePresetDiff(target);
  const apply = useApplyPreset();
  const preview = query.data;
  const busy = apply.isPending || query.isFetching;
  const stale =
    preview &&
    !apply.isPending &&
    (episode.revision > preview.episode_revision || series.revision > preview.album_revision);
  const numbers = new Map(preview?.panel_ids.map((id, index) => [id, index + 1]));
  const selectedPanels = preview?.panel_ids.filter((id) => panels.has(id)) ?? [];
  const rows = (preview?.variables ?? []).map((variable) => {
    const visible = (variable.panels ?? []).filter((panel) => panels.has(panel.panel_id));
    const eligible = visible.filter((panel) => panel.applicable && panel.changed);
    return { key: variable.key, label: variable.label, visible, eligible };
  });
  const available = rows.filter((row) => row.eligible.length);
  const selectedRows = available.filter((row) => variables.has(row.key));
  const changes = selectedRows.flatMap((row) => row.eligible);
  const affected = new Set(changes.map((change) => change.panel_id));
  const allPanels = selectedPanels.length === numbers.size;
  const allVariables = selectedRows.length === available.length;
  const changePanels = (next: Set<string>) => {
    setPanels(next);
    setVariables(
      new Set(
        selectedRows
          .filter((row) => row.eligible.some((p) => next.has(p.panel_id)))
          .map((row) => row.key),
      ),
    );
  };
  const refresh = () => {
    setVariables(new Set());
    apply.reset();
    void query.refetch();
  };
  const submit = () => {
    if (!preview || !changes.length || busy || stale || apply.error || query.error) return;
    apply.mutate(
      {
        ...target,
        expected_album_revision: preview.album_revision,
        expected_episode_revision: preview.episode_revision,
        expected_source_revision: preview.source_revision,
        panel_ids: selectedPanels.filter((id) => affected.has(id)),
        variable_keys: selectedRows.map((row) => row.key),
        skip_protected: true,
      },
      {
        onSuccess: (result) => {
          toast(
            t('presetSync.applied', {
              panels: result.applied_panel_ids.length,
              variables: result.applied_variable_keys.length,
            }),
          );
          onClose();
        },
      },
    );
  };
  return (
    <Modal
      open
      size="lg"
      title={t('presetSync.title')}
      description={t('presetSync.hint')}
      onOpenChange={(open) => !open && onClose()}
      closeDisabled={apply.isPending}
      footer={
        <>
          <span className="small grow preset-sync-summary" role="status">
            {t('presetSync.summary', { panels: affected.size, values: changes.length })}
          </span>
          <button className="btn ghost" disabled={apply.isPending} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={!changes.length || busy || stale || !!apply.error || !!query.error}
            onClick={submit}
          >
            {t('presetSync.apply')}
          </button>
        </>
      }
    >
      <div className="preset-sync">
        <div className="row">
          <Field label={t('presetSync.source')}>
            <Select
              value={source.id}
              disabled={apply.isPending}
              options={sources.map((s) => ({ value: s.id, label: s.title || s.preset_id }))}
              onChange={(id) => {
                setSourceId(id);
                setVariables(new Set());
                apply.reset();
              }}
            />
          </Field>
          <button className="btn sm" disabled={busy} onClick={refresh}>
            {t('presetSync.refresh')}
          </button>
        </div>
        {busy && !apply.isPending ? <Loading /> : null}
        {query.error || apply.error ? <QueryError error={query.error ?? apply.error} /> : null}
        {stale ? (
          <p className="notice warn" role="alert">
            {t('presetSync.stale')}
          </p>
        ) : null}
        {preview && !query.isFetching && !query.error ? (
          <>
            <p className="small muted">
              {t('presetSync.destination', {
                source: preview.source_title,
                preset: preview.preset_title,
                album: preview.album_title,
                episode: preview.episode_title,
              })}
            </p>
            {!rows.length ? (
              <p>{t('presetSync.noChanges')}</p>
            ) : (
              <fieldset disabled={apply.isPending || stale} className="preset-sync-scope">
                <section aria-label={t('presetSync.panels')}>
                  <div className="row">
                    <strong className="grow">{t('presetSync.panels')}</strong>
                    <button
                      className="btn sm ghost"
                      onClick={() => changePanels(new Set(allPanels ? [] : preview.panel_ids))}
                    >
                      {t(allPanels ? 'presetSync.clear' : 'presetSync.all')}
                    </button>
                  </div>
                  <div className="preset-sync-panels">
                    {preview.variables[0].panels?.map((panel) => (
                      <label className="row small" key={panel.panel_id}>
                        <input
                          type="checkbox"
                          checked={panels.has(panel.panel_id)}
                          onChange={() => changePanels(toggle(panels, panel.panel_id))}
                          aria-label={t('presetSync.panel', { n: numbers.get(panel.panel_id) })}
                        />
                        <span>
                          {numbers.get(panel.panel_id)} · {panel.title}
                        </span>
                      </label>
                    ))}
                  </div>
                </section>
                <section aria-label={t('presetSync.variables')}>
                  <div className="row">
                    <strong className="grow">{t('presetSync.variables')}</strong>
                    <button
                      className="btn sm ghost"
                      disabled={!available.length}
                      onClick={() =>
                        setVariables(new Set(allVariables ? [] : available.map((row) => row.key)))
                      }
                    >
                      {t(allVariables && available.length ? 'presetSync.clear' : 'presetSync.all')}
                    </button>
                  </div>
                  {!selectedPanels.length ? (
                    <p className="muted small">{t('presetSync.noPanels')}</p>
                  ) : (
                    <>
                      {!available.length ? (
                        <p className="muted small">{t('presetSync.unavailable')}</p>
                      ) : null}
                      {rows.map((row) => (
                        <div className="preset-sync-variable" key={row.key}>
                          <label className="row">
                            <input
                              type="checkbox"
                              disabled={!row.eligible.length}
                              checked={!!row.eligible.length && variables.has(row.key)}
                              aria-label={row.key}
                              onChange={() => setVariables(toggle(variables, row.key))}
                            />
                            <strong className="grow">
                              {row.label !== row.key ? row.label + ' ' : ''}
                              {`{${row.key}}`}
                            </strong>
                            <span className="muted small">
                              {t('presetSync.count', { count: row.eligible.length })}
                            </span>
                          </label>
                          <ChangeList panels={row.visible} numbers={numbers} />
                        </div>
                      ))}
                    </>
                  )}
                </section>
              </fieldset>
            )}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
