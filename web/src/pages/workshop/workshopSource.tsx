import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useCreationKits } from '../../api/creationKits';
import { useSeries } from '../../api/series';
import type { Series } from '../../api/types';
import { useWorkshop } from '../../api/workshop';
import { QueryError } from '../../app/errors';
import { shortDateTime } from '../../app/format';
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

// Editing a kit moves it up the list. Disambiguate copies by import time, never list position.
function kitLabels(kits: Series[], workshop: string, locale: string) {
  const counts = new Map([[workshop, 1]]);
  const key = (kit: Series) => kit.title.trim().normalize();
  for (const kit of kits) counts.set(key(kit), (counts.get(key(kit)) ?? 0) + 1);
  const labels = new Map<string, string>();
  const copies = new Map<string, Series[]>();
  for (const kit of kits) {
    if (counts.get(key(kit)) === 1) {
      labels.set(kit.id, kit.title);
      continue;
    }
    const time = Date.parse(kit.created_at);
    const stamp = Number.isFinite(time) ? shortDateTime(time / 1000, locale) : '';
    const label = stamp ? `${stamp} · ${kit.title}` : kit.title;
    labels.set(kit.id, label);
    const group = `${stamp} · ${key(kit)}`;
    const sameMinute = copies.get(group) ?? [];
    sameMinute.push(kit);
    copies.set(group, sameMinute);
  }
  for (const group of copies.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    group.forEach((kit, i) => labels.set(kit.id, `#${i + 1} · ${labels.get(kit.id)}`));
  }
  return labels;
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
  const { t, i18n } = useTranslation();
  const workshop = t('kits.workshop');
  const labels = useMemo(
    () => kitLabels(kits, workshop, i18n.language),
    [kits, workshop, i18n.language],
  );
  const selected = labels.get(value);
  const letters = useMemo(
    () =>
      selected && typeof Intl.Segmenter === 'function'
        ? Array.from(new Intl.Segmenter().segment(selected), (part) => part.segment)
        : Array.from(selected ?? ''),
    [selected],
  );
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
        <option value="">{workshop}</option>
        {value && !selected ? (
          <option value={value}>{t(loading ? 'kits.loadingSource' : 'kits.missingSource')}</option>
        ) : null}
        {kits.map((item) => (
          <option key={item.id} value={item.id}>
            {labels.get(item.id)}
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
