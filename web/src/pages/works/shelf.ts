import { useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, ApiError, data } from '../../api/client';
import { keys } from '../../api/keys';
import type { SeriesCard } from '../../api/types';
import type { ShelfSort } from '../../app/ui-store';
import { AssemblyIntents } from '../workshop/assemblyIntent';
import { pageProgress, pendingSaves, type ProductionEpisode } from '../workshop/taskProgress';

export { SHELF_SORTS, type ShelfSort } from '../../app/ui-store';

/** Legacy 画册状态 filter (ui-gallery renderResponsiveCollection). */
export const SHELF_FILTERS = ['all', 'complete', 'generating', 'failed', 'starred'] as const;
export type ShelfFilter = (typeof SHELF_FILTERS)[number];

/** Legacy shelfStatus: 生成中, 待补齐 (scenes without an album image) or 已完成. */
export type ShelfState = 'generating' | 'failed' | 'complete' | 'blank';

export const missingOf = (s: SeriesCard) =>
  Math.max(0, (s.panel_count ?? 0) - (s.adopted_count ?? 0));

export function shelfState(s: SeriesCard, generating: boolean): ShelfState {
  if (generating) return 'generating';
  if (!(s.panel_count ?? 0)) return 'blank';
  return missingOf(s) ? 'failed' : 'complete';
}

export interface ShelfQuery {
  q: string;
  filter: ShelfFilter;
  sort: ShelfSort;
}

export interface ShelfFacts {
  starred: readonly string[];
  generating: ReadonlySet<string>;
  /** 手动排序: album ids in the dragged order (albums not in it follow, newest first). */
  order: readonly string[];
}

const newestFirst = (a: SeriesCard, b: SeriesCard) =>
  (b.created_at ?? '').localeCompare(a.created_at ?? '');

/** Every album id in 手动排序 order (legacy manualBookIds). */
export function manualIds(items: SeriesCard[], order: readonly string[]): string[] {
  const live = new Set(items.map((s) => s.id!));
  const rest = [...items].sort(newestFirst).map((s) => s.id!);
  return [...new Set([...order.filter((id) => live.has(id)), ...rest])];
}

/** Legacy moveOrderedId: `source` lands before (or after) `target`. */
export function moveId(order: readonly string[], source: string, target: string, after = false) {
  const out = order.filter((id) => id !== source);
  const i = out.indexOf(target);
  if (i < 0) return [...order];
  out.splice(after ? i + 1 : i, 0, source);
  return out;
}

/** Move a selected run together, preserving the shelf order in which its albums appeared. */
export function moveIds(
  order: readonly string[],
  sources: readonly string[],
  target: string,
  after = false,
): string[] {
  const moving = order.filter((id) => sources.includes(id));
  if (!moving.length || moving.includes(target)) return [...order];
  const out = order.filter((id) => !sources.includes(id));
  const i = out.indexOf(target);
  if (i < 0) return [...order];
  out.splice(after ? i + 1 : i, 0, ...moving);
  return out;
}

/**
 * Drop `source` before or after `target` (legacy reorderCollectionBook).  Outside 手动排序 the
 * shelf as displayed becomes the new manual order first, so the drop lands where it was seen;
 * albums hidden by the filter keep their slots.
 */
export function reorderShelf(
  items: SeriesCard[],
  displayed: readonly string[],
  order: readonly string[],
  sort: ShelfSort,
  source: string,
  target: string,
  after = false,
): string[] {
  let next = manualIds(items, order);
  if (sort !== 'manual') {
    const shown = new Set(displayed);
    let i = 0;
    next = next.map((id) => (shown.has(id) ? displayed[i++] : id));
  }
  return moveId(next, source, target, after);
}

/** As reorderShelf, but keep a multi-selection together when it is dropped. */
export function reorderShelfMany(
  items: SeriesCard[],
  displayed: readonly string[],
  order: readonly string[],
  sort: ShelfSort,
  sources: readonly string[],
  target: string,
  after = false,
): string[] {
  let next = manualIds(items, order);
  if (sort !== 'manual') {
    const shown = new Set(displayed);
    let i = 0;
    next = next.map((id) => (shown.has(id) ? displayed[i++] : id));
  }
  return moveIds(next, sources, target, after);
}

/** Search (title / subtitle / 简介 / cast), the legacy status filter and sort; exported for tests. */
export function filterShelf(
  items: SeriesCard[],
  f: ShelfQuery,
  facts: ShelfFacts,
  locale: string,
): SeriesCard[] {
  const q = f.q.trim().toLocaleLowerCase(locale);
  const out = items.filter((s) => {
    const id = s.id!;
    if (f.filter === 'starred' && !facts.starred.includes(id)) return false;
    if (f.filter === 'generating' && !facts.generating.has(id)) return false;
    // Legacy 待补齐 lists every album with scenes still missing, generating or not.
    if (f.filter === 'failed' && !missingOf(s)) return false;
    if (f.filter === 'complete' && shelfState(s, facts.generating.has(id)) !== 'complete')
      return false;
    if (!q) return true;
    const cast = (s.bible?.characters ?? []).map((c) => c.name);
    return [s.title, s.subtitle ?? '', s.synopsis ?? '', ...cast]
      .join('\n')
      .toLocaleLowerCase(locale)
      .includes(q);
  });
  if (f.sort === 'manual') {
    const rank = new Map(manualIds(items, facts.order).map((id, i) => [id, i]));
    return out.sort((a, b) => (rank.get(a.id!) ?? 0) - (rank.get(b.id!) ?? 0));
  }
  return out.sort((a, b) => {
    if (f.sort === 'totalSteps')
      return (b.panel_count ?? 0) - (a.panel_count ?? 0) || newestFirst(a, b);
    if (f.sort === 'updatedAt') return (b.updated_at ?? '').localeCompare(a.updated_at ?? '');
    return newestFirst(a, b);
  });
}

/** Legacy dateFmt: the local month and day, "09.13". */
export function shelfDay(iso: string | undefined, language: string): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date
    .toLocaleDateString(language.startsWith('en') ? 'en-US' : 'zh-CN', {
      month: '2-digit',
      day: '2-digit',
    })
    .replace('/', '.');
}

const MISSING_BATCH_SIZE = 512;

interface FrameReview {
  title: string;
  chapter: string;
  chapterNumber: number;
  frame: number;
  state: 'savePending' | 'uncertain' | 'canceledSent';
  jobId: string;
  idx: number;
  interrupted?: boolean;
}

export interface ResumeReport {
  queued: number;
  failures: { book: SeriesCard; title: string; reason: string }[];
  reviews: FrameReview[];
  pickChapter?: string;
}

/** A shelf gap includes unpicked candidates. Only idle, empty base panels may be submitted. */
function blankPanels(panels: ProductionEpisode['panels'], pages: ReturnType<typeof pageProgress>) {
  return panels
    .filter(
      (panel) =>
        !panel.locked &&
        !panel.asset_id &&
        !panel.has_candidate &&
        pages.get(panel.id)?.state === 'standby',
    )
    .map((panel) => panel.id);
}

export function useResumeSeries() {
  const qc = useQueryClient();
  const intents = useRef(new AssemblyIntents());
  return async (books: SeriesCard[]): Promise<ResumeReport> => {
    const failures: ResumeReport['failures'] = [];
    const reviews: FrameReview[] = [];
    const failed = (book: SeriesCard, error: unknown, chapter?: string) =>
      failures.push({
        book,
        title: [book.title, chapter].filter(Boolean).join(' · '),
        reason: error instanceof Error ? error.message : String(error),
      });
    let queued = 0;
    let pickChapter: string | undefined;
    let onlyCandidates = books.length === 1;
    for (const book of books) {
      const series_id = book.id!;
      let episodes: ProductionEpisode[];
      try {
        // The production snapshot includes every chapter and ignores variant/edit jobs.
        episodes = data(
          await api.GET('/api/workshop/production', {
            params: { query: { series_ids: [series_id] } },
          }),
        );
      } catch (error) {
        failed(book, error);
        continue;
      }
      const chapters = episodes.filter((episode) => episode.series_id === series_id);
      for (const [position, episode] of chapters.entries()) {
        const location = { title: book.title, chapter: episode.title, chapterNumber: position + 1 };
        const pages = pageProgress(episode);
        const panels = [...episode.panels].sort((a, b) => a.order - b.order);
        for (const save of pendingSaves(panels, pages))
          reviews.push({ ...location, ...save, state: 'savePending' });
        for (const [index, panel] of panels.entries()) {
          if (panel.asset_id) continue;
          const page = pages.get(panel.id);
          if (
            (page?.state === 'uncertain' || page?.state === 'canceledSent') &&
            page.jobId &&
            page.idx != null
          )
            reviews.push({
              ...location,
              frame: index + 1,
              state: page.state,
              jobId: page.jobId,
              idx: page.idx,
            });
          if (panel.has_candidate && !panel.locked && page?.state === 'standby')
            pickChapter ??= episode.id;
          else onlyCandidates = false;
        }
        const missing = blankPanels(panels, pages);
        for (let offset = 0; offset < missing.length; offset += MISSING_BATCH_SIZE) {
          const body = { series_id, panel_ids: missing.slice(offset, offset + MISSING_BATCH_SIZE) };
          const intent = `${episode.id}:${offset}`;
          try {
            const receipt = data(
              await api.POST('/api/episodes/{episode_id}/render-missing', {
                params: { path: { episode_id: episode.id } },
                body: { ...body, idempotency_key: intents.current.keyFor(intent, body) },
              }),
            );
            queued += receipt.panel_ids.length;
            intents.current.clear(intent);
          } catch (error) {
            const review = error instanceof ApiError ? error.review : undefined;
            if (review && 'frame_number' in review) {
              // The server rejected this batch before submission. Never post a revised selection
              // after the user has already approved a different set of frames.
              reviews.push({
                ...location,
                frame: review.frame_number,
                state: review.state === 'failed' ? 'savePending' : 'uncertain',
                jobId: review.job_id,
                idx: review.index,
                interrupted: true,
              });
              break;
            }
            // A lost receipt may still have created a job. Reuse the key on an explicit retry.
            failed(book, error, episode.title);
            break;
          }
        }
      }
    }
    void qc.invalidateQueries({ queryKey: ['jobs'] });
    void qc.invalidateQueries({ queryKey: keys.seriesList() });
    return { queued, failures, reviews, pickChapter: onlyCandidates ? pickChapter : undefined };
  };
}
