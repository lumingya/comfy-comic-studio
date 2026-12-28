import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCreationKits } from '../../api/creationKits';
import { useSeries } from '../../api/series';
import type { Series } from '../../api/types';
import { useWorkshop } from '../../api/workshop';
import { QueryError } from '../../app/errors';
import { flushEditors } from '../../app/useAutoDraft';
import { toastError } from '../../components/toast';

/** Source stays in the URL; selecting a library never copies its content into the default one. */
export function workshopHref(path: string, kitId?: string, query?: Record<string, string>) {
  const params = new URLSearchParams(query);
  if (kitId) params.set('kit', kitId);
  return `${path}${params.size ? `?${params}` : ''}`;
}

export function useWorkshopSource() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const kitId = params.get('kit') ?? '';
  const workshop = useWorkshop(!kitId);
  const kit = useSeries(kitId || undefined);
  const query = kitId ? kit : workshop;
  const invalid = !!kitId && !!kit.data && kit.data.kind !== 'kit';
  return {
    ...query,
    kitId,
    data: invalid ? undefined : query.data,
    error: invalid ? new Error(t('workshopSource.invalid')) : query.error,
  };
}

/** Keep the native menu and its full searchable labels. Only the closed view clips in the middle. */
export function KitSourceSelect({
  id,
  kits = [],
  value,
  loading,
  disabled,
  onChange,
}: {
  id?: string;
  kits?: Series[];
  value: string;
  loading: boolean;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const { t } = useTranslation();
  const selected = kits.find((kit) => kit.id === value)?.title;
  const letters =
    selected && typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter().segment(selected), (part) => part.segment)
      : Array.from(selected ?? '');
  const keepEnd = letters.length > 8;
  return (
    <span className="select-wrap kit-source-choice">
      <select
        id={id}
        className="select"
        title={selected}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{t('kits.workshop')}</option>
        {value && !selected ? (
          <option value={value}>{t(loading ? 'kits.loadingSource' : 'kits.missingSource')}</option>
        ) : null}
        {kits.map((item) => (
          <option key={item.id} value={item.id}>
            {item.title}
          </option>
        ))}
      </select>
      {keepEnd ? (
        <span className="kit-source-value" aria-hidden="true">
          <span>{letters.slice(0, -4).join('')}</span>
          <span>{letters.slice(-4).join('')}</span>
        </span>
      ) : null}
    </span>
  );
}

/** Quiet, shared library selector inside the existing workshop frame. */
export function WorkshopSourcePicker({ tab }: { tab: 'story' | 'presets' }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const kitId = params.get('kit') ?? '';
  const kits = useCreationKits();
  const [busy, setBusy] = useState(false);
  const change = async (next: string) => {
    if (busy || next === kitId) return;
    setBusy(true);
    try {
      await flushEditors();
      navigate(workshopHref(`/workshop/${tab}`, next));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };
  // Keep the default page as spare as before until a kit exists.
  if (!kitId && !kits.data?.length && !kits.error) return null;
  return (
    <div className="workshop-asset-head">
      <label>
        {t('workshopSource.label')}
        <KitSourceSelect
          kits={kits.data}
          loading={kits.isPending}
          value={kitId}
          disabled={busy}
          onChange={(next) => void change(next)}
        />
      </label>
      {kitId ? <span className="small muted">{t('workshopSource.hint')}</span> : null}
      {kits.error ? <QueryError error={kits.error} onRetry={kits.refetch} /> : null}
    </div>
  );
}
