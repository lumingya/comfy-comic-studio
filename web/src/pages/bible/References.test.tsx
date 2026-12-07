import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { uploadAsset } from '../../api/client';
import type { AssetRef, Character, Location, Style } from '../../api/types';
import { toastError } from '../../components/toast';
import i18n from '../../i18n';
import { CharacterEditor, LocationEditor, StyleEditor } from './editors';
import { References } from './References';

vi.mock('../../api/client', async (original) => ({
  ...(await original<typeof import('../../api/client')>()),
  uploadAsset: vi.fn(),
}));
vi.mock('../../components/toast', async (original) => ({
  ...(await original<typeof import('../../components/toast')>()),
  toastError: vi.fn(),
}));

const upload = vi.mocked(uploadAsset);
const t = (key: string) => i18n.t(key);
const reference = (asset_id: string): AssetRef => ({
  asset_id,
  panel_id: null,
  role: 'front',
  label: '',
  outfit: null,
  expression: null,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function choose(container: HTMLElement, name = 'new.png') {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
  const file = new File(['image'], name, { type: 'image/png' });
  fireEvent.change(input, { target: { files: [file] } });
  return input;
}

function Harness({ onChange }: { onChange: (refs: AssetRef[]) => void }) {
  const [refs, setRefs] = useState([reference('existing')]);
  return (
    <References
      value={refs}
      outfits={['coat']}
      onChange={(next) => {
        setRefs(next);
        onChange(next);
      }}
    />
  );
}

type EntryKind = 'character' | 'location' | 'style';
function EntryEditor({
  kind,
  id,
  onChange,
}: {
  kind: EntryKind;
  id: string;
  onChange: (patch: object) => void;
}) {
  const value = { id, name: id, references: [reference(`${id}-image`)] };
  if (kind === 'character')
    return <CharacterEditor value={value as Character} onChange={onChange} />;
  if (kind === 'location') return <LocationEditor value={value as Location} onChange={onChange} />;
  return <StyleEditor value={value as Style} onChange={onChange} />;
}

beforeEach(() => {
  upload.mockReset();
  vi.mocked(toastError).mockClear();
});

describe('reference uploads', () => {
  it('appends to the latest references without losing role or outfit edits made during upload', async () => {
    const pending = deferred<{ id: string }>();
    upload.mockReturnValueOnce(pending.promise);
    const onChange = vi.fn();
    const { container } = render(<Harness onChange={onChange} />);
    choose(container);

    fireEvent.change(screen.getByRole('combobox', { name: t('bible.role') }), {
      target: { value: 'back' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: t('script.outfit') }), {
      target: { value: 'coat' },
    });
    await act(async () => pending.resolve({ id: 'new-image' }));

    expect(onChange).toHaveBeenLastCalledWith([
      { ...reference('existing'), role: 'back', outfit: 'coat' },
      reference('new-image'),
    ]);
  });

  it('does not restore a reference removed while a new image is uploading', async () => {
    const pending = deferred<{ id: string }>();
    upload.mockReturnValueOnce(pending.promise);
    const onChange = vi.fn();
    const { container } = render(<Harness onChange={onChange} />);
    choose(container);
    fireEvent.click(screen.getByRole('button', { name: t('common.remove') }));
    await act(async () => pending.resolve({ id: 'new-image' }));

    expect(onChange).toHaveBeenLastCalledWith([reference('new-image')]);
  });

  it.each<EntryKind>(['character', 'location', 'style'])(
    'isolates pending uploads when switching the edited %s',
    async (kind) => {
      const previous = deferred<{ id: string }>();
      const current = deferred<{ id: string }>();
      upload.mockReturnValueOnce(previous.promise).mockReturnValueOnce(current.promise);
      const oldChange = vi.fn();
      const newChange = vi.fn();
      const { container, rerender } = render(
        <EntryEditor kind={kind} id="first" onChange={oldChange} />,
      );
      expect(choose(container)).toBeDisabled();

      rerender(<EntryEditor kind={kind} id="second" onChange={newChange} />);
      expect(container.querySelector('input[type="file"]')).toBeEnabled();
      const currentInput = choose(container, 'current.png');
      await act(async () => previous.resolve({ id: 'stale-image' }));

      expect(oldChange).not.toHaveBeenCalled();
      expect(newChange).not.toHaveBeenCalled();
      expect(currentInput).toBeDisabled();
      await act(async () => current.resolve({ id: 'current-image' }));
      expect(newChange).toHaveBeenCalledExactlyOnceWith({
        references: [
          reference('second-image'),
          {
            ...reference('current-image'),
            role: kind === 'character' ? 'front' : kind === 'location' ? 'reference' : 'style',
          },
        ],
      });
      expect(currentInput).toBeEnabled();
    },
  );

  it.each(['success', 'failure'] as const)(
    'ignores a late upload %s after unmounting',
    async (outcome) => {
      const pending = deferred<{ id: string }>();
      upload.mockReturnValueOnce(pending.promise);
      const onChange = vi.fn();
      const { container, unmount } = render(<Harness onChange={onChange} />);
      choose(container);
      unmount();
      await act(async () => {
        if (outcome === 'success') pending.resolve({ id: 'stale-image' });
        else pending.reject(new Error('late failure'));
      });

      expect(onChange).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalled();
    },
  );

  it('rejects same-tick duplicate uploads and allows retrying after a failure', async () => {
    const pending = deferred<{ id: string }>();
    const failure = new Error('upload failed');
    upload.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ id: 'retry-image' });
    const onChange = vi.fn();
    const { container } = render(<Harness onChange={onChange} />);
    const input = choose(container);
    choose(container, 'duplicate.png');
    expect(upload).toHaveBeenCalledTimes(1);
    await act(async () => pending.reject(failure));
    expect(toastError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(input).toBeEnabled();

    await act(async () => {
      choose(container, 'retry.png');
    });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith([reference('existing'), reference('retry-image')]);
  });
});
