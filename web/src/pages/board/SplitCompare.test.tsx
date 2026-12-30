import { fireEvent, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderWithProviders } from '../../test/utils';
import { SplitCompare } from './SplitCompare';

it('keeps a small landscape drag over the same detail when the screen turns', () => {
  renderWithProviders(
    <SplitCompare
      frameRatio={2}
      reference={<img src="/a" alt="A" />}
      candidate={<img src="/b" alt="B" />}
      onSelect={vi.fn()}
    />,
  );
  const viewport = screen.getByRole('region', { name: '分屏对比' });
  const bounds = vi.spyOn(viewport, 'getBoundingClientRect');
  const resize = (width: number, height: number) => {
    bounds.mockReturnValue(new DOMRect(0, 0, width, height));
    fireEvent(window, new Event('resize'));
  };
  const drag = (dx: number) => {
    for (const type of ['pointerdown', 'pointermove', 'pointerup']) {
      const clientX = type === 'pointerdown' ? 50 : 50 + dx;
      fireEvent(viewport, new MouseEvent(type, { clientX, clientY: 50, bubbles: true }));
    }
  };
  const expectX = (x: number) => {
    for (const image of screen.getAllByRole('img')) {
      expect(image.parentElement).toHaveStyle({ transform: `translate(${x}px, 0px) scale(4)` });
    }
  };
  fireEvent.change(screen.getByRole('slider', { name: '同步缩放' }), { target: { value: '4' } });
  resize(790, 100); // 800px image, 5px available on either side
  drag(11);
  expectX(5);
  resize(400, 640); // image doubled in width, the offset should double too
  expectX(10);
  drag(120);
  expectX(130);
  resize(790, 100);
  expectX(5);
  drag(-8);
  expectX(-3);
});

it('keeps a panned pair in view across zoom, resize and differently shaped images', () => {
  const select = vi.fn();
  const pair = (frameRatio?: number) => (
    <SplitCompare
      frameRatio={frameRatio}
      reference={<img src="/a" alt="A" />}
      candidate={<img src="/b" alt="B" />}
      onSelect={select}
    />
  );
  const view = renderWithProviders(pair());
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

  view.rerender(pair(0.5));
  for (const image of [left, right]) {
    expect(image.parentElement).toHaveStyle({ transform: 'translate(0px, 600px) scale(4)' });
  }
  view.rerender(pair());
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
