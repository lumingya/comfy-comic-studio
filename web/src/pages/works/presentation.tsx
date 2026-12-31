import { useQuery } from '@tanstack/react-query';
import type { TFunction } from 'i18next';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { raw } from '../../api/client';
import type { AlbumInitialView, AlbumPresentation } from '../../api/open';
import { useSettings } from '../../api/system';
import { useExportPresets } from '../../api/production';
import { browserStorage } from '../../app/browserStorage';
import { limitTitle } from '../../app/format';
import { exportControls, initialView } from './edition';
import type { NativeLayout } from './readingStage';
import { AlbumPreviewFrame } from './AlbumPreviewFrame';
import { PreviewProblem } from './PreviewProblem';
import type { Format } from './exportTypes';

export type Profile = 'auto' | 'clean' | 'publish' | 'archive';
export const PROFILES: Profile[] = ['auto', 'clean', 'publish', 'archive'];
// A PDF renders pages, while a ZIP stores individual files. Only HTML has a size budget.
export function deliveryProfile(format: Format, profile: Profile): Profile {
  if (format === 'pdf') return profile === 'publish' ? 'publish' : 'auto';
  if (format === 'zip' && profile === 'clean') return 'auto';
  return profile;
}

export function deliveryLabel(
  t: TFunction,
  action: string,
  format: Format,
  settings: Pick<ExportDraft, 'profile' | 'includeSourceData'>,
  edition: boolean,
) {
  const source = format === 'html' && settings.includeSourceData;
  if (settings.profile === 'archive' && (format === 'html' || (format === 'zip' && !edition))) {
    return t(source ? 'exportUi.archiveWithSource' : 'exportUi.archiveImages', { action });
  }
  return source ? t('exportUi.withSource', { action }) : action;
}

export function reusableProfile(profile: Profile): Profile {
  return PROFILES.includes(profile) && profile !== 'archive' ? profile : 'auto';
}
export type Quality = 'lossless' | 'q95' | 'q90' | 'q80';
export const QUALITIES: Record<Quality, number> = { lossless: 0, q95: 95, q90: 90, q80: 80 };

export interface ExportDraft {
  themeColor: string; // '' = the template's own accent
  border: number;
  signature: string;
  captions: boolean;
  deduplicateCaptions: boolean;
  prompts: boolean;
  /** Sensitive backup data: only the current export dialog can opt in. */
  includeSourceData?: boolean;
  profile: Profile;
  preset: string;
  quality: Quality;
}

const DRAFT_KEY = 'mio.reader.export';
const DEFAULT_DRAFT: ExportDraft = {
  themeColor: '',
  border: 0,
  signature: '',
  captions: true,
  deduplicateCaptions: true,
  prompts: false,
  includeSourceData: false,
  profile: 'auto',
  preset: 'webtoon',
  quality: 'q90',
};

type StoredDraft = Omit<ExportDraft, 'signature'> & { signature: string | null };

/**
 * The export draft, remembered across sessions like the legacy studioUI.exportDraft — except
 * the signature: like legacy it starts from 设置 → 工作室's default album signature every time
 * the reader opens, and an edit only lasts for this visit.
 */
export function useExportDraft(): [ExportDraft, (patch: Partial<ExportDraft>) => void] {
  const fallback = useSettings().data?.signature ?? '';
  const [draft, setDraft] = useState<StoredDraft>(() => {
    try {
      const { captionPreference, ...stored } = JSON.parse(
        browserStorage.getItem(DRAFT_KEY) || '{}',
      );
      // An explicit opt-in previously meant repeating locally typeset lines.
      // Keep it on first read, then remember visibility and repetition independently.
      return {
        ...DEFAULT_DRAFT,
        ...stored,
        ...(typeof captionPreference === 'boolean'
          ? {
              captions: captionPreference,
              deduplicateCaptions: !captionPreference,
            }
          : {}),
        signature: null,
        includeSourceData: false,
        profile: reusableProfile(stored.profile),
      };
    } catch {
      return { ...DEFAULT_DRAFT, signature: null };
    }
  });
  const update = (patch: Partial<ExportDraft>) =>
    setDraft((d) => {
      const next = { ...d, ...patch };
      const { signature: _signature, includeSourceData: _sourceData, ...kept } = next;
      browserStorage.setItem(
        DRAFT_KEY,
        JSON.stringify({ ...kept, profile: reusableProfile(next.profile) }),
      );
      return next;
    });
  return [{ ...draft, signature: draft.signature ?? fallback }, update];
}

/** `value` after it stopped changing for `ms`; compared by content, so literals don't loop. */
function useDebounced<T>(value: T, ms = 350): T {
  const key = JSON.stringify(value);
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setV(JSON.parse(key) as T), ms);
    return () => clearTimeout(id);
  }, [key, ms]);
  return v;
}

/** Body shared by the preview and the real HTML export. */
export function albumBody(
  p: {
    episodeId: string;
    templateId: string;
    lettered: boolean;
    template?: AlbumPresentation;
    layout?: NativeLayout;
    title?: string;
  },
  d: ExportDraft,
) {
  const controls = exportControls(p.template);
  return {
    episode_ids: [p.episodeId],
    template_id: p.templateId,
    lettered: p.template?.edition ? true : p.lettered,
    show_captions: controls.captions && d.captions,
    deduplicate_captions: d.deduplicateCaptions,
    show_prompts: controls.prompts && d.prompts,
    include_source_data: d.includeSourceData === true,
    ...(controls.initial_view ? { initial_view: initialView(p.layout) } : {}),
    ...(p.template?.edition || p.template?.reader
      ? { title: p.title && limitTitle(p.title, 120) }
      : {}),
    ...(controls.theme_color ? { theme_color: d.themeColor } : {}),
    ...(controls.border ? { border: d.border } : {}),
    ...(controls.signature ? { signature: d.signature } : {}),
  };
}

/**
 * The album rendered with a legacy HTML template (POST /api/export/album), shown in an iframe.
 *
 * `revision` is the episode's: every adopted take (a finished job item, 采用, 重跑) bumps it, so the
 * preview re-renders with the new image instead of serving a stale copy — and then goes back to
 * the scroll position / spread the reader was at.
 */
export function TemplatePreview(props: {
  episodeId: string;
  templateId: string;
  template?: AlbumPresentation;
  layout?: NativeLayout;
  title?: string;
  lettered: boolean;
  draft: ExportDraft;
  revision?: number;
}) {
  const { t } = useTranslation();
  const request = useDebounced(
    {
      body: {
        ...albumBody(props, props.draft),
        include_source_data: false,
        image_profile: 'preview',
        max_width: 1400,
      },
      revision: props.revision ?? 0,
      edition: props.template?.edition,
    },
    300,
  );
  const q = useQuery<{
    html: string;
    initialView?: AlbumInitialView;
    episodeId: string;
    templateId: string;
  }>({
    queryKey: ['album-preview', request.body, request.revision, request.edition],
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    retry: false,
    placeholderData: (previous) => previous,
    queryFn: async ({ signal }) => {
      const response = await raw('/api/export/album', {
        method: 'POST',
        signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.body),
      });
      // A placeholder must keep its own position key until the new document is ready.
      return {
        html: await response.text(),
        initialView: request.body.initial_view,
        episodeId: request.body.episode_ids[0],
        templateId: request.body.template_id,
      };
    },
  });
  // Reserve space only for actionable loading/error feedback, not a permanent success banner.
  const stage = useRef<HTMLDivElement>(null);
  const status =
    q.error || q.isPaused ? (
      <PreviewProblem query={q} focusTarget={stage} />
    ) : !q.data ? (
      q.isFetching ? (
        t('reader.previewLoading')
      ) : (
        ''
      )
    ) : q.isFetching ? (
      t('reader.previewUpdating')
    ) : (
      ''
    );
  return (
    <div className="presentation-preview-wrap" ref={stage} tabIndex={-1}>
      {status ? (
        <div id="presentation-preview-status" role={q.error ? 'alert' : 'status'}>
          {status}
        </div>
      ) : null}
      {q.data ? (
        <AlbumPreviewFrame
          kind="reader"
          episodeId={q.data.episodeId}
          templateId={q.data.templateId}
          title={t('reader.previewTitle')}
          srcDoc={q.data.html}
          initialView={q.data.initialView}
        />
      ) : null}
    </div>
  );
}

interface SlicePlan {
  preset: string;
  width: number;
  height: number;
  heights: number[];
  format: string;
}

/** Stage scale of the slice preview: one scale for every preset, so widths and heights compare. */
const SCALE = 0.55;

/** Where the platform preset cuts the strip: every slice as its own sheet, to scale. */
export function SlicePreview(props: {
  episodeId: string;
  preset: string;
  host: HTMLDivElement | null;
  /** The episode revision: new images re-plan the cuts and reload the strip. */
  revision?: number;
}) {
  const { t } = useTranslation();
  const presets = useExportPresets();
  const plan = useQuery({
    queryKey: ['slice-plan', props.episodeId, props.preset, props.revision ?? 0],
    retry: false,
    queryFn: async () =>
      (
        await raw(
          `/api/episodes/${props.episodeId}/slices?preset=${encodeURIComponent(props.preset)}`,
        )
      ).json() as Promise<SlicePlan>,
  });
  const p = plan.data;
  const stage = useRef<HTMLDivElement>(null);
  const retryFocused = useRef(false);
  useLayoutEffect(() => {
    // Moving into or out of the drawer replaces the button's DOM node.
    if (retryFocused.current && document.activeElement === document.body) {
      stage.current?.querySelector<HTMLButtonElement>('.preview-retry')?.focus();
    }
  }, [props.host]);
  const label = presets.data?.find((x) => x.id === props.preset)?.label ?? props.preset;
  const src = p
    ? `/api/episodes/${props.episodeId}/strip.png?width=${p.width}&rev=${props.revision ?? 0}`
    : '';
  let top = 0;
  const content = (
    <div
      className={props.host ? 'slice-preview' : 'room-canvas slice-preview'}
      id="reader-canvas"
      ref={stage}
      tabIndex={-1}
      onFocus={(event) => {
        retryFocused.current = event.target.matches('.preview-retry');
      }}
      onBlur={(event) => {
        if (event.relatedTarget || event.currentTarget.isConnected) retryFocused.current = false;
      }}
    >
      {plan.error || plan.isPaused ? (
        <div id="presentation-preview-status" role={plan.error ? 'alert' : 'status'}>
          <PreviewProblem query={plan} focusTarget={stage} />
        </div>
      ) : !p ? (
        <div id="presentation-preview-status" role="status">
          {t('reader.platform.loading')}
        </div>
      ) : (
        <>
          <p className="slice-preview-head">
            <strong>{t('reader.platform.previewTitle')}</strong>
            {t('reader.platform.previewInfo', {
              preset: label,
              width: p.width,
              count: p.heights.length,
            })}
          </p>
          <div className="slice-preview-list">
            {p.heights.map((h, i) => {
              const y = top;
              top += h;
              return (
                <figure
                  key={`${p.preset}-${i}`}
                  className="slice-preview-item"
                  style={{ width: p.width * SCALE }}
                >
                  <figcaption>{t('reader.platform.sliceN', { n: i + 1, height: h })}</figcaption>
                  <div className="slice-preview-crop" style={{ aspectRatio: `${p.width} / ${h}` }}>
                    <img
                      src={src}
                      alt=""
                      style={{ width: '100%', top: `-${(y / h) * 100}%` }}
                      draggable={false}
                    />
                  </div>
                </figure>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
  // Keep the same plan and request when the drawer changes columns on rotation.
  return props.host ? createPortal(content, props.host) : content;
}

function sizeText(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB'];
  let size = bytes;
  let i = 0;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return `${i ? size.toFixed(1) : size} ${units[i]}`;
}

/** Legacy exportImageSummary: what 图片处理 did, from the X-Mio-Export header. */
export function useReport(onlyProfile?: Profile) {
  const { t } = useTranslation();
  return (response: Response): string => {
    let s: {
      profile: string;
      scrubbed: number;
      recompressed: number;
      original_bytes: number;
      output_bytes: number;
      auto_compressed: boolean;
      over_budget: boolean;
    };
    try {
      s = JSON.parse(response.headers.get('x-mio-export') || '');
    } catch {
      return '';
    }
    if (!s || (onlyProfile && s.profile !== onlyProfile)) return '';
    const parts: string[] = [];
    if (s.profile === 'archive') {
      // A single export can contain both original files and composed images.
      parts.push(t(s.original_bytes === 0 ? 'reader.report.composed' : 'reader.report.archive'));
    } else {
      if (s.scrubbed) parts.push(t('reader.report.scrubbed', { count: s.scrubbed }));
      if (s.profile === 'publish' && s.recompressed > 0) {
        if (s.auto_compressed) parts.push(t('reader.report.auto'));
        parts.push(
          t(s.original_bytes ? 'reader.report.publish' : 'reader.report.publishSize', {
            count: s.recompressed,
            from: sizeText(s.original_bytes),
            to: sizeText(s.output_bytes),
          }),
        );
      }
    }
    if (s.over_budget)
      parts.push(t('reader.report.budget', { size: sizeText((s.output_bytes * 4) / 3) }));
    return parts.join(' · ');
  };
}
