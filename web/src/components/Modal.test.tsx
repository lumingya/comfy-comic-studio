import { StrictMode, useState } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ActionMenu, Modal, Select } from './ui';

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: URL, encoding: 'utf8') => string;
}>('node:fs');
// CSS imports are disabled in Vitest; indirect URLs avoid Vite's asset rewrite.
const moduleUrl = import.meta.url;
const overlayStyles = readFileSync(new URL('../styles/overlays.css', moduleUrl), 'utf8');
const exportPickerStyles = readFileSync(
  new URL('../pages/workshop/export-picker.css', moduleUrl),
  'utf8',
);

describe('Modal content regions', () => {
  function Settings({ onCloseAutoFocus }: { onCloseAutoFocus?: (event: Event) => void }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        <button aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
          More settings
        </button>
        <button>Next card</button>
        {open && (
          <Modal open onOpenChange={setOpen} title="Settings" onCloseAutoFocus={onCloseAutoFocus}>
            <input aria-label="Name" />
          </Modal>
        )}
      </>
    );
  }

  it('reveals a direct opener on Escape only when rotation moved it outside the viewport', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('innerWidth', 390);
    vi.stubGlobal('innerHeight', 844);
    try {
      render(<Settings />);
      const trigger = screen.getByRole('button', { name: 'More settings' });
      trigger.getBoundingClientRect = () => new DOMRect(80, 540, 120, 32);
      trigger.scrollIntoView = vi.fn();

      await user.click(trigger);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(trigger.scrollIntoView).not.toHaveBeenCalled();

      await user.keyboard('{Enter}');
      vi.stubGlobal('innerWidth', 667);
      vi.stubGlobal('innerHeight', 375);
      await user.keyboard('{Escape}');
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(trigger.scrollIntoView).toHaveBeenCalledOnce();
      expect(trigger.scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'nearest' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores a direct opener after Escape or close, including a nested StrictMode dialog', async () => {
    const user = userEvent.setup();
    render(
      <StrictMode>
        <Modal open title="Theme" onOpenChange={() => {}}>
          <Settings />
        </Modal>
      </StrictMode>,
    );
    const trigger = screen.getByRole('button', { name: 'More settings' });
    trigger.getBoundingClientRect = () => new DOMRect(80, -48, 120, 32);
    trigger.scrollIntoView = vi.fn();
    await user.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    expect(within(dialog).getByRole('button', { name: '关闭' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(trigger).toHaveFocus());
    await user.keyboard('{Enter}');
    const reopened = await screen.findByRole('dialog', { name: 'Settings' });
    await user.click(within(reopened).getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(trigger.scrollIntoView).not.toHaveBeenCalled();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Next card' })).toHaveFocus();
  });

  it('leaves focus with another control during delayed close and skips a changed route', async () => {
    const user = userEvent.setup();
    render(<Settings />);
    const trigger = screen.getByRole('button', { name: 'More settings' });
    const other = screen.getByRole('button', { name: 'Next card' });
    await user.click(trigger);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    other.focus();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(other).toHaveFocus();

    const previous = window.location.href;
    try {
      await user.click(trigger);
      window.history.replaceState(null, '', '#new-page');
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(trigger).not.toHaveFocus();
    } finally {
      window.history.replaceState(null, '', previous);
    }
  });

  it('honors prevented close autofocus even when an opener was identified', async () => {
    const user = userEvent.setup();
    const close = vi.fn((event: Event) => event.preventDefault());
    render(<Settings onCloseAutoFocus={close} />);
    const trigger = screen.getByRole('button', { name: 'More settings' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(trigger).not.toHaveFocus();
  });

  it('keeps title and actions outside the scrolling content while preserving form submission', async () => {
    const submit = vi.fn((event) => event.preventDefault());
    const title = 'A long title without spaces: ' + 'storyboard'.repeat(20);
    render(
      <Modal
        open
        onOpenChange={() => {}}
        title={title}
        description="Review every frame before importing."
        size="lg"
        footer={
          <button type="submit" form="modal-import-form">
            Import frames
          </button>
        }
      >
        <form id="modal-import-form" onSubmit={submit}>
          <label>
            Story
            <textarea defaultValue={'A paragraph.\n'.repeat(100)} />
          </label>
        </form>
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: title });
    const heading = within(dialog).getByRole('heading', { name: title });
    const body = dialog.querySelector<HTMLElement>('.dialog-body')!;
    const action = within(dialog).getByRole('button', { name: 'Import frames' });
    expect(dialog).toHaveClass('dialog-frame', 'lg');
    expect(heading.closest('.dialog-head')?.parentElement).toBe(dialog);
    expect(body).toContainElement(screen.getByLabelText('Story'));
    expect(body).toContainElement(screen.getByText('Review every frame before importing.'));
    expect(body).not.toContainElement(heading);
    expect(body).not.toContainElement(action);
    expect(action.closest('.dialog-foot')?.parentElement).toBe(dialog);
    expect(dialog).toHaveAccessibleDescription('Review every frame before importing.');

    // Keyboard-only readers can reach the scroll area without depending on a form control.
    within(dialog).getByRole('button', { name: '关闭' }).focus();
    await userEvent.setup().tab();
    expect(body).toHaveFocus();
    fireEvent.click(action);
    expect(submit).toHaveBeenCalledOnce();
  });

  it('retains nested dialog dismissal and the caller-supplied focus restoration', async () => {
    const restoreFocus = vi.fn((event) => event.preventDefault());
    function Example() {
      const [nested, setNested] = useState(false);
      return (
        <Modal open onOpenChange={() => {}} title="Outer">
          <button onClick={() => setNested(true)}>More details</button>
          <Modal
            open={nested}
            onOpenChange={setNested}
            title="Nested"
            onCloseAutoFocus={restoreFocus}
          >
            <p>Details</p>
          </Modal>
        </Modal>
      );
    }
    render(<Example />);
    await userEvent.setup().click(screen.getByRole('button', { name: 'More details' }));
    const nested = screen.getByRole('dialog', { name: 'Nested' });
    fireEvent.keyDown(nested, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Nested' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Outer' })).toBeInTheDocument();
    await waitFor(() => expect(restoreFocus).toHaveBeenCalledOnce());
  });

  it('keeps portalled menus outside the scroll area and retains field selection', async () => {
    const selected = vi.fn();
    const action = vi.fn();
    render(
      <Modal open onOpenChange={() => {}} title="Fields and actions">
        <Select
          aria-label="Format"
          value="pdf"
          onChange={selected}
          options={[
            { value: 'pdf', label: 'PDF' },
            { value: 'html', label: 'HTML' },
          ]}
        />
        <ActionMenu label="More actions" actions={[{ label: 'Duplicate', onSelect: action }]} />
      </Modal>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Fields and actions' });
    const body = dialog.querySelector('.dialog-body')!;
    const user = userEvent.setup();
    await user.selectOptions(screen.getByRole('combobox', { name: 'Format' }), 'html');
    expect(selected).toHaveBeenCalledWith('html');
    screen.getByRole('button', { name: 'More actions' }).focus();
    await user.keyboard('{Enter}');
    const menu = await screen.findByRole('menu');
    expect(body).not.toContainElement(menu);
    expect(dialog).not.toContainElement(menu);
    await user.click(within(menu).getByRole('menuitem', { name: 'Duplicate' }));
    expect(action).toHaveBeenCalledOnce();
    expect(dialog).toBeInTheDocument();
  });

  it('makes only the body scroll, leaving native dialogs and picker actions in their own regions', () => {
    const { container } = render(
      <>
        <style>{overlayStyles + exportPickerStyles}</style>
        <dialog className="dialog" data-testid="native-preview" />
        <Modal
          id="workshop-export-dialog"
          open
          onOpenChange={() => {}}
          title="Select stories"
          footer={<button className="btn">Export the selected stories</button>}
        >
          <div className="workshop-export-sheet">
            <div className="workshop-export-list">A long list of stories</div>
          </div>
        </Modal>
      </>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Select stories' });
    const body = dialog.querySelector<HTMLElement>('.dialog-body')!;
    const head = dialog.querySelector<HTMLElement>('.dialog-head')!;
    const foot = dialog.querySelector<HTMLElement>('.dialog-foot')!;
    expect(getComputedStyle(dialog).overflow).toBe('hidden');
    expect(getComputedStyle(dialog).display).toBe('flex');
    expect(getComputedStyle(body).overflow).toBe('auto');
    expect(getComputedStyle(body).minHeight).toBe('0');
    expect(getComputedStyle(head).flexShrink).toBe('0');
    expect(getComputedStyle(foot).flexShrink).toBe('0');
    expect(getComputedStyle(screen.getByRole('heading')).overflowWrap).toBe('anywhere');
    expect(getComputedStyle(dialog.querySelector('.workshop-export-list')!).overflow).toBe(
      'visible',
    );
    // Native full-screen previews do not opt into the new flex frame.
    expect(
      getComputedStyle(container.querySelector('[data-testid="native-preview"]')!).overflow,
    ).toBe('auto');
    // jsdom does not lay out a narrow viewport; inspect the actual matching media rules.
    const narrow = Array.from(container.querySelector('style')!.sheet!.cssRules).find(
      (rule) =>
        rule.type === CSSRule.MEDIA_RULE &&
        (rule as CSSMediaRule).conditionText === '(max-width: 520px)',
    ) as CSSMediaRule;
    const button = foot.querySelector('button')!;
    const buttonRule = Array.from(narrow.cssRules).find(
      (rule) =>
        rule.type === CSSRule.STYLE_RULE && button.matches((rule as CSSStyleRule).selectorText),
    ) as CSSStyleRule;
    expect(buttonRule.style.flex).toBe('1 1 120px');
  });
});
