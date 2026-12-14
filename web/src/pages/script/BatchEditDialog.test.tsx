import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { BatchEditDialog } from './BatchEditDialog';

afterEach(() => vi.unstubAllGlobals());

const mixed = { ...structuredClone(episode), revision: 9 };
Object.assign(mixed.panels[0].overrides, {
  raw_prompt: '',
  raw_negative: 'mist',
  negative_prompt: 'ignored',
});
Object.assign(mixed.panels[1].overrides, {
  append_prompt: 'dusk',
  negative_prompt: 'snow',
  raw_negative: 'unused',
});
const endpoint = 'POST /api/episodes/ep_1/panels/batch';
function mount(routes: Record<string, unknown> = {}) {
  const calls = mockFetch({ [endpoint]: { ...mixed, revision: 10 }, ...routes });
  const close = vi.fn();
  renderWithProviders(
    <BatchEditDialog initial={mixed} ids={['p1', 'p0']} series={series} onClose={close} />,
  );
  return { calls, close };
}
const button = (name: string) => screen.getByRole('button', { name });
const apply = () => button('应用到 2 格');
const toggle = (label: string) => fireEvent.click(screen.getByRole('checkbox', { name: label }));
const type = (field: string, value: string) =>
  fireEvent.change(screen.getByRole('textbox', { name: field }), { target: { value } });
const preview = () => fireEvent.click(screen.getByText('预览 2 格的提示词改动'));

it('previews each active negative in story order, including full mode with an empty positive', async () => {
  const { calls, close } = mount();
  toggle('负向提示词');
  expect(apply()).toBeDisabled();
  type('负向提示词', '   ');
  expect(apply()).toBeDisabled();
  type('负向提示词', '  flash  ');
  expect(screen.queryByText('mist')).toBeNull();
  preview();
  expect(await screen.findByText('mist, flash')).toBeVisible();
  expect(screen.getByText('snow, flash')).toBeVisible();
  expect(screen.getAllByRole('listitem')[0]).toHaveTextContent('第 1 格完整提示词');
  expect(screen.queryByText(/ignored|unused/)).toBeNull();
  expect(calls).toHaveLength(0);
  fireEvent.click(apply());
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls[0].body).toEqual({
    panel_ids: ['p0', 'p1'],
    revision: 9,
    changes: {},
    append_text: {},
    prompt_edit: { mode: 'append', negative: 'flash' },
  });
});

it('can replace just the negative, retains line breaks and requires explicit clear', async () => {
  const { calls, close } = mount();
  toggle('负向提示词');
  fireEvent.click(button('替换'));
  expect(apply()).toBeDisabled();
  type('负向提示词', 'light\nhalo');
  fireEvent.click(button('清空'));
  expect(button('清空勾选的提示词并应用到 2 格')).toBeEnabled();
  expect(screen.queryByRole('textbox', { name: '负向提示词' })).toBeNull();
  fireEvent.click(button('替换'));
  expect(screen.getByRole('textbox', { name: '负向提示词' })).toHaveValue('light\nhalo');
  fireEvent.click(apply());
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls[0].body).toMatchObject({
    prompt_edit: { mode: 'replace', negative: 'light\nhalo' },
  });
});

it('clears only the checked fields, leaving the other prompt and unrelated fields alone', async () => {
  const { calls, close } = mount();
  fireEvent.click(button('清空'));
  expect(apply()).toBeDisabled();
  toggle('画面提示词');
  toggle('景别');
  fireEvent.click(button('清空勾选的提示词并应用到 2 格'));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls[0].body).toMatchObject({
    changes: { shot: '' },
    prompt_edit: { mode: 'replace', positive: '' },
  });
  expect(calls[0].body).not.toHaveProperty('prompt_edit.negative');
});

it('saves a plain property without touching prompts and blocks duplicate clicks or closing while busy', async () => {
  let finish!: (value: unknown) => void;
  const { calls, close } = mount({
    [endpoint]: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  });
  toggle('景别');
  await userEvent.dblClick(apply());
  await waitFor(() => expect(finish).toBeDefined());
  await userEvent.keyboard('{Escape}');
  expect(close).not.toHaveBeenCalled();
  expect(calls).toHaveLength(1);
  expect(calls[0].body).not.toHaveProperty('prompt_edit');
  await act(async () => finish({ ...mixed, revision: 10 }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});

it('refreshes a stale preview without losing input or retrying the write automatically', async () => {
  const latest = { ...structuredClone(mixed), revision: 14 };
  latest.panels[0].overrides.raw_prompt = 'morning';
  let first = true;
  const { calls, close } = mount({
    [endpoint]: () => {
      if (first) {
        first = false;
        return Response.json({ detail: 'conflict' }, { status: 409 });
      }
      return { ...latest, revision: 15 };
    },
    'GET /api/episodes/ep_1': latest,
  });
  toggle('画面提示词');
  type('画面提示词', 'clouds');
  preview();
  expect(await screen.findByText('dusk, clouds')).toBeVisible();
  fireEvent.click(apply());
  expect(await screen.findByRole('alert')).toHaveTextContent('刷新预览');
  fireEvent.click(button('刷新预览'));
  expect(await screen.findByText('morning, clouds')).toBeVisible();
  expect(screen.getByRole('textbox', { name: '画面提示词' })).toHaveValue('clouds');
  expect(calls.map((c) => c.method)).toEqual(['POST', 'GET']);
  fireEvent.click(apply());
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls[2].body).toMatchObject({
    revision: 14,
    prompt_edit: { mode: 'append', positive: 'clouds' },
  });
});
