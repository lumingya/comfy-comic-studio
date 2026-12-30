import { StrictMode, useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { confirm, ConfirmHost } from './confirm';
import { ActionMenu, Modal } from './ui';

describe('ActionMenu', () => {
  it.each([
    { label: '更多任务操作', triggerIcon: <span>…</span> },
    { label: '更多所选操作', triggerIcon: undefined },
  ])('allows a scroll to start on $label, then opens on a fresh tap', async (trigger) => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(<ActionMenu {...trigger} actions={[{ label: 'Clone', onSelect }]} />);
    const button = screen.getByRole('button', { name: trigger.label });
    await user.pointer({ target: button, keys: '[TouchA>]', coords: { clientY: 300 } });
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await user.pointer({ pointerName: 'TouchA', target: button, coords: { clientY: 85 } });
    // A browser cancels the pointer when scrolling takes over. jsdom has no scrolling.
    fireEvent.pointerCancel(button);
    await user.pointer({ target: button, keys: '[/TouchA]' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    await user.pointer({ target: button, keys: '[TouchA]' });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    await user.pointer({ target: document.documentElement, keys: '[TouchA]' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(onSelect).not.toHaveBeenCalled();
    await waitFor(() => expect(button).toHaveFocus());
  });

  it('leaves long press to the parent without also opening the dropdown on release', async () => {
    const user = userEvent.setup();
    const onContextMenu = vi.fn();
    render(
      <div onContextMenu={onContextMenu}>
        <ActionMenu actions={[{ label: 'Clone', onSelect: vi.fn() }]} />
      </div>,
    );
    const button = screen.getByRole('button');
    await user.pointer({ target: button, keys: '[TouchA>]' });
    expect(fireEvent.contextMenu(button)).toBe(true);
    await user.pointer({ target: button, keys: '[/TouchA]' });
    expect(onContextMenu).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('opens on mouse down and stays open after the click', async () => {
    const user = userEvent.setup();
    render(<ActionMenu actions={[{ label: 'Clone', onSelect: vi.fn() }]} />);
    const button = screen.getByRole('button');
    await user.pointer({ target: button, keys: '[MouseLeft>]' });
    expect(screen.getByRole('menu')).toBeInTheDocument();
    // Radix has already made the background inert. A follow-up click must not toggle twice.
    fireEvent.pointerUp(button);
    fireEvent.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();
  });

  it.each(['{Enter}', ' ', '{ArrowDown}'])(
    'opens with %j and restores focus on Escape',
    async (key) => {
      const user = userEvent.setup();
      render(<ActionMenu actions={[{ label: 'Clone', onSelect: vi.fn() }]} />);
      const button = screen.getByRole('button');
      button.focus();
      await user.keyboard(key);
      expect(screen.getByRole('menuitem')).toHaveFocus();
      await user.keyboard('{Escape}');
      await waitFor(() => expect(button).toHaveFocus());
    },
  );

  it.each(['direct', 'microtask', 'after save', 'mouse'])(
    'hands keyboard focus to the dialog and back to the same menu (%s)',
    async (timing) => {
      const user = userEvent.setup();
      const deferred = timing === 'microtask' || timing === 'after save';
      const menuClosed = vi.fn();
      const destructiveAction = vi.fn();
      let finishSave!: () => void;
      const saving = new Promise<void>((resolve) => {
        finishSave = resolve;
      });
      function Example() {
        const [open, setOpen] = useState(false);
        return (
          <>
            <ActionMenu
              label="Organize"
              onCloseAutoFocus={menuClosed}
              actions={[
                {
                  label: 'Inspect',
                  dialogId: deferred ? 'organize' : undefined,
                  onSelect: () => {
                    if (!deferred) setOpen(true);
                    else {
                      const ready = timing === 'after save' ? saving : Promise.resolve();
                      void ready.then(() => setOpen(true));
                    }
                  },
                },
              ]}
            />
            <button>Next command</button>
            {open && (
              <Modal id="organize" open onOpenChange={setOpen} title="Inspect">
                <input aria-label="Search" autoFocus={deferred} />
                <button onClick={destructiveAction}>Delete</button>
              </Modal>
            )}
          </>
        );
      }
      render(
        <StrictMode>
          <Example />
        </StrictMode>,
      );
      const trigger = screen.getByRole('button', { name: 'Organize' });
      if (timing === 'mouse') {
        await user.click(trigger);
        await user.click(screen.getByRole('menuitem'));
      } else {
        trigger.focus();
        await user.keyboard('{Enter}');
        expect(screen.getByRole('menuitem')).toHaveFocus();
        await user.keyboard('{Enter}');
      }
      await waitFor(() => expect(menuClosed).toHaveBeenCalled());
      if (timing === 'after save') {
        await waitFor(() => expect(trigger).toHaveFocus());
        await act(async () => finishSave());
      }
      const dialog = await screen.findByRole('dialog');
      if (!deferred) {
        expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus();
      } else {
        expect(within(dialog).getByRole('textbox')).toHaveFocus();
        await user.keyboard('{Enter}');
        expect(screen.queryByRole('menu')).toBeNull();
      }
      await user.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(destructiveAction).not.toHaveBeenCalled();
      if (timing === 'mouse') {
        await user.click(within(dialog).getByRole('button', { name: '关闭' }));
      } else await user.keyboard('{Escape}');
      await waitFor(() => expect(trigger).toHaveFocus());
      await user.tab();
      expect(screen.getByRole('button', { name: 'Next command' })).toHaveFocus();
    },
  );

  it.each([undefined, 'organize'])(
    'does not claim an automatic dialog opened by another source (requested dialog %s)',
    async (dialogId) => {
      const user = userEvent.setup();
      const view = (open: boolean) => (
        <>
          <ActionMenu label="More" actions={[{ label: 'Action', dialogId, onSelect: vi.fn() }]} />
          <Modal id="other" open={open} onOpenChange={() => {}} title="Automatic">
            <input autoFocus />
          </Modal>
        </>
      );
      const { rerender } = render(view(false));
      const trigger = screen.getByRole('button', { name: 'More' });
      await user.click(trigger);
      await user.click(screen.getByRole('menuitem'));
      await waitFor(() => expect(trigger).toHaveFocus());
      rerender(view(true));
      expect(screen.getByRole('textbox')).toHaveFocus();
      rerender(view(false));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(trigger).not.toHaveFocus();
    },
  );

  it('keeps Enter on Cancel when a menu action asks for destructive confirmation', async () => {
    const user = userEvent.setup();
    const remove = vi.fn();
    render(
      <>
        <ActionMenu
          actions={[
            {
              label: 'Delete',
              danger: true,
              onSelect: async () => {
                if (await confirm({ title: 'Delete?', danger: true })) remove();
              },
            },
          ]}
        />
        <ConfirmHost />
      </>,
    );
    screen.getByRole('button').focus();
    await user.keyboard('{Enter}{Enter}');
    expect(await screen.findByRole('button', { name: '取消' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('menu')).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(remove).not.toHaveBeenCalled();
  });

  it('respects prevented selection and a caller-owned menu close', async () => {
    const user = userEvent.setup();
    const close = vi.fn((event: Event) => event.preventDefault());
    render(
      <ActionMenu
        onCloseAutoFocus={close}
        actions={[{ label: 'Stay open', onSelect: (event?: Event) => event?.preventDefault() }]}
      />,
    );
    const trigger = screen.getByRole('button');
    trigger.focus();
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByRole('menuitem')).toHaveFocus();
    expect(close).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(trigger).not.toHaveFocus();
  });

  it('respects disabled controls and portals touch actions into the active native dialog', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    const actions = [
      { label: 'Delete', disabled: true, onSelect },
      { label: 'Clone', onSelect },
    ];
    render(
      <dialog open>
        <ActionMenu label="Busy" actions={actions} disabled />
        <ActionMenu label="More" actions={actions} />
      </dialog>,
    );
    const dialog = screen.getByRole('dialog');
    const matches = dialog.matches.bind(dialog);
    dialog.matches = (selector) => selector === ':modal' || matches(selector);
    const busy = screen.getByRole('button', { name: 'Busy' });
    expect(busy).toBeDisabled();
    await user.pointer({ target: busy, keys: '[TouchA]' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'More' });
    await user.pointer({ target: button, keys: '[TouchA]' });
    const menu = within(dialog).getByRole('menu');
    const item = (name: string) => within(menu).getByRole('menuitem', { name });
    await user.pointer({ target: item('Delete'), keys: '[TouchA]' });
    expect(onSelect).not.toHaveBeenCalled();
    await user.pointer({ target: item('Clone'), keys: '[TouchA]' });
    expect(onSelect).toHaveBeenCalledOnce();
    await waitFor(() => expect(button).toHaveFocus());
  });
});
