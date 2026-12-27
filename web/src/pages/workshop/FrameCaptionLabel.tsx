import { useTranslation } from 'react-i18next';
import type { Panel, Series } from '../../api/types';
import { Select } from '../../components/ui';

export function FrameCaptionLabel({
  lines,
  at,
  characters,
  onSelect,
}: {
  lines: Panel['dialogues'];
  at: number;
  characters: Series['bible']['characters'];
  onSelect: (index: number) => void;
}) {
  const { t } = useTranslation();
  const label = (
    <label className="label" htmlFor="workshop-frame-caption">
      {t('ws.story.caption')}
    </label>
  );
  if (lines.length < 2) return label;
  const options = lines.map((line, i) => {
    const speaker = line.speaker_id && characters.find((c) => c.id === line.speaker_id)?.name;
    const text = Array.from(line.text.trim().replace(/\s+/g, ' '));
    const preview = text.length > 24 ? text.slice(0, 23).join('') + '…' : text.join('');
    const parts = [
      `${i + 1} / ${lines.length}`,
      t(`script.kinds.${line.kind}`),
      speaker,
      line.bridge && t('script.bridge'),
      i !== at && preview,
    ];
    return { value: String(i), label: parts.filter(Boolean).join(' · ') };
  });
  return (
    <div className="lettering-controls workshop-caption-choice">
      {label}
      <Select
        aria-label={t('ws.story.chooseLine')}
        value={String(at)}
        options={options}
        onChange={(value) => onSelect(Number(value))}
      />
    </div>
  );
}
