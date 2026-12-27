import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import type { SeriesCard } from '../../api/types';
import { Icon } from '../../app/icons';
import type { ContextGroup } from '../../components/ContextMenu';
import { toast, toastError, useToasts } from '../../components/toast';
import type { useBulkActions } from './BulkBar';
import { albumOrigin, missingOf, useResumeSeries, type ResumeReport } from './shelf';

type WorksActions = {
  books: SeriesCard[];
  generating: Set<string>;
  bulkActions: ReturnType<typeof useBulkActions>;
  setRenaming: (books: SeriesCard[]) => void;
  setExporting: (books: SeriesCard[]) => void;
  setCoverFor: (id: string) => void;
  setBulkMode: (on: boolean) => void;
  onExport: (id: string) => void;
  onReview: (report: ResumeReport) => void;
};

/** Album actions share the same target selection and explicit task submission. */
export function useWorksActions({
  books,
  generating,
  bulkActions,
  setRenaming,
  setExporting,
  setCoverFor,
  setBulkMode,
  onExport,
  onReview,
}: WorksActions) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const resumeSeries = useResumeSeries();
  const inFlight = useRef(new Set<string>());
  const [resuming, setResuming] = useState<string[]>([]);
  const resume = async (targets: SeriesCard[]) => {
    const busy = (b: SeriesCard) => generating.has(b.id!) || inFlight.current.has(b.id!);
    const todo = targets.filter((b) => missingOf(b) > 0 && !busy(b));
    if (!todo.length) {
      toast(t(targets.some(busy) ? 'classic.shelf.resumeBusy' : 'classic.shelf.resumeNone'));
      return;
    }
    const ids = todo.map((b) => b.id!);
    ids.forEach((id) => inFlight.current.add(id));
    setResuming((r) => [...r, ...ids]);
    try {
      const report = await resumeSeries(todo);
      if (report.reviews.length) {
        onReview(report);
        return;
      }
      const { queued, failures, pickChapter } = report;
      if (pickChapter && !queued && !failures.length) {
        toast(t('classic.shelf.resumePick'), {
          action: {
            label: t('ws.queue.candidates'),
            onClick: () => navigate('/workshop/assembly/' + encodeURIComponent(pickChapter)),
          },
        });
        return;
      }
      const target = failures[0]?.book ?? (todo.length === 1 ? todo[0] : undefined);
      const action =
        target?.status === 'archived'
          ? undefined
          : {
              label: t('classic.shelf.resumeReview'),
              onClick: () =>
                navigate(
                  '/workshop/assembly' + (target ? '?task=' + encodeURIComponent(target.id) : ''),
                ),
            };
      if (failures.length) {
        const { title, reason } = failures[0];
        useToasts
          .getState()
          .push(
            t('classic.shelf.resumeFailed', { queued, count: failures.length, title, reason }),
            'error',
            { action, duration: 10000 },
          );
      } else {
        toast(
          queued ? t('classic.shelf.resumed', { count: queued }) : t('classic.shelf.resumeNone'),
          { action },
        );
      }
    } catch (e) {
      toastError(e);
    } finally {
      ids.forEach((id) => inFlight.current.delete(id));
      setResuming((r) => r.filter((id) => !ids.includes(id)));
    }
  };
  /** Everyday album actions; export choices live in the export screen. */
  const shelfMenu = (ids: string[]): ContextGroup[] => {
    const targets = books.filter((b) => ids.includes(b.id!));
    const starredAll = bulkActions.allStarred(targets);
    if (targets.length > 1) {
      return [
        {
          heading: t('classic.shelf.forSelection', { count: targets.length }),
          items: [
            {
              label: t(starredAll ? 'classic.shelf.unstarMany' : 'classic.shelf.starMany'),
              icon: <Icon name="star" sm />,
              onSelect: () => bulkActions.star(targets),
            },
            {
              label: t('classic.shelf.renameMulti'),
              icon: <Icon name="edit" sm />,
              onSelect: () => setRenaming(targets),
            },
            {
              label: t('common.export'),
              icon: <Icon name="download" sm />,
              onSelect: () => setExporting(targets),
            },
            ...(targets.some((b) => missingOf(b) > 0)
              ? [
                  {
                    label: t('classic.shelf.resumeMenu'),
                    icon: <Icon name="refresh" sm />,
                    disabled: !targets.some(
                      (b) =>
                        missingOf(b) > 0 && !generating.has(b.id!) && !resuming.includes(b.id!),
                    ),
                    hint: t('classic.shelf.resumeMultiHint'),
                    onSelect: () => void resume(targets),
                  },
                ]
              : []),
          ],
        },
        {
          items: [
            {
              label: t('classic.shelf.clearSelection'),
              icon: <Icon name="close" sm />,
              shortcut: 'Esc',
              onSelect: () => setBulkMode(false),
            },
          ],
        },
        {
          items: [
            {
              label: t('classic.shelf.deleteMany'),
              icon: <Icon name="trash" sm />,
              danger: true,
              shortcut: 'Del',
              disabled: bulkActions.busy,
              onSelect: () => void bulkActions.remove(targets),
            },
          ],
        },
      ];
    }
    const one = targets[0];
    if (!one) return [];
    const id = one.id!,
      missing = missingOf(one),
      busy = generating.has(id);
    return [
      {
        items: [
          {
            label: starredAll ? t('classic.shelf.unstar') : t('classic.shelf.star'),
            icon: <Icon name="star" sm />,
            onSelect: () => bulkActions.star(targets),
          },
          {
            label: t('classic.shelf.renameMenu'),
            icon: <Icon name="edit" sm />,
            onSelect: () => setRenaming(targets),
          },
          ...(missing > 0
            ? [
                {
                  label: t('classic.shelf.resumeMenu'),
                  icon: <Icon name="refresh" sm />,
                  disabled: busy || resuming.includes(id),
                  hint: busy
                    ? t('classic.shelf.resumeBusy')
                    : t('classic.shelf.resumeHint', { count: missing }),
                  onSelect: () => void resume(targets),
                },
              ]
            : []),
          {
            label: t('classic.shelf.changeCover'),
            icon: <Icon name="image" sm />,
            onSelect: () => setCoverFor(id),
          },
        ],
      },
      {
        items: [
          {
            label: t('common.export'),
            icon: <Icon name="download" sm />,
            onSelect: () => onExport(id),
          },
        ],
      },
      {
        items: [
          {
            label: t('classic.shelf.deleteOne'),
            icon: <Icon name="trash" sm />,
            danger: true,
            shortcut: 'Del',
            disabled: bulkActions.busy,
            onSelect: () => void bulkActions.remove(targets),
          },
        ],
      },
    ];
  };
  /** Legacy ctx-title / subtitle: the album and its facts, or the size of the selection. */
  const menuHead = (ids: string[]) => {
    if (ids.length > 1)
      return {
        title: t('classic.shelf.selectedTitle', { count: ids.length }),
        subtitle: t('classic.shelf.multiSubtitle'),
      };
    const one = books.find((b) => b.id === ids[0]);
    if (!one) return {};
    const missing = missingOf(one);
    const cast = (one.bible?.characters ?? [])
      .map((c) => c.name)
      .filter(Boolean)
      .slice(0, 2)
      .join('、');
    return {
      title: one.title,
      subtitle: [
        t('classic.shelf.frames', { count: one.panel_count ?? 0 }),
        albumOrigin(one, t),
        cast,
        missing ? t('classic.shelf.missingShort', { count: missing }) : t('classic.shelf.ready'),
      ]
        .filter(Boolean)
        .join(' · '),
    };
  };

  return { resuming, resume, shelfMenu, menuHead };
}
