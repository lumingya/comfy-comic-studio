import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RetryPolicy } from '../../api/types';
import { useToasts } from '../../components/toast';
import { configSettings, configurationRoutes, imageChannel } from '../../test/configuration';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { ChannelsSection } from './ChannelsSection';

afterEach(() => {
  vi.unstubAllGlobals();
  for (const item of useToasts.getState().items) useToasts.getState().dismiss(item.id);
});

const customPolicy: RetryPolicy = {
  mode: 'custom',
  max_retries: 5,
  codes: ['timeout'],
  retry_uncertain: false,
  initial_delay_ms: 500,
  max_delay_ms: 10000,
  jitter: 0.1,
};

async function start(retry_count: number, policy: RetryPolicy | null = null) {
  const settings = {
    ...configSettings,
    retry_count,
    image_channels: [
      { ...imageChannel, retry_policy: policy },
      { ...imageChannel, id: 'chat', label: '备用代理', kind: 'chat_image' },
    ],
  };
  const calls = mockFetch(
    configurationRoutes({
      'GET /api/settings': settings,
      'PATCH /api/settings': settings,
    }),
  );
  renderWithProviders(<ChannelsSection />);
  await screen.findByDisplayValue(imageChannel.label);
  return {
    user: userEvent.setup(),
    patches: () => calls.filter((call) => call.method === 'PATCH').map((call) => call.body),
  };
}

const heading = () => screen.getByText('失败自动重试', { selector: 'summary strong' });
const mode = () => screen.getByRole('combobox', { name: '重试策略' });
const save = () => screen.getByRole('button', { name: '保存' });
const changeNumber = (name: RegExp, value: string) =>
  fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });

describe('cloud image retry policy', () => {
  it('shows shared limits and only patches the selected channel, including error codes and delays', async () => {
    const { user, patches } = await start(4);
    expect(heading().closest('details')).not.toHaveAttribute('open');
    expect(heading().closest('summary')).toHaveTextContent(
      '跟随通用设置 · 仅临时错误 · 最多重试 4 次',
    );
    await user.click(heading());
    expect(mode()).toHaveValue('inherit');
    await user.selectOptions(mode(), 'custom');
    changeNumber(/^最大重试次数/, '5');
    expect(screen.getByRole('checkbox', { name: '空响应' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: '超时' }));
    await user.click(screen.getByRole('checkbox', { name: '响应格式错误' }));
    const code = screen.getByRole('textbox', { name: '自定义错误码' });
    await user.type(code, 'Model_BUSY{Enter}');
    expect(screen.getByText('model_busy')).toBeInTheDocument();
    await user.type(code, 'MODEL_busy{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('已选择');
    expect(patches()).toHaveLength(0);
    await user.clear(code);
    await user.type(code, '500');
    await user.click(
      within(screen.getByRole('group', { name: '自定义错误码' })).getByRole('button', {
        name: '添加',
      }),
    );
    await user.click(screen.getByRole('button', { name: '移除 model_busy' }));
    const uncertain = screen.getByRole('switch', { name: '结果未确认时也重试' });
    expect(uncertain).not.toBeChecked();
    await user.click(uncertain);
    expect(screen.getByText(/可能重复计费/)).toBeInTheDocument();
    await user.click(screen.getByText('重试间隔', { selector: 'summary strong' }));
    changeNumber(/^初始延迟/, '500');
    changeNumber(/^最大延迟/, '10000');
    changeNumber(/^抖动比例/, '0.25');
    await user.click(heading());
    expect(heading().closest('summary')).toHaveTextContent('最多重试 5 次 · 结果未确认时也重试');
    await user.click(save());
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({
      image_channel_edits: [
        {
          id: imageChannel.id,
          before: { retry_policy: null },
          after: {
            retry_policy: {
              ...customPolicy,
              codes: [
                'network_error',
                'stream_ended',
                'empty_response',
                '408',
                '425',
                '429',
                '502',
                '503',
                '504',
                '529',
                'timeout',
                'invalid_response',
                '500',
              ],
              retry_keywords: [],
              stop_keywords: [],
              backoff_multiplier: 2,
              jitter: 0.25,
              retry_uncertain: true,
            },
          },
        },
      ],
    });
  });

  it('keeps empty custom rules invalid across channel switches and can cancel or restore inheritance', async () => {
    const { user, patches } = await start(0, customPolicy);
    await user.click(heading());
    await user.click(screen.getByRole('checkbox', { name: '超时' }));
    expect(screen.getByRole('alert')).toHaveTextContent('至少');
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: /备用代理/ }));
    expect(heading().closest('summary')).toHaveTextContent('跟随通用设置 · 关闭');
    expect(save()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: '检查重试设置 · 主力图像服务' }));
    expect(heading().closest('summary')).toHaveFocus();
    expect(heading().closest('details')).toHaveAttribute('open');
    expect(screen.getByRole('alert')).toHaveTextContent('至少');
    expect(patches()).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: '取消' }));
    await user.click(screen.getByRole('button', { name: /主力图像服务/ }));
    await user.click(heading());
    expect(screen.getByRole('checkbox', { name: '超时' })).toBeChecked();
    await user.selectOptions(mode(), 'inherit');
    await user.click(save());
    await waitFor(() =>
      expect(patches()).toEqual([
        {
          image_channel_edits: [
            {
              id: imageChannel.id,
              before: { retry_policy: customPolicy },
              after: { retry_policy: null },
            },
          ],
        },
      ]),
    );
  });

  it('validates numeric limits and can turn off a channel without resending risky options', async () => {
    const { user, patches } = await start(2);
    await user.click(heading());
    await user.selectOptions(mode(), 'transient');
    changeNumber(/^最大重试次数/, '');
    expect(save()).toBeDisabled();
    changeNumber(/^最大重试次数/, '11');
    expect(save()).toBeDisabled();
    changeNumber(/^最大重试次数/, '3');
    await user.click(screen.getByText('重试间隔', { selector: 'summary strong' }));
    changeNumber(/^最大延迟/, '500');
    expect(screen.getByRole('alert')).toHaveTextContent('最大延迟不能小于初始延迟');
    expect(save()).toBeDisabled();
    changeNumber(/^初始延迟/, '500');
    expect(save()).toBeEnabled();
    changeNumber(/^抖动比例/, '1.1');
    expect(save()).toBeDisabled();
    await user.selectOptions(mode(), 'off');
    expect(screen.queryByRole('switch')).toBeNull();
    await user.click(save());
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toMatchObject({
      image_channel_edits: [
        { after: { retry_policy: { mode: 'off', retry_uncertain: false, jitter: 0.1 } } },
      ],
    });
  });
});
