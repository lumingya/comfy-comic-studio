import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { renderWithProviders } from '../../test/utils';
import { PanelInspector } from './PanelInspector';

vi.mock('../../extensions/hostSlots', () => ({ HostSlotButtons: () => null }));
afterEach(() => vi.unstubAllGlobals());

function mount(assetId?: string) {
  const onCrop = vi.fn();
  const onBack = vi.fn();
  const images: HTMLImageElement[] = [];
  vi.stubGlobal(
    'Image',
    class {
      constructor() {
        const node = document.createElement('img');
        node.width = 1200;
        node.height = 900;
        images.push(node);
        return node;
      }
    },
  );
  renderWithProviders(
    <PanelInspector
      assetId={assetId}
      box={[0, 170, 800, 770]}
      crop={[0.1, 0.2, 0.6, 0.7]}
      onCrop={onCrop}
      onBack={onBack}
    />,
  );
  return { images, onCrop, onBack };
}

it('shows a distinct no-art explanation and lets the author return to canvas settings', () => {
  const { images, onBack } = mount();
  expect(images).toHaveLength(0);
  expect(screen.getByRole('status')).toHaveTextContent(i18n.t('canvas.panelWithoutArt'));
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.queryByText(i18n.t('canvas.retryImage'))).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: i18n.t('canvas.strip') }));
  expect(onBack).toHaveBeenCalledOnce();
});

it('keeps a saved crop unavailable during failure and restores its controls after a retry', async () => {
  const { images, onCrop } = mount('reused');
  expect(screen.getByRole('status')).toHaveTextContent(i18n.t('canvas.cropLoading'));
  act(() => fireEvent.error(images[0]));
  const retry = await screen.findByRole('button', { name: i18n.t('canvas.retryImage') });
  expect(screen.getByRole('status')).toHaveTextContent(i18n.t('canvas.panelLoadFailed'));
  expect(screen.queryByRole('slider')).toBeNull();
  expect(screen.queryByText(i18n.t('canvas.cropReset'))).toBeNull();
  fireEvent.click(retry);
  expect(images).toHaveLength(2);
  act(() => fireEvent.load(images[1]));
  const zoom = await screen.findByRole('slider', { name: i18n.t('canvas.cropZoom') });
  expect(zoom).toHaveValue('2');
  expect(screen.getByRole('button', { name: i18n.t('canvas.cropReset') })).toBeEnabled();
  expect(onCrop).not.toHaveBeenCalled();
});
