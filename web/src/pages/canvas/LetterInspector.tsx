import { Lock, MessageSquareOff, MessageSquarePlus, Trash2, Unlock } from 'lucide-react';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSfxPresets } from '../../api/canvas';
import {
  DIALOGUE_KINDS,
  type LetteringLayer,
  type LetterStyle,
  type Series,
} from '../../api/types';
import { Field, Select, Switch, TextArea } from '../../components/ui';
import { CanvasNumberField } from './CanvasFields';
import { letterFit, MIN_FONT_SIZE, MAX_FONT_SIZE } from './letterFit';
import { DEFAULT_STYLE, EFFECTS } from './sfx';
import { supportsVertical } from './vertical';

function Color(props: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="color-field small soft">
      <input
        type="color"
        value={/^#[0-9a-f]{6}$/i.test(props.value) ? props.value : '#000000'}
        onChange={(e) => props.onChange(e.target.value)}
        aria-label={props.label}
      />
      {props.label}
    </label>
  );
}

export function SfxEditor(props: { style: LetterStyle; onChange: (s: LetterStyle) => void }) {
  const { t } = useTranslation();
  const presets = useSfxPresets();
  const { style } = props;
  const set = (patch: Partial<LetterStyle>) => props.onChange({ ...style, ...patch, preset: '' });
  return (
    <div className="col" style={{ gap: 10 }}>
      <div className="preset-row">
        {Object.entries(presets.data ?? {}).map(([name, p]) => (
          <button
            key={name}
            className={`preset-chip ${style.preset === name ? 'active' : ''}`}
            style={{ color: p.fill, textShadow: `0 0 2px ${p.stroke}, 0 0 2px ${p.stroke}` }}
            onClick={() => props.onChange({ ...p, preset: name })}
          >
            {t(`sfx.presets.${name}`, { defaultValue: name })}
          </button>
        ))}
      </div>
      <div className="row">
        <Color label={t('sfx.fill')} value={style.fill} onChange={(fill) => set({ fill })} />
        <Color
          label={t('sfx.stroke')}
          value={style.stroke}
          onChange={(stroke) => set({ stroke })}
        />
      </div>
      <CanvasNumberField
        label={t('sfx.strokeWidth')}
        value={style.stroke_width}
        min={0}
        max={40}
        onChange={(stroke_width) => set({ stroke_width })}
      />
      <Field label={`${t('sfx.rotation')} · ${Math.round(style.rotation)}°`}>
        <input
          type="range"
          min={-180}
          max={180}
          value={style.rotation}
          onChange={(e) => set({ rotation: Number(e.target.value) })}
          aria-label={t('sfx.rotation')}
        />
      </Field>
      <Field label={t('sfx.effect')}>
        <Select
          value={style.effect}
          options={EFFECTS.map((e) => ({ value: e, label: t(`sfx.effects.${e}`) }))}
          onChange={(effect) => set({ effect })}
        />
      </Field>
      <CanvasNumberField
        label={t('sfx.spacing')}
        value={style.letter_spacing}
        min={-40}
        max={200}
        onChange={(letter_spacing) => set({ letter_spacing })}
      />
    </div>
  );
}

export function LetterInspector(props: {
  letter: LetteringLayer;
  stripWidth: number;
  series: Series;
  onEdit: (patch: Partial<LetteringLayer>) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const { letter, stripWidth } = props;
  const advice = useMemo(() => letterFit(letter, stripWidth), [letter, stripWidth]);
  const edit = (patch: Partial<LetteringLayer>) => props.onEdit({ ...patch, locked: true });
  const speakers = [
    { value: '', label: t('script.narrator') },
    ...props.series.bible.characters.map((c) => ({ value: c.id!, label: c.name })),
  ];
  const bubble = letter.kind === 'speech' || letter.kind === 'thought';
  const [x0, , x1, y1] = letter.box;
  return (
    <div className="col letter-properties">
      <div className="row">
        <h2 className="grow" style={{ margin: 0 }}>
          {letter.kind === 'sfx' ? t('sfx.heading') : t('canvas.text')}
        </h2>
        <button
          className="btn ghost icon sm"
          title={t(letter.locked ? 'script.unlock' : 'script.lock')}
          aria-label={t(letter.locked ? 'script.unlock' : 'script.lock')}
          onClick={() => props.onEdit({ locked: !letter.locked })}
        >
          {letter.locked ? <Lock size={14} /> : <Unlock size={14} />}
        </button>
        <button
          className="btn ghost icon sm danger"
          aria-label={t('common.delete')}
          onClick={props.onDelete}
        >
          <Trash2 size={14} />
        </button>
      </div>
      {letter.bridge_to ? <span className="chip">{t('canvas.bridge')}</span> : null}
      <TextArea
        aria-label={t('canvas.text')}
        rows={3}
        value={letter.source_text ?? letter.text}
        onChange={(text) => edit({ text, source_text: null, source_location_id: null })}
      />
      {advice && (
        <div className="letter-fit small">
          <span role="status">
            {t(advice.size === null ? 'canvas.enlargeBox' : 'canvas.tightText')}
          </span>
          {advice.size !== null && (
            <button
              type="button"
              className="link-button"
              onClick={(event) => {
                if (!event.detail)
                  event.currentTarget
                    .closest<HTMLElement>('.canvas-inspector')
                    ?.focus({ preventScroll: true });
                edit({ font_size: advice.size });
              }}
            >
              {t('canvas.fitFont', { size: advice.size })}
            </button>
          )}
        </div>
      )}
      <div className="letter-fields">
        <Field label={t('script.kind')}>
          <Select
            value={letter.kind}
            options={DIALOGUE_KINDS.map((k) => ({ value: k, label: t(`script.kinds.${k}`) }))}
            onChange={(kind) =>
              edit({ kind, style: kind === 'sfx' ? (letter.style ?? DEFAULT_STYLE) : letter.style })
            }
          />
        </Field>
        {letter.kind !== 'sfx' ? (
          <Field label={t('script.speaker')}>
            <Select
              value={letter.speaker_id ?? ''}
              options={speakers}
              onChange={(s) => props.onEdit({ speaker_id: s || null })}
            />
          </Field>
        ) : null}
        <CanvasNumberField
          label={t('canvas.fontSize')}
          value={letter.font_size}
          min={MIN_FONT_SIZE}
          max={MAX_FONT_SIZE}
          automatic
          onChange={(font_size) => edit({ font_size })}
        />
        {supportsVertical(letter.kind) ? (
          <Switch
            checked={letter.vertical}
            onChange={(vertical) => edit({ vertical })}
            label={t('canvas.vertical')}
          />
        ) : null}
      </div>
      {bubble ? (
        <button
          className="btn sm"
          onClick={() =>
            edit({
              tail_to: letter.tail_to
                ? null
                : [Math.round((x0 + x1) / 2 + 30), Math.round(y1 + 60)],
            })
          }
        >
          {letter.tail_to ? <MessageSquareOff size={14} /> : <MessageSquarePlus size={14} />}
          {letter.tail_to ? t('canvas.removeTail') : t('canvas.addTail')}
        </button>
      ) : null}
      {letter.kind === 'sfx' ? (
        <SfxEditor style={letter.style ?? DEFAULT_STYLE} onChange={(style) => edit({ style })} />
      ) : null}
    </div>
  );
}
