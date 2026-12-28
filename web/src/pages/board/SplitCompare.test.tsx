import { fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { take } from '../../test/fixtures';
import { renderWithProviders } from '../../test/utils';
import { SplitCompare } from './SplitCompare';

it('keeps a panned pair in view across zoom, resize and differently shaped images', () => {
  const select = vi.fn();
  renderWithProviders(
    <SplitCompare
      reference={take('a', 'p1', 'candidate')}
      candidate={take('b', 'p1', 'candidate')}
      onSelect={select}
    />,
  );
  const viewport = screen.getByRole('region', { name: '分屏对比' });
  const zoom = screen.getByRole('slider', { name: '同步缩放' });
  const [left, right] = screen.getAllByRole('img');
  const dimensions = { width: 800, height: 400 };
  vi.spyOn(viewport, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(0, 0, dimensions.width, dimensions.height),
  );
  for (const image of [left, right]) {
    Object.defineProperties(image, {
      naturalWidth: { value: image === left ? 800 : 400 },
      naturalHeight: { value: 400 },
    });
    fireEvent.load(image);
  }
  const drag = (type: string, clientX: number, clientY: number) => {
    const event = new MouseEvent(type, { clientX, clientY, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: 1 });
    fireEvent(viewport, event);
  };
  fireEvent.change(zoom, { target: { value: '4' } });
  drag('pointerdown', 20, 20);
  drag('pointermove', 1220, 620);
  drag('pointerup', 1220, 620);
  expect(select).not.toHaveBeenCalled();
  expect(left.parentElement).toHaveStyle({ transform: 'translate(1200px, 600px) scale(4)' });
  expect(right.parentElement).toHaveStyle({ transform: 'translate(400px, 600px) scale(4)' });

  fireEvent.change(zoom, { target: { value: '1.5' } });
  expect(left.parentElement).toHaveStyle({ transform: 'translate(200px, 100px) scale(1.5)' });
  expect(right.parentElement).toHaveStyle({ transform: 'translate(0px, 100px) scale(1.5)' });
  dimensions.width = 200;
  fireEvent(window, new Event('resize'));
  for (const image of [left, right]) {
    expect(image.parentElement).toHaveStyle({ transform: 'translate(50px, 0px) scale(1.5)' });
  }
  fireEvent.change(zoom, { target: { value: '1' } });
  fireEvent.change(zoom, { target: { value: '4' } });
  for (const image of [left, right]) {
    expect(image.parentElement).toHaveStyle({ transform: 'translate(0px, 0px) scale(4)' });
  }
});
