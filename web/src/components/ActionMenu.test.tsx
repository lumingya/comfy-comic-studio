import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ActionMenu } from './ui';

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
