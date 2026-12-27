import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, Copy, Plus, RefreshCw, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStripReport } from '../../api/canvas';
import { ApiError } from '../../api/client';
import { keys } from '../../api/keys';
import type { Panel, Strip, StripReport } from '../../api/types';
import { copyText } from '../../app/clipboard';
import { toast, toastError } from '../../components/toast';
import { Modal } from '../../components/ui';
import { useRestoreLine, type RestoredLine } from './canvasAssist';
import type { CanvasSelection } from './canvasTools';

type Target = NonNullable<CanvasSelection>;
type Locate = (target: Target, box: readonly number[]) => void;
type Canvas = {
  strip: Strip;
  panels: Panel[];
  onLocate: Locate;
  episodeId: string;
  revision: number;
  onRestore: (preview: RestoredLine) => void;
};
type Issue =
  | { kind: 'missing'; panel: string; text: string; occurrence: number }
  | { kind: 'face_hits'; ids: string[]; ratio: number }
  | { kind: 'overlaps' | 'order' | 'outside' | 'text_overflow' | 'cut'; ids: string[] };

const PAGE = 25;

// A stack of overlapping text can produce many pairs. Only build rows the user asked to see.
function issues(report: StripReport, limit: number) {
  const rows: Issue[] = [];
  const counts = new Map<string, number>();
  for (const { panel_id, text } of report.missing) {
    const key = JSON.stringify([panel_id, text]);
    const occurrence = counts.get(key) ?? 0;
    counts.set(key, occurrence + 1);
    rows.push({ kind: 'missing', panel: panel_id, text, occurrence });
    if (rows.length === limit) return rows;
  }
  for (const { layer_id, ratio } of report.face_hits) {
    rows.push({ kind: 'face_hits', ids: [layer_id], ratio });
    if (rows.length === limit) return rows;
  }
  for (const kind of ['overlaps', 'order', 'outside', 'text_overflow', 'cut'] as const) {
    for (const entry of report[kind]) {
      rows.push({ kind, ids: typeof entry === 'string' ? [entry] : entry });
      if (rows.length === limit) return rows;
    }
  }
  return rows;
}

function IssueList({
  strip,
  panels,
  episodeId,
  revision,
  onRestore,
  report,
  onLocate,
  onReload,
}: Canvas & {
  report: StripReport;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(PAGE);
  const restore = useRestoreLine(episodeId);
  const numbers = new Map(panels.map((p, i) => [p.id, i + 1]));
  const layers = new Map(strip.lettering.map((layer, i) => [layer.id, { layer, n: i + 1 }]));
  const jump = (target: Target, text?: string) => {
    const item = target.type === 'letter' ? layers.get(target.id) : undefined;
    const box = target.type === 'letter' ? item?.layer.box : strip.panel_boxes[target.id];
    if (!box)
      return (
        <button className="btn sm" key={target.id} onClick={onReload}>
          <RefreshCw size={14} /> {t('canvas.refreshIssue')}
        </button>
      );
    const [l, top, r, b] = box;
    const panel =
      target.type === 'panel'
        ? target.id
        : (item?.layer.panel_id ??
          panels.find(({ id }) => {
            const p = strip.panel_boxes[id];
            return (
              p &&
              p[0] <= (l + r) / 2 &&
              p[2] >= (l + r) / 2 &&
              p[1] <= (top + b) / 2 &&
              p[3] >= (top + b) / 2
            );
          })?.id);
    const n = panel && numbers.get(panel);
    const location = [
      n && t('canvas.atPanel', { n }),
      item && t('canvas.reviewLayer', { n: item.n }),
    ]
      .filter(Boolean)
      .join(' · ');
    return (
      <button
        className="btn strip-issue-jump"
        key={target.id}
        onClick={() => onLocate(target, box)}
      >
        <span>
          <span className="small soft">{location}</span>
          <span>{text ?? item?.layer.text}</span>
        </span>
        <ChevronRight size={16} aria-hidden />
      </button>
    );
  };
  return (
    <div className="strip-issues">
      {issues(report, limit).map((issue, i) => (
        <section key={i}>
          <div className="row strip-issue-head">
            <strong className="grow">{t(`canvas.problems.${issue.kind}`)}</strong>
            {issue.kind === 'missing' ? (
              <>
                <button
                  className="btn sm ghost"
                  onClick={() =>
                    void copyText(issue.text).then(() => toast(t('common.copied')), toastError)
                  }
                >
                  <Copy size={14} /> {t('common.copy')}
                </button>
                {strip.panel_boxes[issue.panel] ? (
                  <button
                    className="btn sm"
                    disabled={restore.isPending}
                    onClick={() =>
                      restore.mutate(
                        {
                          base_revision: revision,
                          panel_id: issue.panel,
                          text: issue.text,
                          occurrence: issue.occurrence,
                        },
                        { onSuccess: onRestore },
                      )
                    }
                  >
                    <Plus size={14} /> {t('canvas.restoreLine')}
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
          {issue.kind === 'missing' &&
          restore.variables?.panel_id === issue.panel &&
          restore.variables.text === issue.text &&
          restore.variables.occurrence === issue.occurrence ? (
            restore.isPending ? (
              <span role="status" className="small">
                {t('canvas.placingLine')}
              </span>
            ) : restore.isError ? (
              <div role="alert" className="small">
                {restore.error instanceof ApiError && restore.error.status === 409 ? (
                  <button
                    className="btn sm"
                    onClick={() => {
                      restore.reset();
                      onReload();
                    }}
                  >
                    <RefreshCw size={14} /> {t('canvas.refreshIssue')}
                  </button>
                ) : (
                  t('canvas.restoreFailed')
                )}
              </div>
            ) : null
          ) : null}
          <div className="small soft">
            {t(`canvas.issueHint.${issue.kind}`, {
              percent: issue.kind === 'face_hits' ? Math.round(issue.ratio * 1000) / 10 : undefined,
            })}
          </div>
          {issue.kind === 'missing'
            ? jump({ type: 'panel', id: issue.panel }, issue.text)
            : issue.ids.map((id) => jump({ type: 'letter', id }))}
        </section>
      ))}
      {report.problems > limit ? (
        <button className="btn" onClick={() => setLimit(limit + PAGE)}>
          {t('canvas.moreIssues', { count: Math.min(PAGE, report.problems - limit) })}
        </button>
      ) : null}
    </div>
  );
}

export function ReadabilityBadge(props: Canvas & { seriesId: string; seriesRevision: number }) {
  const { t } = useTranslation();
  const q = useStripReport(props.episodeId, `${props.revision}:${props.seriesRevision}`);
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef<(() => void) | null>(null);
  const r = q.data;
  if (q.isError)
    return (
      <button
        className="btn sm ghost"
        onClick={() => void q.refetch()}
        disabled={q.isFetching}
        aria-label={t('canvas.reportRetry')}
        title={t('canvas.reportRetry')}
      >
        <RefreshCw size={14} /> {t('common.retry')}
      </button>
    );
  if (!r) return <span className="small soft">{t('canvas.checking')}</span>;
  if (!r.problems)
    return (
      <span className="chip ok" title={t('canvas.readableHint')}>
        <CheckCircle2 size={13} /> {t('canvas.readable')}
      </span>
    );
  const title = t('canvas.problemsN', { count: r.problems });
  return (
    <>
      <button
        className="btn sm strip-issue-trigger"
        ref={trigger}
        aria-haspopup="dialog"
        title={title}
        aria-label={title}
        onClick={() => setOpen(true)}
      >
        <TriangleAlert size={14} /> {t('canvas.issueCount', { count: r.problems })}
        <ChevronRight size={14} aria-hidden />
      </button>
      <Modal
        open={open}
        onOpenChange={setOpen}
        title={title}
        description={t('canvas.reportInfo', { panels: r.panels, layers: r.layers })}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const action = pending.current;
          pending.current = null;
          if (action) action();
          else trigger.current?.focus({ preventScroll: true });
        }}
      >
        <IssueList
          key={`${props.revision}:${props.seriesRevision}`}
          episodeId={props.episodeId}
          revision={props.revision}
          strip={props.strip}
          panels={props.panels}
          report={r}
          onLocate={(...location) => {
            pending.current = () => props.onLocate(...location);
            setOpen(false);
          }}
          onRestore={(preview) => {
            pending.current = () => props.onRestore(preview);
            setOpen(false);
          }}
          onReload={() => {
            void client.invalidateQueries({ queryKey: keys.episode(props.episodeId) });
            void client.invalidateQueries({ queryKey: keys.series(props.seriesId) });
            void q.refetch();
          }}
        />
      </Modal>
    </>
  );
}
