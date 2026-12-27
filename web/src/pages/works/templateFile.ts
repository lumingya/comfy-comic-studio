/**
 * 导入画册模板 (legacy parseExportTemplateFile): a template file is either the JSON document
 * (bare, or wrapped as `{ template }` by old exports) or a plain HTML page — its <title> becomes
 * the name and a `comfycomic-export-template` meta tag, when present, carries the rest.
 * Only JSON editions keep the author's ID, so updates still resolve saved scene orders.
 * The import action checks the current catalog and asks before replacing an edition.
 */

import type { TFunction } from 'i18next';
import { limitTitle } from '../../app/format';

const TITLE_LIMIT = 80;
const LEGACY_KIND = 'comfycomic.export-template';
const META = /<meta\b[^>]*comfycomic-export-template[^>]*>\s*/gi;

export const newTemplateId = () =>
  `my-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

/** Reserve room for the translated copy label even when the original fills the entire field. */
export function templateCopyTitle(original: string, t: TFunction): string {
  const label = (title: string) => t('reader.studio.copyOf', { title });
  const available = TITLE_LIMIT - Array.from(label('')).length;
  return label(limitTitle(original, available).trimEnd());
}

export class TemplateFileError extends Error {}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function decodeMeta(content: string): Record<string, unknown> {
  const bytes = Uint8Array.from(atob(content), (c) => c.charCodeAt(0));
  const meta: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isRecord(meta)) throw new Error('meta');
  return meta;
}

export function parseTemplateFile(
  text: string,
  fileName: string,
  messages: { invalid: string; notTemplate: string; badMeta: string; fromHtml: string },
  id: () => string = newTemplateId,
): Record<string, unknown> & { title: string } {
  const name = fileName.replace(/\.(html?|json)$/i, '').trim() || 'template';
  if (/^\s*[[{]/.test(text)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new TemplateFileError(messages.invalid);
    }
    const tpl = isRecord(data) && isRecord(data.template) ? data.template : data;
    if (!isRecord(tpl)) throw new TemplateFileError(messages.invalid);
    if (typeof tpl.kind === 'string' && tpl.kind !== LEGACY_KIND)
      throw new TemplateFileError(messages.notTemplate);
    if (typeof tpl.html !== 'string' && !isRecord(tpl.edition))
      throw new TemplateFileError(messages.invalid);
    const title = typeof tpl.title === 'string' && tpl.title.trim() ? tpl.title.trim() : name;
    const editionId = isRecord(tpl.edition) && typeof tpl.id === 'string' ? tpl.id : '';
    if (editionId && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(editionId))
      throw new TemplateFileError(messages.invalid);
    return { ...tpl, id: editionId || id(), title: limitTitle(title, TITLE_LIMIT) };
  }
  const doc = new DOMParser().parseFromString(text, 'text/html');
  const tag = doc.querySelector('meta[name="comfycomic-export-template"]');
  let meta: Record<string, unknown> = {};
  if (tag) {
    try {
      meta = decodeMeta(tag.getAttribute('content') ?? '');
    } catch {
      throw new TemplateFileError(messages.badMeta);
    }
  }
  const heading = doc.querySelector('title')?.textContent?.trim() ?? '';
  const title =
    typeof meta.title === 'string' && meta.title.trim()
      ? meta.title.trim()
      : heading && !heading.includes('{{')
        ? heading
        : name;
  return {
    description: messages.fromHtml,
    layout: 'webtoon',
    ...meta,
    // The source stays byte for byte (a DOM round trip would move loop markers out of tables).
    html: text.replace(META, ''),
    id: id(),
    title: limitTitle(title, TITLE_LIMIT),
  };
}

/** Reader essentials first, followed by the three curated offline editions. */
const BUILTIN_ORDER = [
  'mio-fit',
  'export-seamless',
  'export-monograph',
  'export-nocturne',
  'export-folio',
];

/** Built-in reading order, with independent imported templates after it. */
export function templateRank(id: string): number {
  const i = BUILTIN_ORDER.indexOf(id);
  return i < 0 ? BUILTIN_ORDER.length : i;
}
