import type { TFunction } from 'i18next';
import type { Dialogue, LetteringLayer, Panel, PanelVersion, Series } from '../../api/types';
import { authoredPrompt } from './authoredPrompt';

export interface ChangeValue {
  text: string;
  note?: string;
  image?: string | null;
}

export interface PanelChange {
  label: string;
  saved: ChangeValue;
  current: ChangeValue;
  copy?: boolean;
}

const join = (parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(' · ');
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A saved bubble follows the current panel when a version is restored. */
function aligned(layer: LetteringLayer, source: PanelVersion, current: PanelVersion) {
  if (!source.panel_box || !current.panel_box) return layer;
  const dx = current.panel_box[0] - source.panel_box[0];
  const dy = current.panel_box[1] - source.panel_box[1];
  if (!dx && !dy) return layer;
  const [x0, y0, x1, y1] = layer.box;
  return {
    ...layer,
    box: [x0 + dx, y0 + dy, x1 + dx, y1 + dy],
    tail_to: layer.tail_to ? [layer.tail_to[0] + dx, layer.tail_to[1] + dy] : null,
  } as LetteringLayer;
}

/** Compare the effects of restoring this panel, independently of its former sequence number. */
export function panelChanges(
  saved: PanelVersion,
  current: PanelVersion,
  t: TFunction,
  series?: Series,
) {
  const changes: PanelChange[] = [];
  const old = saved.panel;
  const live = current.panel;
  const add = (label: string, before: string, now: string, copy = false) => {
    if (before !== now)
      changes.push({ label, saved: { text: before }, current: { text: now }, copy });
  };
  const name = (id?: string | null) =>
    series?.bible.characters.find((c) => c.id === id)?.name ?? id;
  const line = (d: Dialogue | LetteringLayer | undefined): ChangeValue => {
    if (!d) return { text: '' };
    const bridge = 'bridge' in d ? d.bridge : !!d.bridge_to;
    return {
      text: d.text,
      note: join([name(d.speaker_id), t(`script.kinds.${d.kind}`), bridge && t('script.bridge')]),
    };
  };
  const bubble = (d: LetteringLayer | undefined): ChangeValue => {
    if (!d) return { text: '' };
    const [x, y, x2, y2] = d.box;
    const round = (v: number) => Number(v.toFixed(2));
    return {
      text: d.text,
      note: join([
        line(d).note,
        `(${round(x)}, ${round(y)})`,
        `${round(x2 - x)} × ${round(y2 - y)}`,
        d.font_size ? `${d.font_size} px` : '',
        d.vertical && t('canvas.vertical'),
        d.locked && t('script.lock'),
        d.style?.preset,
      ]),
    };
  };
  const selected = (v: PanelVersion) => ({
    text: v.asset_id ? t('history.adopted') : t('common.none'),
    image: v.asset_id,
  });
  if (saved.take_id !== current.take_id || saved.asset_id !== current.asset_id) {
    changes.push({
      label: t('history.selection'),
      saved: selected(saved),
      current: selected(current),
    });
  }
  const a = authoredPrompt(old.overrides);
  const b = authoredPrompt(live.overrides);
  const mode = (raw: boolean) => t(raw ? 'classic.editor.modeRaw' : 'classic.editor.modeAppend');
  add(t('common.description'), old.description, live.description, true);
  add(t('classic.editor.promptMode'), mode(a.raw), mode(b.raw));
  add(t('script.appendPrompt'), a.positive, b.positive, true);
  add(t('script.negativePrompt'), a.negative, b.negative, true);
  for (let i = 0; i < Math.max(old.dialogues.length, live.dialogues.length); i++) {
    const x = old.dialogues[i],
      y = live.dialogues[i];
    if (!equal(x, y))
      changes.push({
        label: t('history.line', { n: i + 1 }),
        saved: line(x),
        current: line(y),
        copy: true,
      });
  }
  for (let i = 0; i < Math.max(saved.lettering.length, current.lettering.length); i++) {
    const x = saved.lettering[i] && aligned(saved.lettering[i], saved, current);
    const y = current.lettering[i];
    if (equal(x, y)) continue;
    const prev = bubble(x),
      next = bubble(y);
    changes.push({
      label: t(equal(prev, next) ? 'history.layerStyle' : 'history.layer', { n: i + 1 }),
      saved: prev,
      current: next,
      copy: true,
    });
  }
  const camera = (p: Panel) =>
    join([
      p.shot && t(`script.shots.${p.shot}`),
      p.angle && t(`script.angles.${p.angle}`),
      series?.bible.locations.find((loc) => loc.id === p.location_id)?.name ?? p.location_id,
      p.time && t(`script.times.${p.time}`),
      p.lighting,
    ]);
  const layout = (p: Panel) =>
    join([
      p.aspect_ratio,
      t(`script.widths.${p.width_mode}`),
      p.width_mode === 'inset' && t(`script.align.${p.inset_align}`),
      p.width_mode === 'inset' && `${Math.round(p.inset_scale * 100)}%`,
      `${t('script.gapAfter')} ${p.gap_after} px`,
      p.transition_background === 'transparent' ? '' : p.transition_background,
    ]);
  const cast = (p: Panel) =>
    p.characters
      .map((c) =>
        join([
          name(c.character_id),
          c.outfit,
          c.expression,
          c.action,
          c.tags.join(', '),
          c.position,
        ]),
      )
      .join('\n');
  const overrides = (p: Panel) =>
    Object.entries(p.overrides.values)
      .filter(([key]) => key.startsWith('$'))
      .map(([key, v]) => `{${key.slice(1)}} ${String(v ?? '')}`)
      .join('\n');
  const params = (p: Panel) =>
    join([
      p.overrides.width || p.overrides.height
        ? `${p.overrides.width ?? t('common.auto')} × ${p.overrides.height ?? t('common.auto')}`
        : '',
      p.overrides.profile_id,
      ...Object.entries(p.overrides.values)
        .filter(([k]) => ['steps', 'cfg', 'denoise', 'sampler'].includes(k))
        .map(([k, v]) => `${k} ${v}`),
    ]);
  add(t('script.cast'), cast(old), cast(live));
  add(t('history.camera'), camera(old), camera(live));
  add(t('common.tags'), old.tags.join(', '), live.tags.join(', '), true);
  add(t('script.groupLayout'), layout(old), layout(live));
  add(
    t('lettering.panel'),
    t(`lettering.${old.lettering_mode ?? 'inherit'}`),
    t(`lettering.${live.lettering_mode ?? 'inherit'}`),
  );
  add(t('script.seed'), String(old.overrides.seed ?? ''), String(live.overrides.seed ?? ''));
  add(t('history.variables'), overrides(old), overrides(live));
  add(t('history.settings'), params(old), params(live));
  add(
    t('history.lock'),
    t(old.locked ? 'script.lock' : 'script.unlock'),
    t(live.locked ? 'script.lock' : 'script.unlock'),
  );
  const indicators = (label: string, before: unknown, now: unknown) => {
    if (!equal(before, now))
      changes.push({
        label,
        saved: { text: t('history.previousSetting') },
        current: { text: t('history.currentSetting') },
      });
  };
  indicators(
    t('history.references'),
    [old.reference_mode, old.references],
    [live.reference_mode, live.references],
  );
  indicators(
    t('history.composition'),
    [old.props, old.regional, old.controls],
    [live.props, live.regional, live.controls],
  );
  indicators(t('history.presets'), old.preset_values, live.preset_values);
  const extra = (p: Panel) =>
    Object.entries(p.overrides.values).filter(
      ([key]) => !key.startsWith('$') && !['steps', 'cfg', 'denoise', 'sampler'].includes(key),
    );
  indicators(
    t('history.workflow'),
    [old.overrides.node_overrides, old.overrides.slot_overrides, extra(old)],
    [live.overrides.node_overrides, live.overrides.slot_overrides, extra(live)],
  );
  const remaining = (p: Panel) => [
    p.motion,
    p.album_source,
    p.width_mode !== 'inset' ? [p.inset_align, p.inset_scale] : null,
    p.overrides.raw_prompt != null
      ? [p.overrides.append_prompt, p.overrides.negative_prompt]
      : ['', p.overrides.raw_negative ?? ''],
  ];
  indicators(t('history.other'), remaining(old), remaining(live));
  return changes;
}
