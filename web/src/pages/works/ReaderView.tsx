import { Captions, Film } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { Outlet } from 'react-router-dom';
import { ApiError } from '../../api/client';
import { readingPanelUrl, readingStripUrl } from '../../api/production';
import { Icon } from '../../app/icons';
import { QueryError } from '../../app/errors';
import { rememberOpenedBook } from '../../app/onboarding';
import { useWallpaperOcclusion } from '../../app/wallpaperOcclusion';
import { dialogDismissal } from '../../components/topLayer';
import { SlicePreview, TemplatePreview } from './presentation';
import { PresentationDrawer } from './ExportDrawer';
import { READING_MODES } from './readingStage';
import { ReaderHeader } from './ReaderHeader';
import { ReaderImage } from './ReaderImage';
import type { ReaderState } from './readerController';

const NATIVE = 'mio-fit';

export function ReaderView({ reader }: { reader: ReaderState }) {
  useWallpaperOcclusion();
  const {
    t,
    navigate,
    seriesId,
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
    exportLayout,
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
    setModeSaved,
    setExportLayout,
    setLookSaved,
    hasCaptions,
    visibleCaptions,
    native,
    list,
    drawerStage,
    nativeStage,
    context,
    setScroller,
    captions,
    fullscreenHint,
    setFullscreenHint,
    panel,
  } = reader;
  const exporting = panel === 'export' && canExport;
  const covered = exporting && !reader.sideBySide;
  const [sliceHost, setSliceHost] = useState<HTMLDivElement | null>(null);
  const filmstrip = useRef<HTMLDivElement>(null);
  const openedBook = useRef<string | undefined>(undefined);
  const markOpened = () => {
    if (!seriesId || !chapter || !pages.length) return;
    if (openedBook.current === seriesId) return;
    openedBook.current = seriesId;
    rememberOpenedBook(seriesId);
  };
  const infoToggle = useRef<HTMLButtonElement>(null);
  const infoLabel = t(range > 1 ? 'reader.screenInfo' : 'reader.info');
  const infoOpen = nativeStage && info && visibleCaptions.length > 0;
  const filmOpen = (film || layout === 'gallery') && nativeStage;
  const previousPanel = useRef(panel);
  useLayoutEffect(() => {
    // Browser Back hides the drawer without calling closePanel. Some browsers
    // have already moved focus to the body by the time the layout updates.
    const from = previousPanel.current;
    previousPanel.current = panel;
    const active = document.activeElement;
    if (
      from === 'export' &&
      !panel &&
      (active === document.body || active?.closest('#presentation-drawer'))
    ) {
      ref.current
        ?.querySelector<HTMLButtonElement>('[aria-controls="presentation-drawer"]')
        ?.focus({ preventScroll: true });
    }
  }, [panel, ref]);
  const closePanel = () => navigate(`${base}${keep}`);
  useEffect(() => {
    if (!filmOpen) return;
    const strip = filmstrip.current;
    const active = strip?.querySelector<HTMLElement>('.active');
    if (!strip || !active) return;
    const outer = strip.getBoundingClientRect();
    const inner = active.getBoundingClientRect();
    if (inner.left < outer.left || inner.right > outer.right)
      strip.scrollLeft += (inner.left + inner.right - outer.left - outer.right) / 2;
  }, [current, filmOpen, pages.length]);
  const failed =
    [series, episodes, episode].find((query) => query.error) ??
    (panel !== 'layout' && reading.error ? reading : undefined);
  const errorNotice = failed && (
    <QueryError error={failed.error} onRetry={() => failed.refetch()} />
  );
  const layoutContext = panel === 'layout' ? context : null;
  const missingAlbum = series.error instanceof ApiError && series.error.status === 404;
  const loading =
    series.isLoading ||
    episodes.isLoading ||
    episode.isLoading ||
    (pages.length > 0 && reading.isPending);
  /** One page of the native stage; continuous mode anchors on the page itself. */
  const renderPage = (
    i: number,
    opts: { className?: string; style?: CSSProperties; anchor?: boolean },
  ) => {
    const p = pages[i];
    const size = sizes[p.id];
    const shape = size && size.w > size.h ? 'wide' : undefined;
    return (
      <article
        key={p.id}
        data-scroll-step={i}
        data-page-anchor={opts.anchor ? i : undefined}
        className={opts.className}
        style={
          opts.style ?? (size ? ({ '--native-w': `${size.w}px` } as CSSProperties) : undefined)
        }
        aria-label={opts.anchor ? t('reader.pageN', { n: i + 1 }) : undefined}
      >
        <div
          className="room-page"
          tabIndex={-1}
          data-shape={shape}
          data-page-cue={opts.anchor && cuePage === i ? '' : undefined}
        >
          <ReaderImage
            src={p.src}
            alt={p.title}
            label={t('reader.pageN', { n: i + 1 })}
            current={i >= first && i < first + range}
            staged={staged}
            width={size?.w}
            height={size?.h}
            style={opts.anchor && size ? { width: `min(100%, ${size.w}px)` } : undefined}
            data-shape={shape}
            loading={i > 2 ? 'lazy' : undefined}
            onReady={(image) => {
              const { naturalWidth: w, naturalHeight: h } = image;
              if (currentSources.current.get(p.id) !== p.src || !w || !h) return;
              markOpened();
              // A CSS URL on every stage would eagerly fetch even distant lazy pages.
              const screen = image.closest<HTMLElement>('.mio-reading-stage');
              if (screen?.dataset.pageAnchor === String(i))
                screen.style.setProperty('--mio-stage-backdrop', `url("${image.src}")`);
              if (size?.w === w && size.h === h) return;
              setSizes((m) =>
                m[p.src]?.w === w && m[p.src]?.h === h ? m : { ...m, [p.src]: { w, h } },
              );
            }}
          />
          <span className="room-page-number">{String(i + 1).padStart(2, '0')}</span>
        </div>
        {captions && p.displayCaption ? (
          <div className="scroll-caption">{p.displayCaption}</div>
        ) : null}
      </article>
    );
  };
  return (
    <dialog
      id="reader"
      ref={ref}
      className={`reader-dialog art-reader presentation-reader ${native ? '' : 'is-template'} ${
        exporting ? 'presentation-panel-open' : ''
      }`}
      aria-labelledby="reader-panel-label"
      data-mode={stage}
      data-reader-view={panel === 'layout' ? 'layout' : nativeStage ? 'native' : 'preview'}
      {...dialogDismissal(!!panel || infoOpen || (film && nativeStage), () => {
        if (panel) closePanel();
        else if (infoOpen) {
          setInfo(false);
          infoToggle.current?.focus();
        } else if (film && nativeStage) {
          setFilm(false);
          ref.current
            ?.querySelector<HTMLButtonElement>('[aria-controls="room-filmstrip"]')
            ?.focus();
        } else close();
      })}
    >
      <ReaderHeader reader={reader} />
      <section className="room-stage" inert={covered}>
        {missingAlbum ? (
          <div className="notice error query-error" role="alert">
            <span className="grow">{t('reader.albumMissing')}</span>
            <button type="button" className="btn sm" onClick={close}>
              {t('common.backToWorks')}
            </button>
          </div>
        ) : missingChapter ? (
          <div className="notice error query-error" role="alert">
            <span className="grow">{t('reader.chapterMissing')}</span>
            {alternative ? (
              <button type="button" className="btn sm" onClick={readAlternative}>
                {t('reader.readChapter', { title: alternative.title })}
              </button>
            ) : null}
            <button type="button" className="btn sm" onClick={close}>
              {t('common.backToWorks')}
            </button>
          </div>
        ) : layoutContext ? (
          <div className="room-canvas room-layout workspace-body">
            <Outlet key={layoutContext.episode.id} context={layoutContext} />
          </div>
        ) : errorNotice ? (
          errorNotice
        ) : drawerStage === 'platform' && chapter ? (
          <SlicePreview
            episodeId={chapter.id}
            preset={draft.preset}
            revision={chapter.revision}
            host={sliceHost}
          />
        ) : !native && epId && chapter ? (
          <div
            key={`${epId}|${look}`}
            className="room-canvas room-template"
            id="reader-canvas"
            onLoadCapture={markOpened}
          >
            <TemplatePreview
              episodeId={epId}
              templateId={look}
              layout={exportLayout}
              template={templates.data?.find((item) => item.id === look)}
              title={series.data?.title}
              lettered={savedLayout}
              draft={draft}
              revision={chapter.revision}
            />
          </div>
        ) : (
          <div
            className={`room-canvas ${staged ? 'mio-stage-root mio-stage-scroll' : ''}`}
            id="reader-canvas"
            ref={setScroller}
            data-reading-mode={stage}
            style={{ '--mio-stage-height': `${view.h}px` } as CSSProperties}
          >
            <div className={`room-scroll ${staged ? 'mio-stage-pages' : ''}`}>
              {loading ? (
                <p className="room-empty">{t('reader.loading')}</p>
              ) : savedLayout && stage === 'continuous' && reading.data && epId && pages.length ? (
                <div
                  className="reader-saved-strip"
                  tabIndex={-1}
                  style={{
                    maxWidth: reading.data.width,
                    aspectRatio: `${reading.data.width} / ${Math.max(1, reading.data.height)}`,
                  }}
                >
                  <ReaderImage
                    src={readingStripUrl(epId, reading.data.revision)}
                    alt={t('reader.savedStrip')}
                    label={t('reader.savedStrip')}
                    onReady={markOpened}
                    width={reading.data.width}
                    height={reading.data.height}
                  />
                  {pages.map((p, i) => {
                    const box = reading.data.panel_boxes[p.id];
                    const height = Math.max(1, reading.data.height);
                    const width = Math.max(1, reading.data.width);
                    const cue = box && cuePage === i;
                    return (
                      <span
                        key={p.id}
                        data-page-anchor={i}
                        data-page-cue={cue ? '' : undefined}
                        className="reader-strip-anchor"
                        aria-hidden="true"
                        style={{
                          top: `${(100 * (box?.[1] ?? 0)) / height}%`,
                          ...(cue && {
                            left: `${(100 * box[0]) / width}%`,
                            width: `${(100 * (box[2] - box[0])) / width}%`,
                            height: `${(100 * (box[3] - box[1])) / height}%`,
                          }),
                        }}
                      />
                    );
                  })}
                </div>
              ) : !pages.length ? (
                <p className="room-empty">{t('reader.empty')}</p>
              ) : staged ? (
                stages.map((stage) => (
                  <section
                    key={pages[stage.start].src}
                    className="mio-reading-stage"
                    data-count={stage.items.length}
                    data-page-anchor={stage.start}
                    aria-label={
                      stage.items.length > 1
                        ? t('reader.pagesN', { from: stage.start + 1, to: stage.start + 2 })
                        : t('reader.pageN', { n: stage.start + 1 })
                    }
                  >
                    {stage.items.map((item) =>
                      renderPage(item.index, {
                        className: 'mio-stage-item',
                        style: {
                          '--mio-image-width': `${item.w}px`,
                          '--mio-image-height': `${item.h}px`,
                        } as CSSProperties,
                      }),
                    )}
                  </section>
                ))
              ) : (
                pages.map((_, i) => renderPage(i, { anchor: true }))
              )}
              {savedLayout &&
              stage === 'continuous' &&
              captions &&
              pages.some((p) => p.displayCaption) ? (
                <div className="reader-strip-captions">
                  {pages
                    .filter((p) => p.displayCaption)
                    .map((p) => (
                      <div className="scroll-caption" key={p.id}>
                        <p>{p.displayCaption}</p>
                      </div>
                    ))}
                </div>
              ) : null}
            </div>
          </div>
        )}
        {hasCaptions && nativeStage ? (
          <aside
            key={pages[first]?.id}
            className="room-info"
            id="room-info"
            hidden={!infoOpen}
            aria-label={infoLabel}
          >
            {visibleCaptions.map((caption) => (
              <div key={caption.id}>
                <h3>{t('reader.pageN', { n: caption.number })}</h3>
                <p className="room-caption">{caption.text}</p>
              </div>
            ))}
          </aside>
        ) : null}
      </section>
      {layoutContext && errorNotice}
      <div
        ref={filmstrip}
        className="room-filmstrip"
        id="room-filmstrip"
        inert={covered}
        hidden={!filmOpen}
        aria-label={t('reader.film')}
        onWheel={(event) => {
          if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX))
            event.currentTarget.scrollLeft +=
              event.deltaY *
              (event.deltaMode === 1
                ? 16
                : event.deltaMode === 2
                  ? event.currentTarget.clientWidth
                  : 1);
        }}
      >
        {filmOpen &&
          pages.map((p, i) => (
            <button
              key={p.id}
              type="button"
              className={i === current ? 'active' : ''}
              aria-current={i === current ? 'page' : undefined}
              aria-label={t('reader.pageN', { n: i + 1 })}
              onClick={() => go(i)}
            >
              {reading.data && epId ? (
                <img
                  src={readingPanelUrl(epId, p.id, reading.data.revision, 256)}
                  alt=""
                  loading="lazy"
                />
              ) : null}
            </button>
          ))}
      </div>
      {fullscreenHint ? (
        <div id="reader-fullscreen-hint" className="reader-fullscreen-hint" role="status">
          <span>{t('reader.fullscreenHint')}</span>
          <button type="button" className="btn small" onClick={() => setFullscreenHint(false)}>
            {t('reader.gotIt')}
          </button>
        </div>
      ) : null}
      {nativeStage ? (
        <footer className="room-footer" inert={covered}>
          <span
            className="native-reading-controls"
            role="group"
            aria-label={t('reader.readMode')}
            hidden={layout !== 'webtoon'}
          >
            {READING_MODES.map((m) => (
              <button
                key={m}
                type="button"
                data-mode={m}
                aria-pressed={mode === m}
                onClick={() => setModeSaved(m)}
              >
                {t(`reader.mode.${m}`)}
              </button>
            ))}
          </span>
          <span className="spacer" />
          <div className="room-pagination">
            <button
              type="button"
              className="ibtn"
              title={t('reader.prev')}
              aria-label={t('reader.prev')}
              disabled={first <= 0}
              onClick={() => step(-1)}
            >
              <Icon name="up" />
            </button>
            <span className="page-label" id="page-position">
              {String(pages.length ? first + 1 : 0).padStart(2, '0')}
              {range > 1 ? `–${String(first + range).padStart(2, '0')}` : ''} /{' '}
              {String(pages.length).padStart(2, '0')}
            </span>
            <button
              type="button"
              className="ibtn"
              title={t('reader.next')}
              aria-label={t('reader.next')}
              disabled={first + range >= pages.length}
              onClick={() => step(1)}
            >
              <Icon name="down" />
            </button>
          </div>
          <span className="spacer" />
          <div className="room-tools">
            {layout !== 'gallery' ? (
              <button
                type="button"
                className="ibtn"
                title={t('reader.film')}
                aria-label={t('reader.film')}
                aria-pressed={film}
                aria-controls="room-filmstrip"
                onClick={() => setFilm(!film)}
              >
                <Film size={16} />
              </button>
            ) : null}
            {hasCaptions ? (
              <button
                ref={infoToggle}
                type="button"
                className="room-caption-toggle"
                title={visibleCaptions.length ? infoLabel : t('reader.noCaption')}
                aria-label={infoLabel}
                aria-pressed={infoOpen}
                disabled={!visibleCaptions.length}
                aria-controls="room-info"
                onClick={() => setInfo(!info)}
              >
                <Captions size={18} />
                <span>{infoLabel}</span>
              </button>
            ) : null}
          </div>
        </footer>
      ) : null}
      {!missingChapter && (
        <PresentationDrawer
          open={exporting}
          sliceHostRef={covered ? setSliceHost : undefined}
          onClose={closePanel}
          templates={list}
          infos={templates.data ?? []}
          loadingTemplates={templates.isFetching}
          templateError={templates.error}
          retryTemplates={templates.refetch}
          images={pages}
          editionOrders={series.data?.edition_orders}
          look={look}
          native={NATIVE}
          onLook={setLookSaved}
          draft={draft}
          onDraft={setDraft}
          layout={exportLayout}
          onLayout={setExportLayout}
          episodeId={chapter?.id}
          seriesId={seriesId}
          episodes={items}
          title={series.data?.title ?? ''}
          lettered={savedLayout}
          hasEmbeddedCaptions={hasEmbeddedCaptions}
          onPlatform={setPlatformOpen}
        />
      )}
    </dialog>
  );
}
