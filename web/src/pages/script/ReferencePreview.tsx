import { useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, assetUrl, data } from '../../api/client';
import { keys } from '../../api/keys';
import type { Episode, PromptPreview, Series } from '../../api/types';
import { toastError } from '../../components/toast';
import { Modal } from '../../components/ui';
import './bible-assist.css';

export function ReferenceCards({
  references,
  episode,
  series,
  compact = false,
}: {
  references: PromptPreview['references'];
  episode: Episode;
  series: Series;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const owners = new Map(
    [...series.bible.characters, ...series.bible.locations, ...series.bible.styles].map((item) => [
      item.id,
      item.name,
    ]),
  );
  if (references.some((ref) => ref.owner.startsWith('panel:'))) {
    [...episode.panels]
      .sort((a, b) => a.order - b.order)
      .forEach((panel, index) => {
        owners.set(`panel:${panel.id}`, t('script.referencePanel', { number: index + 1 }));
      });
  }
  return (
    <>
      <div className="small soft">{t('script.references', { count: references.length })}</div>
      <div className={compact ? 'ref-strip small' : 'bible-reference-list'}>
        {references.map((ref) => {
          const owner = owners.get(ref.owner) ?? ref.owner;
          const pending = !ref.asset_id || ref.asset_id.startsWith('__panel_ref:');
          const reason = pending
            ? t('script.referenceHint')
            : ref.owner.startsWith('panel:')
              ? t('board.adopted')
              : ref.reason;
          return (
            <figure
              key={ref.slot}
              className={compact ? 'ref-card mini' : 'bible-reference-card'}
              title={compact ? reason : undefined}
            >
              {pending ? (
                <span className="muted">{t('script.referencePending')}</span>
              ) : (
                <img
                  src={assetUrl(ref.asset_id, compact ? 160 : 320)}
                  alt={`${owner} · ${ref.role}`}
                />
              )}
              {compact ? (
                <figcaption className="muted">
                  #{ref.slot} {owner} · {ref.role}
                </figcaption>
              ) : (
                <figcaption>
                  <strong>
                    #{ref.slot} · {owner}
                  </strong>
                  <span>{ref.role}</span>
                  <p className="small muted">{reason}</p>
                </figcaption>
              )}
            </figure>
          );
        })}
      </div>
    </>
  );
}

/** Fetch only on request, after pending edits are saved; the server chooses the actual slots. */
export function ReferencePreview({
  episode,
  panelId,
  series,
  beforeOpen,
}: {
  episode: Episode;
  panelId: string;
  series: Series;
  beforeOpen: () => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [references, setReferences] = useState<PromptPreview['references'] | null>(null);
  const [busy, setBusy] = useState(false);
  const opening = useRef(false);
  const episodeId = episode.id!;
  const open = async () => {
    if (opening.current) return;
    opening.current = true;
    setBusy(true);
    try {
      await beforeOpen();
      const preview = await queryClient.fetchQuery({
        queryKey: keys.prompt(episodeId, panelId),
        staleTime: 0,
        queryFn: async () =>
          data(
            await api.GET('/api/episodes/{episode_id}/panels/{panel_id}/prompt', {
              params: { path: { episode_id: episodeId, panel_id: panelId } },
            }),
          ) as unknown as PromptPreview,
      });
      setReferences(preview.references);
    } catch (error) {
      toastError(error);
    } finally {
      opening.current = false;
      setBusy(false);
    }
  };
  return (
    <>
      <button type="button" className="btn sm ghost" disabled={busy} onClick={() => void open()}>
        {busy ? t('common.loading') : t('bibleAssist.references')}
      </button>
      {references ? (
        <Modal
          open
          onOpenChange={(open) => !open && setReferences(null)}
          title={t('bibleAssist.references')}
        >
          {references.length ? (
            <ReferenceCards references={references} episode={episode} series={series} />
          ) : (
            <p className="small muted">{t('bibleAssist.noReferences')}</p>
          )}
        </Modal>
      ) : null}
    </>
  );
}
