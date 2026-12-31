import type { AlbumTemplateInfo } from '../../api/open';
import type { ExportDraft } from './presentation';
import type { NativeLayout } from './readingStage';

export type Format = 'html' | 'pdf' | 'zip' | 'slices' | 'long' | 'source' | 'kit';
export const FORMATS: Format[] = ['html', 'pdf', 'zip', 'slices', 'long', 'source', 'kit'];

export interface PresentationDrawerProps {
  open: boolean;
  onClose: () => void;
  templates: {
    id: string;
    title: string;
    description: string;
    accent?: string;
    layout?: string;
    layoutName?: string;
  }[];
  infos: AlbumTemplateInfo[];
  look: string;
  native: string;
  onLook: (id: string) => void;
  draft: ExportDraft;
  onDraft: (patch: Partial<ExportDraft>) => void;
  layout: NativeLayout;
  onLayout: (layout: NativeLayout) => void;
  seriesId: string | undefined;
  episodes: { id?: string; title: string }[];
  episodeId: string | undefined;
  images?: { id: string; thumb: string; number: number }[];
  editionOrders?: Record<string, Record<string, string[]>>;
  loadingTemplates?: boolean;
  templateError?: Error | null;
  retryTemplates?: () => unknown;
  title: string;
  lettered: boolean;
  hasEmbeddedCaptions?: boolean;
  onPlatform: (open: boolean) => void;
  sliceHostRef?: (node: HTMLDivElement | null) => void;
}
