import createClient, { type Middleware } from 'openapi-fetch';
import i18n from '../i18n';
import type { paths } from './schema';
import { fetchWithExtensionLifecycle } from './extensionLifecycle';

type DraftReview = {
  job_id: string;
  index: number;
  state: 'running' | 'pending' | 'uncertain' | 'canceled' | 'failed';
} & ({ retry_index: number } | { frame_number: number });

/** Error thrown for every non-2xx response; `kind` mirrors the server's error envelope. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly kind: string = 'error',
    readonly frameNumbers?: number[],
    readonly review?: DraftReview,
    readonly reviewVersion?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Browser fetch failures have no HTTP response. Preserve server errors with similar wording. */
export function isNetworkError(error: unknown): boolean {
  return (
    error instanceof TypeError &&
    /^(Failed to fetch|Load failed|NetworkError(?: when attempting to fetch resource)?)[.]?$/i.test(
      error.message,
    )
  );
}

const origin = typeof window !== 'undefined' && window.location ? window.location.origin : '';

// Resolve fetch per request (not at import time) so tests and polyfills can replace it.
export const api = createClient<paths>({
  baseUrl: origin,
  fetch: (request) => fetchWithExtensionLifecycle(request),
});

async function toError(response: Response): Promise<ApiError> {
  let detail: unknown = response.statusText;
  let kind = 'error';
  let frames: number[] | undefined;
  let review: DraftReview | undefined;
  let reviewVersion: string | undefined;
  try {
    const body = await response.clone().json();
    detail = body?.detail ?? detail;
    kind = body?.kind ?? (response.status === 422 ? 'invalid' : kind);
    if (
      kind === 'canceled_after_send' &&
      typeof body?.review_version === 'string' &&
      body.review_version.trim()
    )
      reviewVersion = body.review_version;
    if (Array.isArray(body?.frame_numbers))
      frames = body.frame_numbers.filter((n: number) => Number.isSafeInteger(n) && n > 0);
    const source = body?.review;
    if (
      typeof source?.job_id === 'string' &&
      source.job_id &&
      Number.isSafeInteger(source.index) &&
      source.index >= 0 &&
      ((kind === 'draft_retry_conflict' &&
        ['running', 'pending', 'uncertain', 'canceled', 'failed'].includes(source.state) &&
        Number.isSafeInteger(source.retry_index) &&
        source.retry_index >= 0) ||
        (kind === 'draft_delivery_conflict' &&
          ['failed', 'uncertain'].includes(source.state) &&
          Number.isSafeInteger(source.frame_number) &&
          source.frame_number > 0))
    )
      review = source;
  } catch {
    /* not JSON */
  }
  if (Array.isArray(detail)) {
    detail = detail.map((d) => `${(d.loc ?? []).slice(1).join('.')}: ${d.msg}`).join('；');
  }
  return new ApiError(
    String(detail || `HTTP ${response.status}`),
    response.status,
    kind,
    frames,
    review,
    reviewVersion,
  );
}

const throwOnError: Middleware = {
  async onResponse({ response }) {
    if (!response.ok) throw await toError(response);
    return undefined;
  },
};
api.use(throwOnError);

/** openapi-fetch returns `{ data, error }`; errors already threw in the middleware. */
export function data<T>(result: { data?: T }): T {
  return result.data as T;
}

/** For endpoints outside the typed surface (binary uploads / downloads). */
export async function raw(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetchWithExtensionLifecycle(`${origin}${path}`, init);
  if (!response.ok) throw await toError(response);
  return response;
}

export function assetUrl(assetId: string, thumb = 0): string {
  // Thumbnail responses are immutable. Refresh old opaque previews without reloading originals.
  return `/api/assets/${assetId}${thumb ? `?thumb=${thumb}&v=2` : ''}`;
}

export async function uploadAsset(file: Blob, filename = ''): Promise<{ id: string }> {
  const q = filename ? `?filename=${encodeURIComponent(filename)}` : '';
  const response = await raw(`/api/assets${q}`, { method: 'POST', body: file });
  return response.json();
}

/** Label a buffered download and check the attachment promised by its endpoint. */
type DownloadTarget =
  | string
  | {
      fallback: string;
      prefix?: string;
      mediaType: 'application/zip' | 'application/pdf' | 'text/html';
    };

function isAttachment(response: Response) {
  return /^attachment(?:\s*;|$)/i.test(response.headers.get('content-disposition') ?? '');
}

/** Trigger a browser download for a GET endpoint that answers with an attachment. */
export async function download(
  path: string,
  name: DownloadTarget,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const response = await raw(path, { signal });
  await saveResponse(response, name, signal);
  signal?.throwIfAborted();
  return response;
}

// A second GET for the same ZIP can fail after a successful header check. Reuse the
// first response for short works, keeping large and unknown-size transfers native.
const SMALL_ZIP_LIMIT = 16 * 1024 * 1024;

/** Download a completed attachment, keeping the job available if the response is incomplete. */
export async function downloadFile(
  path: string,
  fallbackName: string,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const response = await raw(path, { signal });
  const length = Number(response.headers.get('content-length'));
  const attachment = isAttachment(response);
  if (
    response.status === 200 &&
    attachment &&
    Number.isSafeInteger(length) &&
    length > 0 &&
    length <= SMALL_ZIP_LIMIT &&
    /^application\/zip(?:;|$)/i.test(response.headers.get('content-type') ?? '') &&
    !response.headers.has('content-encoding')
  ) {
    await saveResponse(response, fallbackName, signal, length);
    return response;
  }
  await response.body?.cancel();
  signal?.throwIfAborted();
  // A completed job always serves a nonempty FileResponse attachment. A 204 or an
  // intermediary's error page must leave the export ticket available for another download.
  if (
    response.status !== 200 ||
    !response.body ||
    response.headers.get('content-length') === '0' ||
    !attachment
  ) {
    throw new ApiError(i18n.t('exportUi.missingFile'), response.status, 'invalid_download');
  }
  const link = document.createElement('a');
  link.href = `${origin}${path}`;
  link.download = responseFilename(response, fallbackName);
  link.hidden = true;
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
  }
  return response;
}

/** Same as {@link download} for endpoints that take a JSON body (e.g. album export). */
export async function downloadPost(
  path: string,
  body: unknown,
  name: DownloadTarget,
  signal?: AbortSignal,
): Promise<Response> {
  signal?.throwIfAborted();
  const response = await raw(path, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
    signal,
  });
  await saveResponse(response, name, signal);
  signal?.throwIfAborted();
  return response;
}

function responseFilename(response: Response, fallbackName: string): string {
  const header = response.headers.get('content-disposition') ?? '';
  const encoded = /(?:^|;)\s*filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded) return decodeURIComponent(encoded[1]);
  const plain = /(?:^|;)\s*filename\s*=\s*(?:"([^"]+)"|([^;]+))/i.exec(header);
  return plain?.[1] || plain?.[2]?.trim() || fallbackName;
}

async function saveResponse(
  response: Response,
  filename: DownloadTarget,
  signal?: AbortSignal,
  expectedBytes?: number,
): Promise<void> {
  signal?.throwIfAborted();
  if (typeof filename !== 'string') {
    const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    if (response.status !== 200 || !isAttachment(response) || mediaType !== filename.mediaType) {
      await response.body?.cancel();
      const message = response.status === 206 ? 'exportUi.incompleteFile' : 'exportUi.wrongFile';
      throw new ApiError(i18n.t(message), response.status, 'invalid_download');
    }
    // Fetch exposes decoded bytes. Content-Length describes the encoded transfer.
    const length = response.headers.get('content-length');
    if (length !== null && !response.headers.has('content-encoding'))
      expectedBytes = Number(length);
  }
  const blob = await response.blob();
  signal?.throwIfAborted();
  if (!blob.size) {
    throw new ApiError(i18n.t('exportUi.emptyFile'), response.status, 'invalid_download');
  }
  if (expectedBytes !== undefined && blob.size !== expectedBytes) {
    const message =
      typeof filename === 'string' ? 'exportUi.missingFile' : 'exportUi.incompleteFile';
    throw new ApiError(i18n.t(message), response.status, 'invalid_download');
  }
  const { prefix = '', fallback } =
    typeof filename === 'string' ? { fallback: filename } : filename;
  const name = prefix + responseFilename(response, fallback);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  try {
    signal?.throwIfAborted();
    a.click();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
}
