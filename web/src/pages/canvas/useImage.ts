import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { assetUrl } from '../../api/client';

/** Share a single decode between the visible frames and the inspector. Release it when both leave. */
function panelImage(assetId: string | undefined) {
  return queryOptions({
    queryKey: ['canvas-image', assetId],
    enabled: !!assetId,
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    retryOnMount: false,
    refetchOnReconnect: false,
    networkMode: 'always',
    queryFn: ({ signal }) =>
      new Promise<HTMLImageElement>((resolve, reject) => {
        const img = new window.Image();
        const clear = () => {
          img.onload = null;
          img.onerror = null;
          signal.removeEventListener('abort', cancel);
        };
        const cancel = () => {
          clear();
          img.removeAttribute('src');
          reject(signal.reason);
        };
        img.onload = () => {
          clear();
          resolve(img);
        };
        img.onerror = () => {
          clear();
          reject(new Error('Canvas preview unavailable'));
        };
        signal.addEventListener('abort', cancel, { once: true });
        img.src = assetUrl(assetId!, 1200);
      }),
  });
}

export function useImage(assetId: string | undefined) {
  return useQuery(panelImage(assetId));
}

export function usePanelImages(ids: (string | undefined)[]) {
  const unique = Array.from(new Set(ids.filter((id): id is string => !!id)));
  const images = useQueries({ queries: unique.map(panelImage) });
  return new Map(unique.map((id, i) => [id, images[i]]));
}
