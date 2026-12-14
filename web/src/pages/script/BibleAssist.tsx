import { useTranslation } from 'react-i18next';
import type { Episode, Panel, Series } from '../../api/types';
import { Field, Select } from '../../components/ui';
import { CastPicker } from './CastPicker';
import { ReferencePreview } from './ReferencePreview';
import './bible-assist.css';

/** Bible editing tools stay folded until the author wants to use structured scene context. */
export function BibleAssist({
  episode,
  series,
  panel,
  onChange,
  beforePreview,
}: {
  episode: Episode;
  series: Series;
  panel: Panel;
  onChange: (changes: Partial<Panel>) => void;
  beforePreview: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  return (
    <details className="quiet-advanced bible-assist">
      <summary>{t('bibleAssist.title')}</summary>
      <CastPicker
        value={panel.characters}
        series={series}
        onChange={(characters) => onChange({ characters })}
      />
      {series.bible.locations.length ? (
        <Field label={t('script.location')}>
          <Select
            value={panel.location_id ?? ''}
            onChange={(location_id) => onChange({ location_id: location_id || null })}
            options={[
              { value: '', label: t('common.none') },
              ...series.bible.locations.map((location) => ({
                value: location.id,
                label: location.name,
              })),
            ]}
          />
        </Field>
      ) : null}
      <ReferencePreview
        episode={episode}
        panelId={panel.id!}
        series={series}
        beforeOpen={beforePreview}
      />
    </details>
  );
}
