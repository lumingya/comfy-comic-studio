import { Icon } from '../../app/icons';
import { Select } from '../../components/ui';
import type { ReaderState } from './readerController';

export function ReaderHeader({ reader }: { reader: ReaderState & { panel: string } }) {
  const {
    t,
    close,
    series,
    items,
    epId,
    setPage,
    params,
    setParams,
    fullscreen,
    toggleFullscreen,
    panel,
    togglePanel,
  } = reader;
  return (
    <header className="room-head">
      <button
        type="button"
        className="ibtn"
        title={t('reader.close')}
        aria-label={t('reader.close')}
        onClick={close}
      >
        <Icon name="close" />
      </button>
      <span className="room-title grow" id="reader-panel-label">
        <span id="reader-title" title={series.data?.title}>
          {series.data?.title ?? 'Mio'}
        </span>
        {items.length > 1 && epId ? (
          <Select
            className="room-episode"
            aria-label={t('reader.episode')}
            value={epId ?? ''}
            options={items.map((e) => ({ value: e.id!, label: e.title }))}
            onChange={(id) => {
              setPage(0);
              const next = new URLSearchParams(params);
              next.set('ep', id);
              setParams(next, { replace: true });
            }}
          />
        ) : null}
      </span>
      <button
        type="button"
        className="ibtn"
        title={fullscreen ? t('reader.fullscreenExit') : t('reader.fullscreen')}
        aria-label={fullscreen ? t('reader.fullscreenExit') : t('reader.fullscreen')}
        aria-pressed={fullscreen}
        onClick={() => void toggleFullscreen()}
      >
        <Icon name="expand" />
      </button>
      <button
        type="button"
        className="btn room-export"
        aria-label={t('reader.export')}
        title={t('reader.export')}
        aria-expanded={panel === 'export'}
        aria-controls="presentation-drawer"
        disabled={!reader.canExport}
        onClick={() => togglePanel('export')}
      >
        <Icon name="download" sm />
        <span>{t('reader.export')}</span>
      </button>
      <button
        type="button"
        className="btn"
        aria-label={t('reader.layout')}
        title={t('reader.layout')}
        aria-pressed={panel === 'layout'}
        disabled={!reader.context}
        onClick={() => togglePanel('layout')}
      >
        <Icon name="grid" sm />
        <span>{t('reader.layout')}</span>
      </button>
    </header>
  );
}
