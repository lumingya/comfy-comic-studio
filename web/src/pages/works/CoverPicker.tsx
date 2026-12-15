import { Check, ImagePlus, RotateCcw } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { assetUrl, uploadAsset } from '../../api/client';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { useEpisode, usePatchSeries } from '../../api/series';
import type { Episode, SeriesCard } from '../../api/types';
import { QueryError } from '../../app/errors';
import { toast, toastError } from '../../components/toast';
import { Empty, FilePick, Modal, Select } from '../../components/ui';

export interface CoverChoice {
  asset_id: string;
  adopted: boolean;
  label: string;
}

/**
 * Every usable image of a series, in reading order: base-variant, not rejected, on a panel
 * that still exists.  The first entry is what the automatic cover falls back to.
 */
export function coverChoices(episodes: Episode[]): CoverChoice[] {
  const out: CoverChoice[] = [];
  const seen = new Set<string>();
  for (const ep of episodes) {
    const panels = new Map((ep.panels ?? []).map((p) => [p.id!, p]));
    const takes = (ep.takes ?? [])
      .filter((t) => !t.variant_id && t.status !== 'rejected' && panels.has(t.panel_id))
      .sort(
        (a, b) =>
          (panels.get(a.panel_id)!.order ?? 0) - (panels.get(b.panel_id)!.order ?? 0) ||
          (a.created_at ?? '').localeCompare(b.created_at ?? ''),
      );
    for (const t of takes) {
      if (seen.has(t.asset_id)) continue;
      seen.add(t.asset_id);
      const panel = panels.get(t.panel_id)!;
      out.push({
        asset_id: t.asset_id,
        adopted: t.status === 'adopted',
        label: `${ep.title} · #${(panel.order ?? 0) + 1}`,
      });
    }
  }
  return out;
}

export function CoverPicker(props: {
  series: SeriesCard;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { series } = props;
  const manual = series.cover_auto === false;
  const episodes = useEpisodeDirectory(props.open ? series.id : undefined);
  const [selected, setSelected] = useState('');
  const chapters = useMemo(
    () => (episodes.data ?? []).filter((item) => item.cover_asset_id !== null),
    [episodes.data],
  );
  const chapterId =
    chapters.length === 1 ? chapters[0].id : chapters.find((e) => e.id === selected)?.id;
  const chapter = useEpisode(props.open ? chapterId : undefined);
  const moved =
    !!chapterId &&
    !!chapter.data &&
    (chapter.data.series_id !== series.id || chapter.data.id !== chapterId);
  const found = useMemo(() => {
    if (chapterId) return chapter.data && !moved ? coverChoices([chapter.data]) : [];
    // One choice per asset in reading order. Only the active chapter needs a full document.
    const seen = new Set<string>();
    return chapters.flatMap((item) => {
      const image = item.cover_asset_id;
      if (!image || seen.has(image)) return [];
      seen.add(image);
      return [{ asset_id: image, label: item.title, adopted: item.adopted_count > 0 }];
    });
  }, [chapters, chapterId, chapter.data, moved]);
  // An uploaded (or no longer listed) chosen cover still shows up first.
  const choices =
    series.cover_asset_id &&
    series.cover_auto === false &&
    !found.some((c) => c.asset_id === series.cover_asset_id)
      ? [{ asset_id: series.cover_asset_id, adopted: false, label: series.title }, ...found]
      : found;
  const loading = episodes.isLoading || chapter.isLoading;
  const failed = episodes.error ? episodes : chapter.error ? chapter : null;
  const patch = usePatchSeries(series.id!);
  const [uploading, setUploading] = useState(false);

  const choose = (cover: string | null) =>
    patch.mutate(
      { cover_asset_id: cover },
      {
        onSuccess: () => {
          toast(t('classic.shelf.coverSet'));
          props.onOpenChange(false);
        },
        onError: toastError,
      },
    );
  const upload = async (file: File) => {
    setUploading(true);
    try {
      choose((await uploadAsset(file, file.name)).id);
    } catch (error) {
      toastError(error);
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal
      open={props.open}
      onOpenChange={props.onOpenChange}
      size="lg"
      title={`${t('classic.shelf.changeCover')} · ${series.title}`}
      description={t('classic.shelf.coverHint')}
      footer={
        <>
          {manual ? (
            <button
              type="button"
              className="btn"
              disabled={uploading || patch.isPending}
              onClick={() => choose(null)}
            >
              <RotateCcw size={14} /> {t('classic.shelf.coverAuto')}
            </button>
          ) : (
            <span className="cover-picker-state">
              <i className="dot" /> {t('classic.shelf.coverIsAuto')}
            </span>
          )}
          <FilePick accept="image/*" onFile={upload} disabled={uploading || patch.isPending}>
            <ImagePlus size={15} /> {t('classic.shelf.coverUpload')}
          </FilePick>
        </>
      }
    >
      {chapters.length > 1 ? (
        <div className="cover-chapter">
          <Select
            aria-label={t('classic.shelf.coverChapter')}
            value={chapterId ?? ''}
            onChange={setSelected}
            disabled={uploading || patch.isPending}
            options={[
              { value: '', label: t('classic.shelf.coverOverview') },
              ...chapters.map((item) => ({ value: item.id, label: item.title })),
            ]}
          />
          {!loading && !failed && !moved ? (
            <span className="muted" role="status">
              {t('classic.shelf.coverCount', { count: choices.length })}
            </span>
          ) : null}
        </div>
      ) : null}
      {failed ? (
        <QueryError error={failed.error} onRetry={() => failed.refetch()} />
      ) : moved ? (
        <QueryError
          error={new Error(t('reader.chapterMissing'))}
          onRetry={() => Promise.all([episodes.refetch(), chapter.refetch()])}
        />
      ) : loading ? (
        <div className="cover-picker">
          {Array.from({ length: 6 }, (_, i) => (
            <div key={i} className="skeleton cover-choice" />
          ))}
        </div>
      ) : choices.length ? (
        <div
          key={chapterId ?? ''}
          className="cover-picker"
          role="listbox"
          aria-label={t('classic.shelf.changeCover')}
        >
          {choices.map((c) => {
            const current = c.asset_id === series.cover_asset_id;
            return (
              <button
                key={c.asset_id}
                type="button"
                role="option"
                aria-selected={current}
                className={`cover-choice ${current ? 'is-current' : ''}`}
                title={c.label}
                disabled={uploading || patch.isPending}
                onClick={() => choose(c.asset_id)}
              >
                <img src={assetUrl(c.asset_id, 320)} alt={c.label} loading="lazy" />
                {!chapterId && chapters.length > 1 ? (
                  <span aria-hidden="true" className="cover-chapter-label">
                    {c.label}
                  </span>
                ) : null}
                {current ? (
                  <span className="cover-choice-mark">
                    <Check size={12} /> {t('classic.shelf.coverCurrent')}
                  </span>
                ) : c.adopted ? (
                  <span className="cover-choice-tag">{t('classic.shelf.adopted')}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : (
        <Empty
          compact
          title={t(chapterId ? 'classic.shelf.coverChapterEmpty' : 'classic.shelf.coverEmpty')}
        />
      )}
    </Modal>
  );
}
