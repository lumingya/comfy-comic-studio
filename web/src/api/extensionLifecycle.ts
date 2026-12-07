/** Coordinate catalog reads with local extension changes; mutations are never replayed. */
const changes = new Set<Promise<void>>();
const settled = new Set<() => void>();
const MAX_CATALOG_WAIT_MS = 5 * 60_000;

export function onExtensionCatalogSettled(callback: () => void) {
  settled.add(callback);
  return () => {
    settled.delete(callback);
  };
}

function abortable(promise: Promise<unknown>, signal?: AbortSignal | null): Promise<void> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    promise.then(
      () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      },
      (error) => {
        signal?.removeEventListener('abort', abort);
        reject(error);
      },
    );
  });
}

async function waitForCatalog(deadline: number, signal?: AbortSignal | null) {
  while (changes.size && Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await abortable(
        Promise.race([
          Promise.all([...changes]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.max(0, deadline - Date.now()));
          }),
        ]),
        signal,
      );
    } finally {
      clearTimeout(timer);
    }
  }
  signal?.throwIfAborted();
}

async function delay(milliseconds: number, signal?: AbortSignal | null) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await abortable(
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, milliseconds);
      }),
      signal,
    );
  } finally {
    clearTimeout(timer);
  }
}

function changesCatalog(method: string, path: string) {
  return (
    (method === 'POST' &&
      (/^\/extensions(?:\/folder|\/[^/]+\/(?:enable|disable))?$/.test(path) ||
        /^\/extension-market\/[^/]+\/install$/.test(path))) ||
    (method === 'DELETE' && /^\/extensions\/[^/]+$/.test(path))
  );
}

export async function fetchWithExtensionLifecycle(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const signal = init?.signal ?? request?.signal;
  const url = new URL(request?.url ?? String(input), window.location.origin);
  const local = url.origin === window.location.origin && /^\/api(?:\/|$)/.test(url.pathname);
  const path = url.pathname.replace(/^\/api(?:\/v2)?(?=\/|$)/, '');

  if (local && changesCatalog(method, path)) {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    changes.add(pending);
    try {
      return await globalThis.fetch(input, init);
    } finally {
      changes.delete(pending);
      release();
      if (!changes.size) settled.forEach((callback) => callback());
    }
  }

  if (!local || (method !== 'GET' && method !== 'HEAD')) return globalThis.fetch(input, init);

  const deadline = Date.now() + MAX_CATALOG_WAIT_MS;
  for (let retries = 0; ; retries++) {
    // Catalog listings need the finished lifecycle state. Ordinary reads can keep the
    // application responsive; only a real publication conflict makes them wait.
    if (path === '/extensions' || path === '/extension-market' || retries > 0)
      await waitForCatalog(deadline, signal);
    const response = await globalThis.fetch(input, init);
    const hint = response.headers.get('Retry-After');
    const seconds = Number(hint);
    // This also covers requests already in flight and activation in another tab. Ordinary
    // conflicts remain errors, and a stuck server cannot cause an unbounded retry loop.
    if (
      response.status !== 409 ||
      hint === null ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      retries >= 30 ||
      Date.now() >= deadline
    )
      return response;
    await response.body?.cancel();
    if (changes.size) await waitForCatalog(deadline, signal);
    else await delay(Math.min(5_000, Math.max(100, seconds * 1_000)), signal);
  }
}
