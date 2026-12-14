import {
  AlignHorizontalJustifyCenter,
  AlignHorizontalJustifyEnd,
  AlignHorizontalJustifyStart,
  AlignVerticalJustifyCenter,
  AlignVerticalJustifyEnd,
  AlignVerticalJustifyStart,
  Layers,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { Strip } from '../../api/types';
import { LETTER_ALIGNMENTS, type LetterAlignment } from './canvasTools';

const alignmentIcons = {
  left: AlignHorizontalJustifyStart,
  center: AlignHorizontalJustifyCenter,
  right: AlignHorizontalJustifyEnd,
  top: AlignVerticalJustifyStart,
  middle: AlignVerticalJustifyCenter,
  bottom: AlignVerticalJustifyEnd,
};

/** Batch actions stay next to an explicitly selected text layer, including on touch devices. */
export function LetterTools(props: {
  strip: Strip;
  selected: string[];
  onToggle: (id: string) => void;
  onAlign: (alignment: LetterAlignment) => void;
  onSync: () => void;
  onAvoid: () => void;
  avoiding: boolean;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const canAvoid = props.strip.lettering.some(
    (layer) =>
      props.selected.includes(layer.id) && (layer.kind === 'speech' || layer.kind === 'thought'),
  );
  return (
    <div className="col letter-tools">
      <details className="disclosure">
        <summary>
          <Layers size={15} />
          <span>{t('canvas.letterSelection')}</span>
          <span
            className="letter-count"
            aria-label={t('canvas.selectedLetters', { count: props.selected.length })}
          >
            {props.selected.length} / {props.strip.lettering.length}
          </span>
        </summary>
        <div className="letter-list">
          {props.strip.lettering.map((layer, index) => (
            <label key={layer.id} className="letter-choice small" title={layer.text}>
              <input
                type="checkbox"
                checked={props.selected.includes(layer.id)}
                aria-label={t('canvas.selectLetter', {
                  n: index + 1,
                  text: layer.text.slice(0, 40),
                })}
                onChange={() => props.onToggle(layer.id)}
              />
              <span className="muted">{index + 1}</span>
              <span className="letter-copy">{layer.text || t(`script.kinds.${layer.kind}`)}</span>
            </label>
          ))}
        </div>
      </details>
      {props.selected.length > 1 ? (
        <>
          <div className="letter-align" role="group" aria-label={t('canvas.align')}>
            {LETTER_ALIGNMENTS.map((alignment) => {
              const Icon = alignmentIcons[alignment];
              const label = t(`canvas.alignments.${alignment}`);
              return (
                <button
                  key={alignment}
                  type="button"
                  className="btn ghost"
                  aria-label={label}
                  title={label}
                  onClick={() => props.onAlign(alignment)}
                >
                  <Icon size={16} />
                </button>
              );
            })}
          </div>
          <button type="button" className="btn sm" onClick={props.onSync}>
            {t('canvas.syncLetterStyle')}
          </button>
        </>
      ) : null}
      {canAvoid ? (
        <button
          type="button"
          className="btn sm"
          disabled={props.disabled || props.avoiding}
          onClick={props.onAvoid}
        >
          {t('canvas.avoidBubbles')}
        </button>
      ) : null}
    </div>
  );
}
