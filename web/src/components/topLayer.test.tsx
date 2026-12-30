import { useLayoutEffect } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Toaster, toast, useToasts } from './toast';
import { topDialog, useTopDialog } from './topLayer';

/** jsdom has no top layer: make a dialog opened via the attribute count as `showModal()`-ed. */
function modal(): HTMLDialogElement {
  const d = document.createElement('dialog');
  const matches = d.matches.bind(d);
  d.matches = (sel: string) => (sel === ':modal' ? d.hasAttribute('open') : matches(sel));
  return d;
}

afterEach(() => {
  document.querySelectorAll('dialog').forEach((d) => d.remove());
  useToasts.setState({ items: [] });
});

describe('top layer', () => {
  it('finds the last open dialog', () => {
    expect(topDialog()).toBeUndefined();
    const a = modal();
    const b = modal();
    a.setAttribute('open', '');
    document.body.append(a, b);
    expect(topDialog()).toBe(a);
    b.setAttribute('open', '');
    expect(topDialog()).toBe(b);
  });

  it('renders toasts inside an open modal dialog so they are not hidden behind it', async () => {
    const dialog = modal();
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    render(<Toaster />);
    act(() => {
      toast('saved inside the reader');
    });
    const item = await screen.findByText('saved inside the reader');
    expect(dialog.contains(item)).toBe(true);
    dialog.remove();
    act(() => {
      toast('after closing');
    });
    const later = await screen.findByText('after closing');
    expect(document.querySelector('dialog')).toBeNull();
    expect(later.isConnected).toBe(true);
  });
  it('chooses an existing native modal during the first opening paint, not one passive effect later', () => {
    const dialog = modal();
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    const paints: (HTMLElement | undefined)[] = [];
    function Probe({ active }: { active: boolean }) {
      const host = useTopDialog(active);
      useLayoutEffect(() => {
        if (active) paints.push(host);
      }, [active, host]);
      return null;
    }
    const { rerender } = render(<Probe active={false} />);
    rerender(<Probe active />);
    expect(paints[0]).toBe(dialog);
  });
  it('follows a nested dialog inside a native reader and returns notices to the reader', async () => {
    const reader = modal();
    reader.setAttribute('open', '');
    document.body.append(reader);
    render(<Toaster />);
    act(() => {
      toast('retry later');
    });
    const nested = document.createElement('div');
    nested.className = 'dialog-frame';
    await act(async () => reader.append(nested));
    expect(nested).toContainElement(screen.getByText('retry later'));
    await act(async () => nested.remove());
    expect(reader).toContainElement(screen.getByText('retry later'));
  });

  it('retains a connected portal host until the closing focus scope has unmounted', () => {
    const dialog = modal();
    dialog.setAttribute('open', '');
    document.body.append(dialog);
    function Probe({ active }: { active: boolean }) {
      const host = useTopDialog(active);
      return <span data-testid="portal">{host === dialog ? 'native' : 'body'}</span>;
    }
    const { rerender } = render(<Probe active />);
    rerender(<Probe active={false} />);
    expect(screen.getByTestId('portal')).toHaveTextContent('native');
    dialog.remove();
    rerender(<Probe active={false} />);
    expect(screen.getByTestId('portal')).toHaveTextContent('body');
  });
});

describe('ownCancel', () => {
  it('ignores the bubbling cancel of a dismissed file picker inside a dialog', async () => {
    const { ownCancel } = await import('./topLayer');
    const closed: string[] = [];
    function Host() {
      return (
        <dialog
          open
          data-testid="host"
          onCancel={(e) => {
            if (!ownCancel(e)) return;
            e.preventDefault();
            closed.push('dialog');
          }}
        >
          <input data-testid="file" type="file" />
        </dialog>
      );
    }
    const view = render(<Host />);
    // Chromium fires a bubbling `cancel` at the input when the picker is dismissed.
    act(() => {
      screen.getByTestId('file').dispatchEvent(new Event('cancel', { bubbles: true }));
    });
    expect(closed).toEqual([]);
    // Escape on the dialog itself still closes it.
    act(() => {
      screen.getByTestId('host').dispatchEvent(new Event('cancel', { cancelable: true }));
    });
    expect(closed).toEqual(['dialog']);
    view.unmount(); // before afterEach strips every <dialog> from the document
  });
});
