import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCreationKits } from '../../api/creationKits';
import { useSeries } from '../../api/series';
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
        <select
          className="input"
          value={kitId}
          disabled={busy}
          onChange={(event) => void change(event.target.value)}
        >
          <option value="">{t('kits.workshop')}</option>
          {kitId && !kits.data?.some((item) => item.id === kitId) ? (
            <option value={kitId}>
              {t(kits.isPending ? 'kits.loadingSource' : 'kits.missingSource')}
            </option>
          ) : null}
          {(kits.data ?? []).map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
      </label>
      {kitId ? <span className="small muted">{t('workshopSource.hint')}</span> : null}
      {kits.error ? <QueryError error={kits.error} onRetry={kits.refetch} /> : null}
    </div>
  );
}
