import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderWithProviders } from '../test/utils';
import { WorkspaceFrame } from './hostFrame';

const surface = {
  extension_id: 'tools',
  id: 'main',
  title: '绘页工具',
  mode: 'page' as const,
  url: '/api/extensions/tools/workspace/index.html',
};

describe('workspace loading feedback', () => {
  it('accepts only its own ready message and shows loading again for a new source', () => {
    const view = renderWithProviders(<WorkspaceFrame surface={surface} floating={false} />);
    const frame = screen.getByTitle(surface.title) as HTMLIFrameElement;
    const session = new URLSearchParams(new URL(frame.src).hash.slice(1)).get('mio-session');
    expect(screen.getByRole('status')).toHaveTextContent('加载中…');
    const ready = (source: MessageEventSource | null, origin = location.origin) =>
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin,
            source,
            data: { type: 'mio:workspace:ready', session },
          }),
        );
      });
    ready(window);
    ready(frame.contentWindow, 'https://other.example');
    expect(screen.getByRole('status')).toBeInTheDocument();
    ready(frame.contentWindow);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    view.rerender(
      <WorkspaceFrame surface={{ ...surface, url: '/tools-updated.html' }} floating={false} />,
    );
    expect(screen.getByRole('status')).toBeInTheDocument();
    fireEvent.load(frame);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('does not overlay floating surfaces', () => {
    renderWithProviders(<WorkspaceFrame surface={surface} floating />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
