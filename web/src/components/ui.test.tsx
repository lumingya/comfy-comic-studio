import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { confirm, ConfirmHost, promptText } from './confirm';
import { toast, Toaster, toastError } from './toast';
import { FilePick, InlineTitle, Modal, restoreDialogFocus, TagInput } from './ui';

describe('FilePick', () => {
  it('is reachable by Tab and opens the picker with Enter or Space without submitting a form', async () => {
    const onSubmit = vi.fn((event) => event.preventDefault());
    const { container } = render(
      <form onSubmit={onSubmit}>
        <button type="button">Before</button>
        <FilePick onFile={() => {}}>Upload</FilePick>
        <button type="button">After</button>
      </form>,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const open = vi.spyOn(input, 'click');
    const user = userEvent.setup();
    screen.getByRole('button', { name: 'Before' }).focus();
    await user.tab();
    expect(screen.getByRole('button', { name: 'Upload' })).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(open).toHaveBeenCalledTimes(2);
    expect(onSubmit).not.toHaveBeenCalled();
    await user.tab();
    expect(screen.getByRole('button', { name: 'After' })).toHaveFocus();
  });

  it('keeps disabled uploads inactive and allows choosing the same file again', async () => {
    const onFile = vi.fn();
    const { container, rerender } = render(
      <FilePick accept="image/*" onFile={onFile} disabled>
        Upload
      </FilePick>,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const open = vi.spyOn(input, 'click');
    const user = userEvent.setup();
    expect(screen.getByRole('button', { name: 'Upload' })).toBeDisabled();
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute('accept', 'image/*');
    await user.click(screen.getByRole('button', { name: 'Upload' }));
    expect(open).not.toHaveBeenCalled();

    rerender(
      <FilePick accept="image/*" onFile={onFile}>
        Upload
      </FilePick>,
    );
    const file = new File(['image'], 'cover.png', { type: 'image/png' });
    await user.upload(input, file);
    expect(input).toHaveValue('');
    await user.upload(input, file);
    expect(onFile).toHaveBeenCalledTimes(2);
    expect(onFile).toHaveBeenNthCalledWith(1, file);
    expect(onFile).toHaveBeenNthCalledWith(2, file);
  });
});

describe('TagInput', () => {
  it('adds each pasted tag once, including repeats within the same paste', () => {
    const onChange = vi.fn();
    render(<TagInput value={['existing']} onChange={onChange} />);

    fireEvent.change(screen.getByRole('textbox'), {
      target: { value: 'existing, rain, rain, night, night' },
    });

    expect(onChange).toHaveBeenCalledExactlyOnceWith(['existing', 'rain', 'night']);
    expect(screen.getByRole('textbox')).toHaveValue('');
  });
});

describe('InlineTitle', () => {
  it('saves trimmed text, reverts on Escape and on an emptied field', () => {
    const onSave = vi.fn();
    render(<InlineTitle value="雨夜" label="title" onSave={onSave} />);
    const input = screen.getByLabelText('title') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '   ' } });
    fireEvent.blur(input);
    expect(input.value).toBe('雨夜');

    fireEvent.change(input, { target: { value: '不要这个' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    fireEvent.blur(input);
    expect(input.value).toBe('雨夜');
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '  晴天  ' } });
    fireEvent.blur(input);
    expect(onSave).toHaveBeenCalledWith('晴天');
    expect(input.value).toBe('晴天');
  });

  it('lets Enter finish an IME composition instead of committing', () => {
    const onSave = vi.fn();
    render(<InlineTitle value="雨夜" label="title" onSave={onSave} />);
    const input = screen.getByLabelText('title') as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: 'yu' } });
    // Composing: the keydown carries isComposing=true and must not blur/commit.
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(document.activeElement).toBe(input);
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '雨天' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(onSave).toHaveBeenCalledWith('雨天');
  });
});

describe('confirm', () => {
  it('returns to the opener on cancel and never reuses the previous prompt value', async () => {
    const user = userEvent.setup();
    render(
      <>
        <button
          onClick={() =>
            void promptText({
              title: '新建预设',
              label: '资产名称',
              value: '未命名',
              required: true,
            })
          }
        >
          预设
        </button>
        <button
          onClick={() => void promptText({ title: '新建分镜', label: '资产名称', required: true })}
        >
          分镜
        </button>
        <ConfirmHost />
      </>,
    );
    const presets = screen.getByRole('button', { name: '预设' });
    await user.click(presets);
    const field = await screen.findByRole('textbox');
    expect(field).toHaveFocus();
    expect(field).toHaveValue('未命名');
    await user.clear(field);
    await user.type(field, '昨日海岸');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(presets).toHaveFocus());
    const boards = screen.getByRole('button', { name: '分镜' });
    await user.click(boards);
    expect(await screen.findByRole('textbox')).toHaveValue('');
    expect(screen.getByRole('button', { name: '确定' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(boards).toHaveFocus());
  });

  it('returns to the opener inside the outer modal on nested cancellation', async () => {
    const user = userEvent.setup();
    render(
      <>
        <Modal open onOpenChange={() => {}} title="编辑">
          <button onClick={() => void confirm({ title: '放弃草稿？', danger: true })}>切换</button>
        </Modal>
        <ConfirmHost />
      </>,
    );
    const opener = screen.getByRole('button', { name: '切换' });
    await user.click(opener);
    expect(await screen.findByRole('button', { name: '取消' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.getByRole('dialog', { name: '编辑' })).toBeVisible();
  });

  it('leaves a newer focus target alone while a confirmed dialog releases focus', async () => {
    render(
      <>
        <button>打开</button>
        <input aria-label="下一步" />
        <ConfirmHost />
      </>,
    );
    const opener = screen.getByRole('button', { name: '打开' });
    const next = screen.getByRole('textbox');
    const restore = vi.fn(() => restoreDialogFocus(opener));
    const cancel = vi.fn();
    opener.focus();
    act(() => {
      void confirm({ title: '切换？', onConfirmAutoFocus: restore, onCancelAutoFocus: cancel });
    });
    fireEvent.click(await screen.findByRole('button', { name: '确定' }));
    next.focus();
    await waitFor(() => expect(restore).toHaveBeenCalledOnce());
    expect(cancel).not.toHaveBeenCalled();
    expect(next).toHaveFocus();
  });

  it('resolves with the button the user picked', async () => {
    render(<ConfirmHost />);
    let answer: Promise<boolean>;
    act(() => {
      answer = confirm({ title: '删除这一格？', confirmLabel: '删除', danger: true });
    });
    fireEvent.click(await screen.findByText('删除'));
    await expect(answer!).resolves.toBe(true);

    act(() => {
      answer = confirm({ title: '再来一次？' });
    });
    fireEvent.click(await screen.findByText('取消'));
    await expect(answer!).resolves.toBe(false);
  });

  it('starts destructive dialogs on Cancel so Enter cannot delete', async () => {
    render(<ConfirmHost />);
    act(() => {
      void confirm({ title: '彻底删除？', confirmLabel: '删除', danger: true });
    });
    const cancel = await screen.findByText('取消');
    await waitFor(() => expect(document.activeElement).toBe(cancel));
    fireEvent.click(cancel);

    act(() => {
      void confirm({ title: '保存？' });
    });
    const ok = await screen.findByText('确定');
    await waitFor(() => expect(document.activeElement).toBe(ok));
    fireEvent.click(ok);
  });
});

describe('toast', () => {
  it('keeps an earlier error and its close button inside the active dialog', async () => {
    const user = userEvent.setup();
    const dismiss = vi.fn();
    const view = (open: boolean) => (
      <>
        <Toaster />
        <Modal open={open} title="核对" onOpenChange={dismiss} footer={<button>保存内容</button>}>
          <p>草稿</p>
        </Modal>
      </>
    );
    const { rerender } = render(view(false));
    act(() => toastError(new Error('避让失败')));
    expect(screen.getByRole('alert')).toHaveTextContent('避让失败');
    rerender(view(true));
    const dialog = await screen.findByRole('dialog');
    const error = await screen.findByRole('alert');
    expect(dialog).toContainElement(error);
    await user.click(error.querySelector('button')!);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dismiss).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '保存内容' })).toBeEnabled();
  });

  it('runs the action and closes', () => {
    const undo = vi.fn();
    render(<Toaster />);
    act(() => {
      toast('已删除第 3 格', { action: { label: '撤销', onClick: undo } });
    });
    fireEvent.click(screen.getByText('撤销'));
    expect(undo).toHaveBeenCalledOnce();
    expect(screen.queryByText('已删除第 3 格')).toBeNull();
  });
});

describe('InlineTitle background and failure recovery', () => {
  it('does not overwrite a focused local draft when the server title refreshes', () => {
    const save = vi.fn();
    const { rerender } = render(<InlineTitle value="server" label="rename" onSave={save} />);
    fireEvent.change(screen.getByLabelText('rename'), { target: { value: 'local' } });
    rerender(<InlineTitle value="refreshed" label="rename" onSave={save} />);
    expect(screen.getByLabelText('rename')).toHaveValue('local');
  });
  it('retains a rejected rename and allows the same text to be retried', async () => {
    const save = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    render(<InlineTitle value="server" label="rename" onSave={save} />);
    const input = screen.getByLabelText('rename');
    fireEvent.change(input, { target: { value: 'local' } });
    fireEvent.blur(input);
    await waitFor(() => expect(input).toHaveAttribute('aria-invalid', 'true'));
    expect(input).toHaveValue('local');
    fireEvent.blur(input);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(input).not.toHaveAttribute('aria-invalid'));
  });
});
