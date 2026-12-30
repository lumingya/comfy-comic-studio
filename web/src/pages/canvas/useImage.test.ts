import { assetUrl } from '../../api/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { createElement, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useImage, usePanelImages } from './useImage';

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const images: MockImage[] = [];
  class MockImage {
    src = '';
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    removeAttribute = vi.fn();
    constructor() {
      images.push(this);
    }
  }
  vi.stubGlobal('Image', MockImage);
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client }, children);
  return { images, wrapper, client };
}

it('does not use the previously selected artwork while another image is loading', async () => {
  const { images, wrapper } = setup();
  const { result, rerender } = renderHook(({ src }) => useImage(src), {
    initialProps: { src: 'first' },
    wrapper,
  });
  act(() => images[0].onload?.());
  await waitFor(() => expect(result.current.data?.src).toBe(assetUrl('first', 1200)));
  rerender({ src: 'second' });
  expect(result.current.data).toBeUndefined();
  expect(images[0].onload).toBeNull();
  expect(images[0].onerror).toBeNull();
  act(() => images[1].onload?.());
  await waitFor(() => expect(result.current.data?.src).toBe(assetUrl('second', 1200)));
});

it('deduplicates reused art, shares failure with the inspector and retries only that file', async () => {
  const { images, wrapper } = setup();
  const stage = renderHook(() => usePanelImages(['one', 'two', undefined, 'one']), { wrapper });
  expect(images).toHaveLength(2);
  act(() => {
    images[0].onerror?.();
    images[1].onload?.();
  });
  await waitFor(() => expect(stage.result.current.get('one')?.isError).toBe(true));
  const inspector = renderHook(() => useImage('one'), { wrapper });
  expect(inspector.result.current.isError).toBe(true);
  expect(images).toHaveLength(2);
  act(() => {
    void inspector.result.current.refetch();
  });
  expect(images[2].src).toBe(assetUrl('one', 1200));
  expect(images).toHaveLength(3);
  act(() => images[2].onload?.());
  await waitFor(() => expect(stage.result.current.get('one')?.data).toBe(images[2]));
  expect(inspector.result.current.data).toBe(images[2]);
  expect(stage.result.current.get('two')?.data).toBe(images[1]);
});

it('cancels obsolete requests after the last viewer leaves and ignores late network events', async () => {
  const { images, wrapper, client } = setup();
  const first = renderHook(() => usePanelImages(['a']), { wrapper });
  const second = renderHook(() => useImage('a'), { wrapper });
  const late = images[0].onload;
  first.unmount();
  expect(images[0].removeAttribute).not.toHaveBeenCalled();
  second.unmount();
  expect(images[0].removeAttribute).toHaveBeenCalledWith('src');
  expect(images[0].onerror).toBeNull();
  act(() => late?.());
  await waitFor(() => expect(client.getQueryCache().getAll()).toHaveLength(0));
  const empty = renderHook(() => usePanelImages([undefined]), { wrapper });
  expect(empty.result.current.size).toBe(0);
  expect(images).toHaveLength(1);
});
