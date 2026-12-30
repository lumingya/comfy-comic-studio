import { assetUrl } from '../../api/client';
import { fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { take } from '../../test/fixtures';
import { renderWithProviders } from '../../test/utils';
import { TakeCard } from './TakeCard';

const candidate = take('landscape', 'panel', 'candidate');
const callbacks = { onAction: vi.fn(), onZoom: vi.fn() };
const ratio = (card: HTMLElement) => card.style.getPropertyValue('--take-ratio');

it('reserves each poster, landscape and panorama from its own dimensions before lazy load', () => {
  const sizes = [
    [832, 1109],
    [1672, 941],
    [8000, 800],
  ];
  renderWithProviders(
    <div className="take-strip">
      {sizes.map(([width, height]) => (
        <TakeCard
          key={width}
          take={{ ...take(String(width), 'panel', 'candidate'), width, height }}
          {...callbacks}
        />
      ))}
    </div>,
  );
  screen.getAllByRole('figure').forEach((card, i) => {
    const [width, height] = sizes[i];
    expect(Number(ratio(card))).toBeCloseTo(width / height);
    const img = card.querySelector('img')!;
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('src', assetUrl(`asset_${width}`, 480));
  });
});

it.each([
  [null, null],
  [0, 100],
  [100, -1],
])('measures the current thumbnail when dimensions are %s by %s', (width, height) => {
  const item = { ...candidate, width, height };
  const view = renderWithProviders(<TakeCard take={item} {...callbacks} />);
  const card = screen.getByRole('figure');
  const image = card.querySelector('img')!;
  expect(ratio(card)).toBe('');
  fireEvent.load(image);
  expect(ratio(card)).toBe('');
  Object.defineProperties(image, { naturalWidth: { value: 480 }, naturalHeight: { value: 270 } });
  fireEvent.load(image);
  expect(Number(ratio(card))).toBeCloseTo(16 / 9);
  view.rerender(<TakeCard take={{ ...item, asset_id: 'replacement' }} {...callbacks} />);
  expect(ratio(card)).toBe('');
});

it('fits the full board image, keeps labels off the artwork and leaves script history alone', async () => {
  // Vitest stubs stylesheet imports. Include both shared styles to exercise the cascade.
  const { readFileSync } = await vi.importActual<{
    readFileSync: (path: URL, encoding: 'utf8') => string;
  }>('node:fs');
  const styles = ['../../styles/studio.css', '../../styles/script.css', './board.css']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))
    .join('\n');
  const adopted = { ...take('chosen', 'panel', 'adopted'), stage: 'final' };
  renderWithProviders(
    <>
      <style>{styles}</style>
      <div className="board">
        <div className="take-strip">
          <TakeCard take={adopted} {...callbacks} />
        </div>
      </div>
      <div className="take-strip">
        <figure>
          <img alt="script history" />
        </figure>
      </div>
    </>,
  );
  const zoom = screen.getByRole('button', { name: '查看大图' });
  expect(zoom.querySelector('img')).toHaveStyle({
    width: '100%',
    height: '100%',
    objectFit: 'contain',
  });
  expect(screen.getByAltText('script history')).toHaveStyle({ height: '96px', width: 'auto' });
  expect(screen.getByText('成品').closest('.take-badges')).toHaveStyle({ position: 'static' });
  expect(screen.getByRole('button', { name: '已采用' })).toBeDisabled();
  fireEvent.click(zoom);
  expect(callbacks.onZoom).toHaveBeenCalledWith('chosen');
});

it('names the cloud base image and preserves custom stage labels and restore actions', () => {
  const view = renderWithProviders(
    <TakeCard take={{ ...candidate, stage: 'shape' }} {...callbacks} />,
  );
  expect(screen.getByText('定形图')).toBeVisible();
  view.rerender(
    <TakeCard take={{ ...candidate, stage: 'Paper', status: 'rejected' }} {...callbacks} />,
  );
  expect(screen.getByText('Paper')).toBeVisible();
  expect(screen.queryByRole('button', { name: '弃用' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销弃用' }));
  expect(callbacks.onAction).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'landscape' }),
    'restore',
  );
});
