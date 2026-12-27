import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditionOrder } from '../../api/edition';
import { QueryError } from '../../app/errors';
import { Icon } from '../../app/icons';
import type { PresentationDrawerProps } from './exportTypes';
import { EditionSample } from './EditionSample';
import { EditionOrderDialog } from './EditionOrderDialog';
import { exportControls } from './edition';
import { navigateTemplates, revealLayout } from './templateNavigation';

// The end often carries a version or copy label. Reserve space for it even in a narrow card.
function cardName(name: string): string {
  if (name.length <= 16) return name;
  const width = (part: string) => (part.codePointAt(0)! >= 0x2e80 ? 2 : 1);
  const letters =
    typeof Intl.Segmenter === 'function'
      ? Array.from(new Intl.Segmenter().segment(name), (part) => part.segment)
      : Array.from(name);
  if (letters.reduce((sum, part) => sum + width(part), 0) <= 32) return name;
  const edge = (fromEnd: boolean) => {
    let remaining = 9;
    let count = 0;
    while (count < letters.length) {
      const part = letters[fromEnd ? letters.length - 1 - count : count];
      remaining -= width(part);
      if (remaining < 0) break;
      count++;
    }
    const text = (fromEnd ? letters.slice(-count) : letters.slice(0, count)).join('').trim();
    const next = letters[fromEnd ? letters.length - count - 1 : count];
    if (!/^[a-z]/i.test(next)) return text;
    const whole = text.replace(fromEnd ? /^[a-z]+\s+/i : /\s+[a-z]+$/i, '');
    return whole.length >= 4 ? whole : text;
  };
  return `${edge(false)}…${edge(true)}`;
}

export function AlbumTemplatePicker(
  props: Pick<
    PresentationDrawerProps,
    | 'templates'
    | 'infos'
    | 'look'
    | 'draft'
    | 'onLook'
    | 'lettered'
    | 'episodeId'
    | 'seriesId'
    | 'episodes'
    | 'images'
    | 'editionOrders'
    | 'title'
    | 'native'
    | 'open'
    | 'loadingTemplates'
  > & {
    accent: string;
    portable: boolean;
    onPreview: () => void;
    onOrderSaved: () => void;
  },
) {
  const { t } = useTranslation();
  const { draft: d, accent, images = [], portable } = props;
  const [editing, setEditing] = useState(false);
  const pickerId = useId();
  const cards = useRef<HTMLDivElement>(null);
  const openingList = useRef(false);
  const [expanded, setExpanded] = useState(true);
  const [focused, setFocused] = useState<string | null>(null);
  useEffect(() => {
    if (!props.open) {
      setExpanded(true);
      setFocused(null);
    }
  }, [props.open]);
  const editions = props.infos.filter((item) => item.edition);
  const selected = editions.find((item) => item.id === props.look);
  const currentName =
    selected?.title ?? props.templates.find((item) => item.id === props.look)?.title;
  const collapsible = !portable && props.templates.length > 6 && !!currentName;
  useLayoutEffect(() => {
    const list = cards.current;
    const fromToggle = openingList.current;
    openingList.current = false;
    if (!list || !props.open || !expanded || !collapsible || props.loadingTemplates) return;
    const reveal = () => revealLayout(list);
    reveal();
    // On short screens the list itself can sit below the fold. Keep the format
    // control in view on first open, but bring the list up when explicitly requested.
    if (fromToggle) list.scrollIntoView?.({ block: 'nearest' });
    window.addEventListener('resize', reveal);
    return () => window.removeEventListener('resize', reveal);
  }, [
    props.open,
    props.look,
    expanded,
    collapsible,
    props.loadingTemplates,
    props.templates.length,
  ]);
  const active =
    focused &&
    (props.templates.some((item) => item.id === focused) ||
      editions.some((item) => item.id === focused))
      ? focused
      : props.look;
  const tabStop = (id: string) =>
    collapsible ? { tabIndex: active === id ? 0 : -1, onFocus: () => setFocused(id) } : {};
  const reorder = !!selected?.edition?.actions.includes('reorder') && images.length > 1;
  const { order, save } = useEditionOrder(
    props.seriesId,
    props.episodeId,
    props.look,
    props.open && reorder,
  );
  const byId = new Map(images.map((image) => [image.id, image]));
  const sampleImages = (template: (typeof editions)[number]) => {
    if (!template.edition?.actions.includes('reorder') || !props.episodeId) return images;
    const ids =
      (props.look === template.id ? order.data?.panel_ids : undefined) ??
      props.editionOrders?.[template.id]?.[props.episodeId];
    if (!ids?.length) return images;
    // Same as the server: keep surviving scenes, append new ones in storyboard order.
    return [...new Set([...ids, ...byId.keys()])].flatMap((id) => byId.get(id) ?? []);
  };
  const episodeTitle = props.episodes.find((item) => item.id === props.episodeId)?.title ?? '';
  return (
    <section className="export-template-picker">
      <div className="export-template-picker-head">
        <span className="label">{t('exportUi.layout')}</span>
        {reorder && order.data?.can_reorder ? (
          <button
            type="button"
            className="btn ghost sm"
            disabled={order.isFetching || order.isError || props.loadingTemplates}
            onClick={() => {
              save.reset();
              setEditing(true);
            }}
          >
            <Icon name="grid" sm />
            {t('exportUi.edition.reorder')}
          </button>
        ) : null}
        {!portable || selected ? (
          <button
            type="button"
            className="btn ghost sm"
            disabled={!props.episodeId || props.loadingTemplates}
            onClick={() => props.onPreview()}
          >
            <Icon name="eye" sm />
            {t('reader.templatePreview.open')}
          </button>
        ) : null}
      </div>
      {order.isError && reorder ? <QueryError error={order.error} onRetry={order.refetch} /> : null}
      {collapsible ? (
        <button
          type="button"
          className="btn export-template-toggle"
          title={currentName}
          aria-label={t(expanded ? 'exportUi.collapseLayouts' : 'exportUi.expandLayouts', {
            name: currentName,
          })}
          aria-expanded={expanded}
          aria-controls={pickerId}
          onClick={() => {
            openingList.current = !expanded;
            setExpanded(!expanded);
          }}
        >
          <Icon name="book" sm />
          <span>{expanded ? cardName(currentName) : currentName}</span>
          <Icon name={expanded ? 'up' : 'down'} sm />
        </button>
      ) : null}
      <div
        id={pickerId}
        ref={cards}
        className="export-template-cards"
        role={collapsible ? 'toolbar' : 'group'}
        aria-label={t('exportUi.layout')}
        aria-description={collapsible ? t('exportUi.browseLayouts') : undefined}
        onKeyDown={collapsible ? navigateTemplates : undefined}
        onBlur={(event) => {
          if (
            !(event.relatedTarget instanceof Node) ||
            !event.currentTarget.contains(event.relatedTarget)
          )
            setFocused(null);
        }}
        hidden={collapsible && !expanded}
      >
        {editions.length ? (
          <div className="edition-cards">
            {editions.map((item) => (
              <button
                key={item.id}
                className="edition-card"
                type="button"
                title={item.title}
                aria-label={item.title}
                aria-pressed={props.look === item.id}
                {...tabStop(item.id)}
                onClick={() => props.onLook(item.id)}
              >
                <EditionSample
                  edition={item.edition!}
                  title={props.title}
                  episodeTitle={episodeTitle}
                  images={sampleImages(item)}
                />
                <strong>{cardName(item.title)}</strong>
              </button>
            ))}
          </div>
        ) : null}
        {portable ? (
          <button
            type="button"
            className="btn edition-plain"
            aria-pressed={!selected}
            onClick={() => props.onLook(props.native)}
          >
            {t(props.lettered ? 'exportUi.canvas.option' : 'exportUi.edition.plain')}
          </button>
        ) : (
          props.templates.map((template) => {
            const info = props.infos.find((item) => item.id === template.id);
            if (info?.edition) return null;
            const layout = info?.layout ?? template.layout ?? 'webtoon';
            const selected = props.look === template.id;
            const palette = {
              ...(info?.options ?? {
                accent: template.accent ?? accent,
                background: '#ece9e3',
                paper: '#fffdf7',
                text: '#292827',
              }),
              accent:
                selected && d.themeColor && exportControls(info).theme_color
                  ? d.themeColor
                  : (info?.options.accent ?? template.accent ?? accent),
            };
            const layoutName =
              info?.layout_name ?? template.layoutName ?? t(`reader.studio.layouts.${layout}`);
            return (
              <button
                type="button"
                key={template.id}
                className={`export-template-card${selected ? ' selected' : ''}`}
                title={template.title}
                aria-label={template.title}
                aria-pressed={selected}
                {...tabStop(template.id)}
                onClick={() => props.onLook(template.id)}
              >
                <span
                  className={`export-template-thumb layout-${layout}`}
                  data-reader={info?.reader}
                  aria-hidden="true"
                  style={
                    {
                      '--thumb-bg': palette.background,
                      '--thumb-paper': palette.paper,
                      '--thumb-accent': palette.accent,
                      '--thumb-text': palette.text,
                    } as CSSProperties
                  }
                >
                  <i />
                  <i />
                  <i />
                </span>
                <span className="export-template-card-copy">
                  <strong>{cardName(template.title)}</strong>
                  <small className="export-template-layout" title={info?.description || layoutName}>
                    {info?.reader && info.description ? info.description : layoutName}
                  </small>
                </span>
                <span className="export-template-swatches" aria-hidden="true">
                  <i style={{ backgroundColor: palette.accent }} />
                  <i style={{ backgroundColor: palette.paper }} />
                  <i style={{ backgroundColor: palette.background }} />
                </span>
              </button>
            );
          })
        )}
      </div>
      {editing && props.open && reorder && order.data?.can_reorder ? (
        <EditionOrderDialog
          images={images}
          order={order}
          save={save}
          onClose={() => setEditing(false)}
          onSaved={props.onOrderSaved}
        />
      ) : null}
    </section>
  );
}
