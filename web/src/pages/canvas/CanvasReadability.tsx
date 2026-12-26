import { useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, ChevronRight, Copy, RefreshCw, TriangleAlert } from 'lucide-react';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStripReport } from '../../api/canvas';
import { keys } from '../../api/keys';
import type { Panel, Strip, StripReport } from '../../api/types';
import { copyText } from '../../app/clipboard';
import { toast, toastError } from '../../components/toast';
import { Modal } from '../../components/ui';
import type { CanvasSelection } from './canvasTools';

type Target = NonNullable<CanvasSelection>;
type Locate = (target: Target, box: readonly number[]) => void;
type Canvas = { strip: Strip; panels: Panel[]; onLocate: Locate };
type Issue =
  | { kind: 'missing'; panel: string; text: string }
  | { kind: 'face_hits'; ids: string[]; ratio: number }
  | { kind: 'overlaps' | 'order' | 'outside' | 'cut'; ids: string[] };

const PAGE = 25;

// A stack of overlapping text can produce many pairs. Only build rows the user asked to see.
function issues(report: StripReport, limit: number) {
  const rows: Issue[] = [];
  for (const { panel_id, text } of report.missing) {
    rows.push({ kind: 'missing', panel: panel_id, text });
    if (rows.length === limit) return rows;
  }
  for (const { layer_id, ratio } of report.face_hits) {
    rows.push({ kind: 'face_hits', ids: [layer_id], ratio });
    if (rows.length === limit) return rows;
  }
  for (const kind of ['overlaps', 'order', 'outside', 'cut'] as const) {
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
  report,
  onLocate,
  onReload,
}: Canvas & {
  report: StripReport;
  onReload: () => void;
}) {
  const { t } = useTranslation();
  const [limit, setLimit] = useState(PAGE);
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
          <div className="row">
            <strong className="grow">{t(`canvas.problems.${issue.kind}`)}</strong>
            {issue.kind === 'missing' ? (
              <button
                className="btn sm ghost"
                onClick={() =>
                  void copyText(issue.text).then(() => toast(t('common.copied')), toastError)
                }
              >
                <Copy size={14} /> {t('common.copy')}
              </button>
            ) : null}
          </div>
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

export function ReadabilityBadge(props: Canvas & { episodeId: string; bust: string }) {
  const { t } = useTranslation();
  const q = useStripReport(props.episodeId, props.bust);
  const client = useQueryClient();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pending = useRef<Parameters<Locate> | null>(null);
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
          const location = pending.current;
          pending.current = null;
          if (location) props.onLocate(...location);
          else trigger.current?.focus({ preventScroll: true });
        }}
      >
        <IssueList
          strip={props.strip}
          panels={props.panels}
          report={r}
          onLocate={(...location) => {
            pending.current = location;
            setOpen(false);
          }}
          onReload={() => {
            void client.invalidateQueries({ queryKey: keys.episode(props.episodeId) });
            void q.refetch();
          }}
        />
      </Modal>
    </>
  );
}
