import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import type { QueueStatus } from '../../api/types';
import { configSettings, imageChannel } from '../../test/configuration';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { DEFAULTS } from '../settings/ChannelRetryPolicy';
import { QueueSettings } from './QueueSettings';

afterEach(() => vi.unstubAllGlobals());

const queue = { concurrency: 3, auto_concurrency: 2 } as QueueStatus;
const mode = () => screen.getByRole('combobox', { name: '重试策略' });
const save = () => screen.getByRole('button', { name: '保存' });
const change = (name: RegExp, value: string) =>
  fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });
const open = async (
  extra: Record<string, unknown> = {},
  settings: Record<string, unknown> = {},
) => {
  const initial = {
    ...configSettings,
    retry_count: 3,
    image_retry_policy: null,
    image_channels: [{ ...imageChannel, retry_policy: null }],
    ...settings,
  };
  const calls = mockFetch({
    'GET /api/settings': initial,
    'PATCH /api/settings': (patch: unknown) => ({ ...initial, ...(patch as object) }),
    'PATCH /api/workshop/queue': queue,
    ...extra,
  });
  renderWithProviders(<QueueSettings queue={queue} />);
  const user = userEvent.setup();
  const trigger = screen.getByRole('button', { name: '生成设置' });
  await user.click(trigger);
  await screen.findByRole('combobox', { name: '重试策略' });
  return { user, trigger, patches: () => calls.filter((c) => c.method === 'PATCH') };
};

it('keeps the previous shared limit and saves custom status codes, keywords and delays without changing a channel', async () => {
  const { user, patches, trigger } = await open();
  expect(mode()).toHaveValue('transient');
  expect(screen.getByRole('spinbutton', { name: /最大重试次数/ })).toHaveValue(3);
  await user.selectOptions(mode(), 'custom');
  await user.click(screen.getByRole('button', { name: '移除 503' }));
  await user.type(screen.getByRole('textbox', { name: '自定义错误码' }), '403{Enter}');
  await user.type(screen.getByRole('textbox', { name: '重试关键词' }), 'Busy{Enter}busy{Enter}');
  expect(screen.getByRole('alert')).toHaveTextContent('已选择');
  await user.clear(screen.getByRole('textbox', { name: '重试关键词' }));
  const stop = within(screen.getByRole('group', { name: '停止重试关键词' }));
  await user.type(stop.getByRole('textbox'), '余额');
  await user.click(stop.getByRole('button', { name: '添加' }));
  change(/退避倍率/, '0.5');
  expect(save()).toBeDisabled();
  change(/退避倍率/, '1.5');
  change(/抖动比例/, '0');
  expect(patches()).toHaveLength(0);
  await user.click(save());
  await waitFor(() => expect(trigger).toHaveFocus());
  expect(patches().map((c) => c.body)).toEqual([
    {
      expected: { image_retry_policy: null },
      image_retry_policy: {
        ...DEFAULTS,
        mode: 'custom',
        max_retries: 3,
        backoff_multiplier: 1.5,
        jitter: 0,
        codes: [...DEFAULTS.codes.filter((code) => code !== '503'), '403'],
        retry_keywords: ['Busy'],
        stop_keywords: ['余额'],
      },
    },
  ]);
});

it('includes the last valid chip when switching scope or saving without pressing Enter', async () => {
  const { user, patches } = await open();
  await user.selectOptions(mode(), 'custom');
  await user.type(screen.getByRole('textbox', { name: '重试关键词' }), '服务繁忙');
  await user.selectOptions(screen.getByRole('combobox', { name: '适用渠道' }), imageChannel.id);
  await user.selectOptions(mode(), 'custom');
  await user.type(screen.getByRole('textbox', { name: '自定义错误码' }), '400');
  await user.click(save());
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(patches()[0].body).toMatchObject({
    image_retry_policy: { retry_keywords: ['服务繁忙'] },
    image_channel_edits: [
      { id: imageChannel.id, after: { retry_policy: { codes: [...DEFAULTS.codes, '400'] } } },
    ],
  });
});

it('permits a separate channel override and requires an explicit opt-in to resubmit unknown outcomes', async () => {
  const { user, patches } = await open();
  const scope = screen.getByRole('combobox', { name: '适用渠道' });
  await user.selectOptions(mode(), 'off');
  await user.selectOptions(scope, imageChannel.id);
  expect(mode()).toHaveValue('inherit');
  await user.selectOptions(mode(), 'all');
  expect(screen.getByRole('switch')).not.toBeChecked();
  await user.click(screen.getByRole('switch'));
  await user.selectOptions(scope, '');
  expect(mode()).toHaveValue('off');
  expect(screen.getByText(/1 个渠道有独立规则/)).toBeVisible();
  await user.click(save());
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(patches()[0].body).toMatchObject({
    image_retry_policy: { mode: 'off', retry_uncertain: false },
    image_channel_edits: [
      {
        id: imageChannel.id,
        before: { retry_policy: null },
        after: { retry_policy: { mode: 'all', retry_uncertain: true } },
      },
    ],
  });
});

it('can disable all retries and remove exceptions without sending credentials', async () => {
  const existing = { ...DEFAULTS, mode: 'all' };
  const { user, patches } = await open(
    {},
    { image_channels: [{ ...imageChannel, retry_policy: existing }] },
  );
  await user.click(screen.getByRole('button', { name: '全部跟随默认' }));
  change(/本地生成重试次数/, '0');
  await user.selectOptions(mode(), 'off');
  await user.click(save());
  await waitFor(() => expect(patches()).toHaveLength(1));
  expect(patches()[0].body).toEqual({
    expected: { retry_count: 3, image_retry_policy: null },
    retry_count: 0,
    image_retry_policy: { ...DEFAULTS, max_retries: 3, mode: 'off' },
    image_channel_edits: [
      { id: imageChannel.id, before: { retry_policy: existing }, after: { retry_policy: null } },
    ],
  });
});

it('validates concurrency, cancels edits and allows restoring automatic dispatch independently', async () => {
  const { user, patches, trigger } = await open();
  change(/全局默认分幕并发/, '129');
  expect(save()).toBeDisabled();
  await user.click(screen.getByRole('button', { name: '取消' }));
  expect(patches()).toHaveLength(0);
  await user.click(trigger);
  await screen.findByRole('spinbutton', { name: '全局默认分幕并发' });
  change(/全局默认分幕并发/, '');
  await user.click(save());
  await waitFor(() => expect(patches().map((c) => c.body)).toEqual([{ concurrency: null }]));
});

it('sets the consecutive failure limit independently from retry attempts, including zero', async () => {
  const { user, patches } = await open({}, { generation_failure_limit: 3 });
  const field = /连续失败自动暂停/;
  for (const value of ['101', '-1', '1.5', '']) {
    change(field, value);
    expect(save()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('0 到 100 的整数');
  }
  change(field, '0');
  await user.click(save());
  await waitFor(() =>
    expect(patches().map((c) => c.body)).toEqual([
      { generation_failure_limit: 0, expected: { generation_failure_limit: 3 } },
    ]),
  );
});

it('keeps concurrency editable and only retries the failed operation after a partial save', async () => {
  let first = true;
  const { user, patches } = await open({
    'PATCH /api/workshop/queue': () => {
      if (!first) return queue;
      first = false;
      return new Response(JSON.stringify({ detail: 'queue busy' }), { status: 409 });
    },
  });
  change(/全局默认分幕并发/, '8');
  await user.selectOptions(mode(), 'all');
  await user.click(save());
  expect(await screen.findByText(/并发未保存/)).toBeVisible();
  expect(screen.getByRole('spinbutton', { name: '全局默认分幕并发' })).toHaveValue(8);
  await user.click(save());
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(patches().map((c) => c.url)).toEqual([
    '/api/settings',
    '/api/workshop/queue',
    '/api/workshop/queue',
  ]);
});
