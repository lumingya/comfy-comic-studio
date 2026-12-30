import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ApiError, assetUrl } from '../../api/client';
import { readingPanelUrl, useReadingPreview } from '../../api/production';
import { useAlbumTemplates } from '../../api/open';
import { useEpisode, useSeries } from '../../api/series';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { usePageTitle } from '../../app/title';
import { gallerySearch } from '../../app/navigation';
import { shortcutBlocked } from '../../app/shortcuts';
import { useUI } from '../../app/ui-store';
import { browserStorage } from '../../app/browserStorage';
import { pickAdopted } from '../canvas/adopted';
import type { EpisodeContext } from '../episode/EpisodePage';
import { useExportDraft } from './presentation';
import { readLook, replaceMissingLook, saveLook } from './edition';
import { templateRank } from './templateFile';
import {
  buildStages,
  hasSavedReadingLayout,
  nativeLayout,
  readingMode,
  stageMode,
  stageOf,
  type NativeLayout,
  type ReadingMode,
} from './readingStage';
import { useReaderEnvironment } from './readerEnvironment';

const MODE_KEY = 'mio.reader.mode';
const LAYOUT_KEY = 'mio.reader.layout';
/** The native reading stage (legacy mio-fit); every other template renders in a sandboxed preview. */
const NATIVE = 'mio-fit';
const OLD_LOOKS: Record<string, string> = { fit: NATIVE, seamless: 'export-seamless' };
const BUILTIN = [
  { id: NATIVE, look: 'fit' },
  { id: 'export-seamless', look: 'seamless' },
] as const;

/**
 * The legacy reader (画册阅读室): a full-screen dialog over 画册集. Reading only — 版式 / 导出
 * open the presentation drawer, 编辑图片 goes to the album's candidates in 创作工坊.
 */
export function useReaderController() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { seriesId } = useParams();
  const { pathname } = useLocation();
  const [params, setParams] = useSearchParams();
  const ref = useRef<HTMLDialogElement>(null);
  // The reading stage is remounted whenever the drawer swaps what the stage shows, so it is tracked
  // as state: measuring and scroll tracking re-attach to the new element.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const series = useSeries(seriesId);
  const episodes = useEpisodeDirectory(seriesId);
  const items = episodes.data ?? [];
  // A saved link can outlive a transfer. Check both the directory and the loaded
  // document before handing a chapter to the layout editor, preview or export.
  const requested = params.get('ep');
  const selectedId = requested === null ? items[0]?.id : items.find((e) => e.id === requested)?.id;
  const episode = useEpisode(selectedId);
  const missingChapter =
    series.isSuccess &&
    episodes.isSuccess &&
    ((requested !== null && !selectedId) ||
      (episode.error instanceof ApiError && episode.error.status === 404) ||
      (!!episode.data && (episode.data.id !== selectedId || episode.data.series_id !== seriesId)));
  const epId = missingChapter ? undefined : selectedId;
  const chapter =
    epId && series.isSuccess && episodes.isSuccess && episode.isSuccess ? episode.data : undefined;
  const canExport =
    !!chapter || (series.isSuccess && episodes.isSuccess && !items.length && requested === null);
  const savedLayout = useMemo(() => hasSavedReadingLayout(chapter?.strip), [chapter?.strip]);
  const [mode, setMode] = useState<ReadingMode>(() =>
    readingMode(browserStorage.getItem(MODE_KEY)),
  );
  const storeLayout = useUI((s) => s.defaultReaderMode);
  const [layout, setLayout] = useState<NativeLayout>(() => {
    const stored = browserStorage.getItem(LAYOUT_KEY);
    return nativeLayout(stored || storeLayout);
  });
  const stage = stageMode(layout, mode);
  const [selection, setSelection] = useState(() => ({ seriesId, id: readLook(seriesId) }));
  const saved = (selection.seriesId === seriesId ? selection.id : readLook(seriesId)) || NATIVE;
  const pickedLook = OLD_LOOKS[saved] ?? saved;
  const templates = useAlbumTemplates();
  const look =
    pickedLook === NATIVE || !templates.isSuccess
      ? NATIVE
      : templates.data.some((template) => template.id === pickedLook)
        ? pickedLook
        : (templates.data.find((template) => template.id === 'export-monograph')?.id ?? NATIVE);
  useEffect(() => {
    if (templates.isSuccess && !templates.isFetching && look !== pickedLook) {
      setSelection({ seriesId, id: look });
      replaceMissingLook(seriesId, pickedLook, look);
    }
  }, [seriesId, look, pickedLook, templates.isSuccess, templates.isFetching]);
  const [draft, setDraft] = useExportDraft();
  // Custom templates can offer an opening view without changing the native reader preference.
  const [openings, setOpenings] = useState<Record<string, NativeLayout>>({});
  const captions = draft.captions;
  const [platformOpen, setPlatformOpen] = useState(false);
  const chapterKey = `${seriesId}|${epId}`;
  const [pageChapter, setPageChapter] = useState(chapterKey);
  const [page, setPage] = useState(0);
  // Back/forward and directory updates can switch chapters without touching
  // the selector. Reset before layout reads the previous chapter's page.
  if (pageChapter !== chapterKey) {
    setPageChapter(chapterKey);
    setPage(0);
  }
  const [info, setInfo] = useState(false);
  const [film, setFilm] = useState(false);
  const [loadedSizes, setSizes] = useState<Record<string, { w: number; h: number }>>({});
  const environment = useReaderEnvironment(ref, scroller);
  const { view, desktop } = environment;
  const panel = missingChapter
    ? ''
    : pathname.endsWith('/export')
      ? 'export'
      : pathname.endsWith('/layout')
        ? 'layout'
        : '';
  const wasExporting = useRef(panel === 'export');
  const { refetch: refreshTemplates } = templates;
  useEffect(() => {
    if (panel === 'export' && !wasExporting.current) void refreshTemplates();
    wasExporting.current = panel === 'export';
  }, [panel, refreshTemplates]);
  usePageTitle(series.data?.title ?? t('reader.title'));
  const reading = useReadingPreview(chapter, series.data, look === NATIVE && panel !== 'layout');
  const hasEmbeddedCaptions = useMemo(() => {
    const preview = reading.data;
    if (preview) {
      return Object.entries(preview.display_captions ?? {}).some(
        ([id, visible]) => visible !== preview.captions[id],
      );
    }
    // Template readers do not fetch native previews. A restored local caption
    // can be shown separately even though the imported page has no canvas.
    return chapter?.takes.some(
      (take) =>
        take.status === 'adopted' &&
        !take.variant_id &&
        !!take.parameter_snapshot?.album_caption_with_local_text,
    );
  }, [chapter?.takes, reading.data]);

  const pages = useMemo(() => {
    const ep = chapter;
    if (!ep) return [];
    const images = pickAdopted(ep.takes);
    return [...ep.panels]
      .sort((a, b) => a.order - b.order)
      .filter((p) => images[p.id!])
      .map((p) => ({
        id: p.id!,
        thumb: assetUrl(images[p.id], 256),
        number: p.order + 1,
        src: reading.data ? readingPanelUrl(ep.id, p.id, reading.data.revision) : '',
        title: p.description,
        caption: reading.data?.captions[p.id] ?? '',
        displayCaption: draft.deduplicateCaptions
          ? (reading.data?.display_captions?.[p.id] ?? reading.data?.captions[p.id] ?? '')
          : (reading.data?.captions[p.id] ?? ''),
      }));
  }, [chapter, reading.data, draft.deduplicateCaptions]);
  const sources = useMemo(() => new Map(pages.map((p) => [p.id, p.src])), [pages]);
  const currentSources = useRef(sources);
  currentSources.current = sources;
  const sizes = useMemo(
    () =>
      Object.fromEntries(
        pages.map((p) => {
          const box = reading.data?.panel_boxes[p.id];
          return [
            p.id,
            loadedSizes[p.src] ?? (box ? { w: box[2] - box[0], h: box[3] - box[1] } : undefined),
          ];
        }),
      ),
    [pages, loadedSizes, reading.data],
  );
  const current = Math.min(page, Math.max(0, pages.length - 1));
  // Legacy reading-stage.js: fit each stage into one screen, except in continuous mode or on phones.
  const staged = desktop && stage !== 'continuous' && view.w > 0 && view.h > 0;
  const stages = useMemo(
    () =>
      staged
        ? buildStages(
            pages.map((p) => ({ id: p.id, caption: !!(captions && p.displayCaption) })),
            sizes,
            stage,
            view,
          )
        : [],
    [staged, pages, sizes, stage, view, captions],
  );
  const stageAt = staged ? stageOf(stages, current) : -1;
  const range = staged && stages[stageAt] ? stages[stageAt].items.length : 1;
  const first = staged && stages[stageAt] ? stages[stageAt].start : current;
  const scrollingTo = useRef<number | null>(null);
  const [cuePage, setCuePage] = useState<number | null>(null);
  useEffect(() => {
    if (cuePage === null) return;
    const timer = window.setTimeout(() => setCuePage(null), 1500);
    return () => window.clearTimeout(timer);
  }, [cuePage]);

  useLayoutEffect(() => {
    if (!scroller) return;
    // Image decoding changes article heights. Browser anchoring must not move the
    // reader away from the page that its own navigation has selected.
    const anchor = scroller.style.overflowAnchor;
    scroller.style.overflowAnchor = 'none';
    return () => {
      scroller.style.overflowAnchor = anchor;
    };
  }, [scroller]);

  const anchorOf = (index: number) => {
    if (!scroller) return null;
    const target = staged ? stages[stageOf(stages, index)]?.start : index;
    return target === undefined
      ? null
      : scroller.querySelector<HTMLElement>(`[data-page-anchor="${target}"]`);
  };
  const scrollTo = (index: number, smooth: boolean) => {
    const el = anchorOf(index);
    if (!scroller || !el) return;
    const anchorTop = el.getBoundingClientRect().top;
    const top = anchorTop - scroller.getBoundingClientRect().top + scroller.scrollTop;
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const destination = Math.max(0, Math.min(top, scroller.scrollHeight - scroller.clientHeight));
    const moving = Math.abs(scroller.scrollTop - destination) > 1;
    scrollingTo.current = moving ? index : null;
    // At a shared stop the scroll itself can't tell which panel was selected.
    const sharedRow =
      smooth &&
      el.classList.contains('reader-strip-anchor') &&
      [el.previousElementSibling, el.nextElementSibling].some(
        (sibling) =>
          sibling?.hasAttribute('data-page-anchor') &&
          Math.abs(sibling.getBoundingClientRect().top - anchorTop) <= 1,
      );
    setCuePage(
      smooth && !staged && index !== current && (!moving || top > destination + 1 || sharedRow)
        ? index
        : null,
    );
    scroller.scrollTo?.({ top, behavior: smooth && !reduced ? 'smooth' : 'instant' });
  };
  const pageRef = useRef(current);
  pageRef.current = current;
  // Switching mode (or a re-layout as images load) keeps the page in view, like legacy build().
  const layoutKey = `${chapterKey}|${reading.data?.revision}|${stage}|${staged}|${view.w}x${view.h}|${stages
    .map((x) => x.items.length)
    .join('')}|${pages.length}`;
  useLayoutEffect(() => {
    setCuePage(null);
    scrollTo(pageRef.current, false);
  }, [layoutKey, scroller]);

  // Navigation places an anchor at the top. Use that same line during ordinary
  // scrolling so several short mobile panels cannot count as one page turn.
  useEffect(() => {
    const root = scroller;
    if (!root) return;
    let raf = 0;
    const onScroll = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (scrollingTo.current !== null) return;
        const maxScroll = root.scrollHeight - root.clientHeight;
        if (maxScroll <= 1) return;
        // A short final panel can never reach the top. At the manual scroll
        // limit count every anchor, including the last panel on screen.
        const atEnd = root.scrollTop >= maxScroll - 1;
        const line = atEnd ? Infinity : root.getBoundingClientRect().top + 1;
        const anchors = root.querySelectorAll<HTMLElement>('[data-page-anchor]');
        let index = 0;
        if (anchors[0]?.classList.contains('reader-strip-anchor')) {
          // Hand-placed panels can overlap or appear above earlier panels.
          let nearest = -Infinity;
          for (const el of anchors) {
            const top = el.getBoundingClientRect().top;
            if (top <= line && top >= nearest) {
              nearest = top;
              index = Number(el.dataset.pageAnchor);
            }
          }
        } else if (atEnd && anchors.length) {
          index = Number(anchors[anchors.length - 1].dataset.pageAnchor);
        } else {
          // Stages and ordinary mobile rows flow top to bottom. A long chapter
          // only needs a handful of layout reads per scroll frame.
          let lo = 0,
            hi = anchors.length;
          while (lo < hi) {
            const mid = Math.floor((lo + hi) / 2);
            if (anchors[mid].getBoundingClientRect().top <= line) lo = mid + 1;
            else hi = mid;
          }
          if (lo) index = Number(anchors[lo - 1].dataset.pageAnchor);
        }
        setPage((p) => (p === index ? p : index));
      });
    };
    const endScroll = () => {
      if (scrollingTo.current !== null) {
        cancelAnimationFrame(raf);
        scrollingTo.current = null;
      } else onScroll();
    };
    const manualScroll = () => {
      scrollingTo.current = null;
      setCuePage(null);
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    root.addEventListener('scrollend', endScroll);
    root.addEventListener('wheel', manualScroll, { passive: true });
    root.addEventListener('touchstart', manualScroll, { passive: true });
    root.addEventListener('pointerdown', manualScroll, { passive: true });
    return () => {
      cancelAnimationFrame(raf);
      root.removeEventListener('scroll', onScroll);
      root.removeEventListener('scrollend', endScroll);
      root.removeEventListener('wheel', manualScroll);
      root.removeEventListener('touchstart', manualScroll);
      root.removeEventListener('pointerdown', manualScroll);
    };
  }, [scroller]);

  const go = (n: number) => {
    const next = Math.max(0, Math.min(pages.length - 1, n));
    setPage(next);
    scrollTo(next, true);
  };
  /** Previous / next screen: a whole stage when staged, one page otherwise. */
  const step = (direction: 1 | -1) => {
    if (!staged) return go(current + direction);
    const target = stages[Math.max(0, Math.min(stages.length - 1, stageAt + direction))];
    if (target) go(target.start);
  };
  const close = () => {
    // Let successful navigation unmount the dialog. Closing it here would defeat a dirty-canvas blocker.
    navigate(`/gallery${gallerySearch(params)}`);
  };
  const base = `/gallery/${seriesId}`;
  const alternative = missingChapter ? items.find((item) => item.id !== selectedId) : undefined;
  const readAlternative = () => {
    if (!alternative) return;
    const next = new URLSearchParams(gallerySearch(params));
    next.set('ep', alternative.id);
    navigate(`${base}?${next}`, { replace: true });
  };
  const keep = params.size ? `?${params}` : '';
  const togglePanel = (to: 'export' | 'layout') =>
    navigate(panel === to ? `${base}${keep}` : `${base}/${to}${keep}`);

  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (templateStage && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
        // Send the physical arrow. The template decides which way to turn.
        if (shortcutBlocked(e, ref.current)) return;
        const frame = ref.current?.querySelector<HTMLIFrameElement>('#reader-canvas iframe');
        if (!frame?.contentWindow) return;
        e.preventDefault();
        const direction = e.key === 'ArrowRight' ? 1 : -1;
        frame.contentWindow.postMessage({ type: 'mio-reader-turn', direction }, '*');
        return;
      }
      if (!nativeStage || panel || shortcutBlocked(e, ref.current)) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') step(1);
      else if (e.key === 'ArrowLeft' || e.key === 'PageUp') step(-1);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const setModeSaved = (m: ReadingMode) => {
    setMode(m);
    browserStorage.setItem(MODE_KEY, m);
  };
  const setExportLayout = (l: NativeLayout) => {
    if (look !== NATIVE) {
      setOpenings((previous) => ({ ...previous, [look]: l }));
      return;
    }
    setLayout(l);
    browserStorage.setItem(LAYOUT_KEY, l);
  };
  const setLookSaved = (l: string) => {
    setSelection({ seriesId, id: l });
    saveLook(seriesId, l);
  };
  const hasCaptions = useMemo(() => pages.some((p) => p.caption.trim()), [pages]);
  const visibleCaptions = pages
    .slice(first, first + range)
    .flatMap((p, i) =>
      p.caption.trim() ? [{ id: p.id, number: first + i + 1, text: p.caption }] : [],
    );
  const native = look === NATIVE || !epId;
  const list = (
    templates.data?.length
      ? templates.data.map((x) => ({
          id: x.id,
          title: x.title,
          description: x.description,
          accent: x.options?.accent,
          layout: x.layout,
          layoutName: x.layout_name,
        }))
      : BUILTIN.map((b) => ({ id: b.id, title: t(`reader.look.${b.look}`), description: '' }))
  ).sort((a, b) => templateRank(a.id) - templateRank(b.id));
  // What the stage shows while the drawer is open: the template or the platform cuts.
  const drawerStage = panel === 'export' && platformOpen ? 'platform' : '';
  // Reading mode, paging and the filmstrip drive the native stage only; templates, platform cuts
  // and layout render elsewhere, where those controls would silently do nothing.
  const nativeStage = !missingChapter && native && !drawerStage && panel !== 'layout';
  const templateStage = !native && !drawerStage && panel !== 'layout';
  // A background refresh can fail while the editor owns an unsaved strip. Keep its
  // outlet mounted only for matching cached documents, never for preview or export.
  const keepLayout =
    panel === 'layout' &&
    epId &&
    series.data?.id === seriesId &&
    episode.data?.id === epId &&
    episode.data.series_id === seriesId &&
    [series, episodes, episode].every(
      (query) =>
        query.isSuccess ||
        (query.isRefetchError &&
          (!(query.error instanceof ApiError) ||
            query.error.status >= 500 ||
            [408, 429].includes(query.error.status))),
    );
  const context =
    (chapter || keepLayout) && episode.data && series.data
      ? ({ episode: episode.data, series: series.data } satisfies EpisodeContext)
      : null;

  return {
    ...environment,
    panel,
    t,
    navigate,
    seriesId,
    params,
    setParams,
    ref,
    series,
    episodes,
    items,
    epId,
    episode,
    chapter,
    missingChapter,
    alternative,
    readAlternative,
    canExport,
    savedLayout,
    hasEmbeddedCaptions,
    exportLayout: native ? layout : nativeLayout(openings[look]),
    mode,
    layout,
    stage,
    look,
    templates,
    draft,
    setDraft,
    setPlatformOpen,
    info,
    setInfo,
    film,
    setFilm,
    view,
    reading,
    pages,
    currentSources,
    setSizes,
    sizes,
    current,
    cuePage,
    staged,
    stages,
    range,
    first,
    go,
    step,
    close,
    base,
    keep,
    togglePanel,
    setModeSaved,
    setExportLayout,
    setLookSaved,
    hasCaptions,
    visibleCaptions,
    native,
    list,
    drawerStage,
    nativeStage,
    templateStage,
    context,
    setScroller,
    captions,
  };
}

export type ReaderState = ReturnType<typeof useReaderController>;
