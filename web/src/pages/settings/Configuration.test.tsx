import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings, ComfyInstance, RenderProfile, WorkflowDocument } from '../../api/types';
import { ConfirmHost } from '../../components/confirm';
import { Toaster, useToasts } from '../../components/toast';
import {
  configInstance,
  configProfile,
  configSettings,
  configSummary,
  configWorkflow,
  configurationRoutes,
} from '../../test/configuration';
import { mockFetch, renderWithProviders } from '../../test/utils';
import EnginePage from '../engine/EnginePage';
import { ChannelsSection, newChannel } from './ChannelsSection';
import { ConfigurationSaveBar, jsonObject, validHttpUrl } from './ConfigurationParts';
import { GeneralSection } from './GeneralSection';
import { InstancesSection } from './InstancesSection';
import { ProfilesSection } from './ProfilesSection';
import { WorkflowsSection } from './WorkflowsSection';

afterEach(() => {
  vi.unstubAllGlobals();
  useToasts.getState().items.forEach((item) => useToasts.getState().dismiss(item.id));
});
const expand = async (label: string) => {
  const summary = screen.getByText(label, { selector: 'summary strong' }).closest('summary')!;
  const ancestors: HTMLDetailsElement[] = [];
  let ancestor = summary.parentElement?.parentElement ?? null;
  while (ancestor) {
    if (ancestor instanceof HTMLDetailsElement && !ancestor.open) ancestors.unshift(ancestor);
    ancestor = ancestor.parentElement;
  }
  for (const details of ancestors) await userEvent.click(details.querySelector('summary')!);
  await userEvent.click(summary);
};

it('shows configuration actions only while changes or a request need attention', async () => {
  const cancel = vi.fn();
  const { rerender } = render(
    <ConfigurationSaveBar dirty={false} pending={false} onCancel={cancel} />,
  );
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  rerender(<ConfigurationSaveBar dirty={false} pending onCancel={cancel} />);
  expect(screen.getByRole('status')).toHaveTextContent('正在保存…');
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  rerender(<ConfigurationSaveBar dirty pending={false} invalid onCancel={cancel} />);
  expect(screen.getByRole('status')).toHaveTextContent('有未保存的修改');
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  await userEvent.click(screen.getByRole('button', { name: '取消' }));
  expect(cancel).toHaveBeenCalledOnce();
  rerender(<ConfigurationSaveBar dirty={false} pending={false} onCancel={cancel} />);
  expect(screen.queryByRole('status')).toBeNull();
});

it('scrolls a focused setting clear of the actions when needed and leaves visible fields alone', async () => {
  const scrollBy = vi.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
  const topbar = document.createElement('header');
  topbar.id = 'topbar';
  document.body.prepend(topbar);
  let layoutChanged = () => {};
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(reveal: () => void) {
        layoutChanged = reveal;
      }
      observe() {}
      disconnect() {}
    },
  );
  const form = (dirty: boolean) => (
    <form>
      <input aria-label="visible" />
      <label className="field">
        <span>Address</span>
        <input aria-label="covered" />
      </label>
      <ConfigurationSaveBar dirty={dirty} pending={false} onCancel={() => undefined} />
    </form>
  );
  const { rerender } = render(form(false));
  const rect = (field: HTMLElement, top: number, height: number) => {
    field.getBoundingClientRect = () => new DOMRect(30, top, 200, height);
  };
  const visible = screen.getByRole('textbox', { name: 'visible' });
  const covered = screen.getByRole('textbox', { name: 'covered' });
  rect(visible, 200, 36);
  rect(covered, 564, 36);
  rect(screen.getByText('Address'), 538, 20);
  rect(topbar, 0, 56);
  try {
    covered.focus();
    rerender(form(true));
    rect(screen.getByRole('status'), 585, 60);
    await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ top: 23, behavior: 'instant' }));
    scrollBy.mockClear();
    visible.focus();
    await new Promise(requestAnimationFrame);
    expect(scrollBy).not.toHaveBeenCalled();
    rect(visible, 566, 36);
    layoutChanged();
    expect(scrollBy).toHaveBeenCalledWith({ top: 25, behavior: 'instant' });
    scrollBy.mockClear();
    rect(screen.getByText('Address'), 44, 20);
    rect(covered, 70, 36);
    covered.focus();
    await waitFor(() => expect(scrollBy).toHaveBeenCalledWith({ top: -20, behavior: 'instant' }));
    scrollBy.mockClear();
    rect(screen.getByText('Address'), -620, 20);
    rect(covered, 19, 36);
    layoutChanged();
    expect(scrollBy).toHaveBeenCalledWith({ top: -45, behavior: 'instant' });
    scrollBy.mockClear();
    screen.getByRole('button', { name: '保存' }).focus();
    await new Promise(requestAnimationFrame);
    expect(scrollBy).not.toHaveBeenCalled();
  } finally {
    topbar.remove();
    scrollBy.mockRestore();
  }
});

it('saves settings with Enter, then leaves only transient success feedback', async () => {
  let finish!: (value: AppSettings) => void;
  const calls = mockFetch(
    configurationRoutes({
      'PATCH /api/settings': () =>
        new Promise<AppSettings>((resolve) => {
          finish = resolve;
        }),
    }),
  );
  const user = userEvent.setup();
  renderWithProviders(
    <>
      <GeneralSection />
      <Toaster />
    </>,
  );
  const address = await screen.findByDisplayValue('https://shared.test/v1');
  expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
  expect(screen.queryByText('已保存')).toBeNull();
  await user.clear(address);
  await user.type(address, 'https://edited.test/v1{Enter}');
  expect(await screen.findByText('正在保存…')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  await waitFor(() => expect(finish).toBeTypeOf('function'));
  // Keep the real keyboard/request path, then advance only the feedback lifetime.
  vi.useFakeTimers();
  try {
    await act(async () => {
      finish({
        ...configSettings,
        llm: { ...configSettings.llm, base_url: 'https://edited.test/v1' },
      });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText('已保存')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '保存' })).toBeNull();
    expect(screen.queryByText('有未保存的修改')).toBeNull();
    expect(calls.filter((call) => call.method === 'PATCH')).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3499);
    });
    expect(screen.getByText('已保存')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.queryByText('已保存')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('generates independent channel identities on plain HTTP even after deleting a channel', () => {
  vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const taken = ['ch1', 'ch3'];
  const removed = newChannel(taken);
  const replacement = newChannel(taken);
  expect(removed.id).toMatch(/^ch_[a-f0-9]{24}$/);
  expect(replacement.id).toMatch(/^ch_[a-f0-9]{24}$/);
  expect(replacement.id).not.toBe(removed.id);
});

describe('cloud channel configuration', () => {
  it('edits only the selected channel, shows Images size/quality instead of inert width/height, and keeps masked keys', async () => {
    const calls = mockFetch(
      configurationRoutes({
        'PATCH /api/settings': (body: unknown) => ({ ...configSettings, ...(body as object) }),
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ChannelsSection />);
    await screen.findByDisplayValue('主力图像服务');
    expect(screen.queryByLabelText(/^宽/)).toBeNull();
    expect(screen.queryByLabelText(/^高/)).toBeNull();
    expect(screen.queryByDisplayValue('备用代理')).toBeNull();
    expect(screen.getByText('高级参数与标识').closest('details')).not.toHaveAttribute('open');
    expect(screen.getByDisplayValue('images')).toHaveAttribute('readonly');
    await user.type(screen.getByLabelText(/^输出尺寸/), '1024x1536');
    await user.type(screen.getByLabelText(/^输出质量/), 'high');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
      image_channel_edits: [
        {
          id: 'images',
          before: { size: '', quality: '' },
          after: { size: '1024x1536', quality: 'high' },
        },
      ],
    });
    expect(calls.some((c) => c.url.includes('/render') || c.url.includes('/generate'))).toBe(false);
  });

  it('switching protocol reveals only its supported controls and preserves values from other protocols', async () => {
    const calls = mockFetch(
      configurationRoutes({
        'PATCH /api/settings': (body: unknown) => ({ ...configSettings, ...(body as object) }),
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ChannelsSection />);
    await screen.findByDisplayValue('主力图像服务');
    await user.selectOptions(screen.getByLabelText(/^类型/), 'novelai');
    expect(screen.getByLabelText(/^宽/)).toHaveValue(832);
    expect(screen.queryByLabelText(/^输出尺寸/)).toBeNull();
    await expand('高级参数与标识');
    fireEvent.change(screen.getByLabelText('提示词引导（scale）'), { target: { value: '6.5' } });
    await user.clear(screen.getByLabelText('采样器'));
    await user.type(screen.getByLabelText('采样器'), 'custom_sampler');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({
      image_channel_edits: [
        {
          id: 'images',
          before: { kind: 'openai_images', scale: 5, sampler: 'k_euler_ancestral' },
          after: { kind: 'novelai', scale: 6.5, sampler: 'custom_sampler' },
        },
      ],
    });
  });

  it('renders extension channel fields from adapter metadata and persists extra options', async () => {
    const calls = mockFetch(
      configurationRoutes({
        'PATCH /api/settings': (body: unknown) => ({ ...configSettings, ...(body as object) }),
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ChannelsSection />);
    await screen.findByDisplayValue('主力图像服务');
    await user.selectOptions(screen.getByLabelText(/^类型/), 'vendor_images');
    await expand('高级参数与标识');
    await screen.findByText('Quality mode', { selector: 'label span' });
    const quality = screen
      .getByText('Quality mode', { selector: 'label span' })
      .parentElement?.querySelector('select')!;
    expect(quality).toHaveValue('draft');
    await user.selectOptions(quality, 'final');
    await user.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true));
    expect(calls.find((call) => call.method === 'PATCH')!.body).toEqual({
      image_channel_edits: [
        {
          id: 'images',
          before: { kind: 'openai_images', extra_options: { quality_mode: 'draft' } },
          after: { kind: 'vendor_images', extra_options: { quality_mode: 'final' } },
        },
      ],
    });
  });

  it('chat image channels inherit the image proxy and do not expose text AI or unsupported sizing', async () => {
    mockFetch(configurationRoutes());
    renderWithProviders(<ChannelsSection />);
    await userEvent.click(await screen.findByRole('button', { name: /备用代理/ }));
    expect(await screen.findByDisplayValue('备用代理')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^输出尺寸/)).toBeNull();
    expect(screen.queryByLabelText(/^输出质量/)).toBeNull();
    expect(
      screen.getByText('留空沿用默认图像代理。填写独立地址后使用本渠道密钥。'),
    ).toBeInTheDocument();
    expect(screen.queryByText(/文本模型 API|文本服务的密钥/)).not.toBeInTheDocument();
  });

  it('does not let a default or referenced channel be deleted and silently fall back to another service', async () => {
    mockFetch(
      configurationRoutes({ 'GET /api/settings': { ...configSettings, image_channel: 'images' } }),
    );
    renderWithProviders(<ChannelsSection />);
    await screen.findByRole('textbox', { name: /^名称/ });
    expect(screen.getByRole('button', { name: '删除渠道' })).toBeDisabled();
    expect(screen.getByLabelText(/^默认云端渠道/)).toHaveValue('images');
  });

  it('shows a load failure with retry instead of spinning forever', async () => {
    mockFetch(
      configurationRoutes({
        'GET /api/settings': () =>
          new Response(JSON.stringify({ detail: 'settings unavailable' }), { status: 503 }),
      }),
    );
    renderWithProviders(<ChannelsSection />);
    expect(await screen.findByRole('alert')).toHaveTextContent('settings unavailable');
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument();
  });

  it('retains the draft when saving fails', async () => {
    mockFetch(
      configurationRoutes({
        'PATCH /api/settings': () =>
          new Response(JSON.stringify({ detail: 'reference conflict' }), { status: 409 }),
      }),
    );
    renderWithProviders(
      <>
        <ChannelsSection />
        <Toaster />
      </>,
    );
    const name = await screen.findByDisplayValue('主力图像服务');
    fireEvent.change(name, { target: { value: '保留这个草稿' } });
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('reference conflict');
    expect(screen.getByDisplayValue('保留这个草稿')).toBeInTheDocument();
    expect(screen.getByText('有未保存的修改')).toBeInTheDocument();
  });
});

describe('ComfyUI connections', () => {
  it('saves an edited URL before checking health rather than testing the old address', async () => {
    let instance = { ...configInstance };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/instances': () => ({ instances: [instance], pool: {} }),
        'PUT /api/instances/comfy_test': (body: unknown) => (instance = body as ComfyInstance),
        'GET /api/instances/comfy_test/health': { id: 'comfy_test', ok: true, stats: {} },
      }),
    );
    renderWithProviders(<InstancesSection />);
    const address = await screen.findByDisplayValue('http://127.0.0.1:8188');
    fireEvent.change(address, { target: { value: 'http://127.0.0.1:8199' } });
    await userEvent.click(screen.getByRole('button', { name: '保存并检查连接' }));
    expect(await screen.findByText(/服务连接正常/)).toBeInTheDocument();
    const put = calls.findIndex((c) => c.method === 'PUT');
    const health = calls.findIndex((c) => c.url.endsWith('/health'));
    expect(put).toBeGreaterThan(-1);
    expect(health).toBeGreaterThan(put);
    expect(calls[put].body).toMatchObject({ base_url: 'http://127.0.0.1:8199' });
  });

  it('uses the backend capacity limit of eight and keeps multi-server settings collapsed', async () => {
    mockFetch(configurationRoutes());
    renderWithProviders(<InstancesSection />);
    await screen.findByDisplayValue('测试 ComfyUI');
    expect(screen.getByText('多服务高级选项').closest('details')).not.toHaveAttribute('open');
    await expand('多服务高级选项');
    const capacity = screen.getByLabelText(/^并发/);
    expect(capacity).toHaveAttribute('max', '8');
    fireEvent.change(capacity, { target: { value: '9' } });
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
  });
});

describe('render profiles', () => {
  it('uses one create action and can select cloud without copying another plan’s settings', async () => {
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workflows': [],
        'POST /api/profiles': (body: unknown) => body,
      }),
    );
    renderWithProviders(<ProfilesSection />);
    await userEvent.click(await screen.findByRole('button', { name: '新建方案' }));
    expect(screen.queryByRole('button', { name: '新建纯云端配置' })).toBeNull();
    fireEvent.change(screen.getByLabelText('出图方式'), { target: { value: 'cloud' } });
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({
      cloud_shape: true,
      cloud_refine: false,
      final: [],
      edits: {},
      instances: [],
      candidates: 1,
      quality_tags: [],
      negative_tags: [],
    });
  });

  it('keeps advanced stage values and overrides when editing the name', async () => {
    const stored: RenderProfile = {
      ...configProfile,
      final: [{ ...configProfile.draft[0], id: 'stage_face', kind: 'face' }],
      edits: { inpaint: { ...configProfile.draft[0], id: 'stage_inpaint', kind: 'inpaint' } },
    };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/profiles': [stored],
        'PUT /api/profiles/profile_default': (body: unknown) => body,
      }),
    );
    renderWithProviders(<ProfilesSection />);
    fireEvent.change(await screen.findByDisplayValue('测试出图配置'), {
      target: { value: '保留参数' },
    });
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const saved = calls.find((c) => c.method === 'PUT')!.body as RenderProfile;
    expect(saved.draft).toEqual(configProfile.draft);
    // Stages that are no longer edited in the UI are still saved untouched.
    expect(saved.final).toEqual(stored.final);
    expect(saved.edits).toEqual(stored.edits);
    expect(screen.queryByText('成品、修图与多阶段流程')).toBeNull();
  });

  it('labels an API hybrid explicitly and disables refinement when switching to pure cloud', async () => {
    const hybrid: RenderProfile = {
      ...configProfile,
      cloud_shape: true,
      cloud_refine: true,
      final: configProfile.draft,
    };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/profiles': [hybrid],
        'PUT /api/profiles/profile_default': (body: unknown) => body,
      }),
    );
    renderWithProviders(<ProfilesSection />);
    await screen.findByText(/此配置通过 API 启用了本地精修/);
    fireEvent.change(screen.getByLabelText('出图方式'), { target: { value: 'cloud' } });
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() =>
      expect(calls.find((call) => call.method === 'PUT')?.body).toMatchObject({
        cloud_shape: true,
        cloud_refine: false,
        final: configProfile.draft,
      }),
    );
  });
});

describe('workflow editor', () => {
  function renderSearchableWorkflows() {
    const pose = { id: 'wf_pose', name: '姿势参考' };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workflows': [configSummary, { ...configSummary, ...pose, checkpoint: 'PoseXL' }],
        'GET /api/workflows/wf_pose': { ...configWorkflow, ...pose },
        'GET /api/workflows/wf_demo/loras': { groups: [] },
      }),
    );
    renderWithProviders(
      <>
        <WorkflowsSection />
        <ConfirmHost />
      </>,
    );
    return calls;
  }

  it('shortens only the redundant built-in suffix in the list, keeping full names searchable', async () => {
    const name = '分区图生图（内置）';
    const builtin = { ...configSummary, source: 'builtin', name };
    mockFetch(
      configurationRoutes({
        'GET /api/workflows': [
          builtin,
          { ...configSummary, id: 'wf_copy', name: '副本（内置）', source: 'user' },
          { ...builtin, id: 'wf_pose', name: '姿势（需自备 OpenPose 模型）' },
        ],
        'GET /api/workflows/wf_demo': { ...configWorkflow, source: 'builtin', name },
      }),
    );
    renderWithProviders(<WorkflowsSection />);
    const label = await screen.findByText('分区图生图');
    expect(label).toHaveAttribute('title', name);
    expect(screen.getByText('副本（内置）')).toBeVisible();
    expect(screen.getByText('姿势（需自备 OpenPose 模型）')).toBeVisible();
    expect(await screen.findByLabelText('名称')).toHaveValue(name);
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索工作流或模型' }), {
      target: { value: name },
    });
    expect(label).toBeVisible();
    expect(screen.queryByText('副本（内置）')).toBeNull();
  });

  it('keeps the selected workflow open when no search results match', async () => {
    mockFetch(configurationRoutes());
    renderWithProviders(<WorkflowsSection />);
    const search = await screen.findByRole('searchbox', { name: '搜索工作流或模型' });
    const name = await screen.findByLabelText('名称');
    fireEvent.change(search, { target: { value: 'no-such-workflow' } });
    expect(screen.getByText('没有匹配项')).toBeVisible();
    const editor = screen.getByRole('region', { name: '正在编辑 · 测试工作流' });
    expect(within(editor).getByText('不在筛选结果中')).toBeVisible();
    expect(within(editor).getByRole('button', { name: '清除筛选' })).toBeEnabled();
    expect(name).toHaveValue('测试工作流');
    fireEvent.change(search, { target: { value: ' 测试工作流 ' } });
    expect(screen.queryByText('没有匹配项')).toBeNull();
    expect(screen.queryByText('不在筛选结果中')).toBeNull();
    expect(screen.queryByRole('button', { name: '清除筛选' })).toBeNull();
    expect(screen.getByRole('button', { name: /测试工作流/ })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('identifies the workflow used for a trial when only another workflow matches', async () => {
    const calls = renderSearchableWorkflows();
    await screen.findByDisplayValue('测试工作流');
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '姿势' } });
    const list = screen.getByRole('navigation', { name: '工作流列表' });
    expect(within(list).getAllByRole('button')).toHaveLength(1);
    expect(within(list).getByRole('button', { name: /姿势参考/, pressed: false })).toBeVisible();
    const editor = screen.getByRole('region', { name: '正在编辑 · 测试工作流' });
    const trial = within(editor).getByRole('button', { name: '试生成一张' });
    expect(trial).toHaveAccessibleDescription('正在编辑 · 测试工作流 不在筛选结果中');
    await userEvent.click(trial);
    expect(await screen.findByRole('dialog', { name: '试生成 · 测试工作流' })).toBeVisible();
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/workflows/wf_demo/loras')).toBe(true),
    );
    expect(calls.some((call) => call.url.includes('wf_pose'))).toBe(false);
  });

  it('keeps a draft through model search and clearing, guarding only an explicit switch', async () => {
    const user = userEvent.setup();
    renderSearchableWorkflows();
    const name = await screen.findByLabelText('名称');
    fireEvent.change(name, { target: { value: '未保存的草稿' } });
    const search = screen.getByRole('searchbox');
    await user.type(search, ' POSEXL ');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '试生成一张' })).toBeDisabled();
    await user.tab();
    expect(screen.getByRole('button', { name: /姿势参考/ })).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog', { name: '离开此页？' });
    await user.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(search).toHaveValue(' POSEXL ');
    await user.click(screen.getByRole('button', { name: '清除筛选' }));
    expect(search).toHaveFocus();
    expect(search).toHaveValue('');
    expect(screen.getByLabelText('名称')).toHaveValue('未保存的草稿');
    expect(screen.getByRole('button', { name: /测试工作流/, pressed: true })).toBeVisible();
    await user.click(screen.getByRole('button', { name: /姿势参考/ }));
    await user.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: '离开' }),
    );
    expect(await screen.findByDisplayValue('姿势参考')).toBeVisible();
    await waitFor(() => expect(screen.getByRole('button', { name: /姿势参考/ })).toHaveFocus());
    expect(screen.getByRole('button', { name: '试生成一张' })).toBeEnabled();
  });

  it('returns to the filtered workflow on Escape and after confirming a switch', async () => {
    const user = userEvent.setup();
    const calls = renderSearchableWorkflows();
    const name = await screen.findByLabelText('名称');
    fireEvent.change(name, { target: { value: '未保存的草稿' } });
    const search = screen.getByRole('searchbox');
    await user.type(search, '姿势');
    await user.tab();
    const result = screen.getByRole('button', { name: /姿势参考/ });
    expect(result).toHaveFocus();
    await user.keyboard('{Enter}');
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('button', { name: '取消' })).toHaveFocus();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(result).toHaveFocus());
    expect(name).toHaveValue('未保存的草稿');
    expect(search).toHaveValue('姿势');

    await user.keyboard('{Enter}{Tab}');
    expect(screen.getByRole('button', { name: '离开' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(await screen.findByDisplayValue('姿势参考')).toBeVisible();
    await waitFor(() => expect(result).toHaveFocus());
    expect(result).toHaveAttribute('aria-pressed', 'true');
    expect(search).toHaveValue('姿势');
    await user.tab();
    expect(screen.getByRole('separator', { name: /工作流列表/ })).toHaveFocus();
    expect(calls.some((call) => call.method !== 'GET')).toBe(false);
  });

  it('keeps search outside the scrolling results and reveals the selection on Escape', async () => {
    vi.stubGlobal('innerWidth', 740);
    renderSearchableWorkflows();
    const search = await screen.findByRole('searchbox', { name: '搜索工作流或模型' });
    const results = document.getElementById(search.getAttribute('aria-controls')!)!;
    expect(results).not.toContainElement(search);
    const last = within(results).getByRole('button', { name: /姿势参考/ });
    await userEvent.click(last);
    await screen.findByDisplayValue('姿势参考');
    await userEvent.click(search);
    results.scrollTop = 120;
    fireEvent.change(search, { target: { value: '姿势' } });
    expect(results.scrollTop).toBe(0);
    fireEvent.keyDown(search, { key: 'Escape', isComposing: true });
    expect(search).toHaveValue('姿势');
    Object.defineProperty(last, 'offsetTop', { value: 120 });
    await userEvent.keyboard('{Escape}');
    expect(search).toHaveValue('');
    expect(search).toHaveFocus();
    expect(last).toHaveAttribute('aria-pressed', 'true');
    expect(results.scrollTop).toBe(120);
  });

  it('saves mappings without dropping advanced values, one-to-many mappings, notes or frontend state', async () => {
    let doc = structuredClone(configWorkflow);
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workflows/wf_demo': () => doc,
        'PATCH /api/workflows/wf_demo': (body: unknown) => (doc = { ...doc, ...(body as object) }),
      }),
    );
    renderWithProviders(<WorkflowsSection />);
    const prompt = await screen.findByLabelText(/^正向提示词/);
    await userEvent.click(prompt);
    await userEvent.click(screen.getByRole('option', { name: '#7 · CLIPTextEncode → text' }));
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const body = calls.find((c) => c.method === 'PATCH')!.body as Partial<WorkflowDocument>;
    expect(body.config).toMatchObject({
      ...configWorkflow.config,
      mapping: { ...configWorkflow.config.mapping, prompt: '/7/inputs/text' },
    });
    expect(body.notes).toBe('Keep these notes');
    expect(body).not.toHaveProperty('graph');
  });

  it('does not let malformed JSON be saved', async () => {
    const calls = mockFetch(configurationRoutes());
    renderWithProviders(<WorkflowsSection />);
    await screen.findByDisplayValue('测试工作流');
    await expand('编辑 JSON');
    fireEvent.change(screen.getByLabelText('高级映射与参数 JSON'), {
      target: { value: '{ invalid' },
    });
    expect(screen.getByLabelText('高级映射与参数 JSON')).toBeInvalid();
    expect(screen.getByRole('alert')).toHaveTextContent('JSON');
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('keeps one JSON entry, preserves drafts between views, and blocks exporting unsaved edits', async () => {
    const calls = mockFetch(configurationRoutes());
    renderWithProviders(<WorkflowsSection />);
    await screen.findByDisplayValue('测试工作流');
    expect(screen.queryByText('查看提交数据')).toBeNull();
    expect(screen.queryByText('查看完整绑定报告')).toBeNull();
    expect(screen.queryByText('工作流备注')).toBeNull();
    await expand('编辑 JSON');
    const config = `${JSON.stringify(configWorkflow.config)} `;
    fireEvent.change(screen.getByLabelText('高级映射与参数 JSON'), { target: { value: config } });
    await userEvent.click(screen.getByRole('button', { name: '节点图' }));
    expect(screen.getByLabelText('原始工作流 JSON')).not.toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: '参数配置' }));
    expect(screen.getByLabelText('高级映射与参数 JSON')).toHaveValue(config);
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: '尚未保存的修改' } });
    await userEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '导出工作流与映射' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('menuitem', { name: '复制' })).toHaveAttribute('aria-disabled', 'true');
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('keeps built-in graphs read-only while leaving their mappings editable', async () => {
    mockFetch(
      configurationRoutes({
        'GET /api/workflows': [{ ...configSummary, source: 'builtin' }],
        'GET /api/workflows/wf_demo': { ...configWorkflow, source: 'builtin' },
      }),
    );
    renderWithProviders(<WorkflowsSection />);
    await screen.findByDisplayValue('测试工作流');
    await expand('编辑 JSON');
    await userEvent.click(screen.getByRole('button', { name: '节点图' }));
    expect(screen.getByLabelText('原始工作流 JSON')).toHaveAttribute('readonly');
    expect(screen.getByLabelText(/^正向提示词/)).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '更多' }));
    expect(screen.getByRole('menuitem', { name: '删除工作流' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
  });

  it('diagnosis chooses a real server immediately instead of starting with an unusable blank selection', async () => {
    const calls = mockFetch(
      configurationRoutes({
        'POST /api/workflows/wf_demo/diagnose': {
          ok: true,
          instance: 'comfy_test',
          missing_nodes: [],
          missing_models: [],
          invalid_values: [],
          models: {},
        },
      }),
    );
    renderWithProviders(<WorkflowsSection />);
    await userEvent.click(await screen.findByRole('button', { name: '检查依赖' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByLabelText('检查哪台 ComfyUI')).toHaveValue('comfy_test');
    await userEvent.click(within(dialog).getByRole('button', { name: '检查依赖' }));
    await waitFor(() =>
      expect(
        calls.some((c) => c.url === '/api/workflows/wf_demo/diagnose?instance_id=comfy_test'),
      ).toBe(true),
    );
  });
});

it('guards query-string tab changes, and cancel keeps the channel draft in place', async () => {
  mockFetch(configurationRoutes());
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const router = createMemoryRouter(
    [
      {
        path: '/engine',
        element: (
          <>
            <EnginePage />
            <ConfirmHost />
          </>
        ),
      },
    ],
    { initialEntries: ['/engine?tab=channels'] },
  );
  render(
    <QueryClientProvider client={client}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  fireEvent.change(await screen.findByDisplayValue('主力图像服务'), {
    target: { value: '仍在编辑' },
  });
  await userEvent.click(screen.getByRole('tab', { name: /高级出图方案/ }));
  const dialog = await screen.findByRole('dialog', { name: '离开此页？' });
  await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
  expect(router.state.location.search).toBe('?tab=channels');
  expect(screen.getByDisplayValue('仍在编辑')).toBeInTheDocument();
  await userEvent.click(screen.getByRole('tab', { name: /高级出图方案/ }));
  await userEvent.click(
    within(await screen.findByRole('dialog')).getByRole('button', { name: '离开' }),
  );
  await waitFor(() => expect(router.state.location.search).toBe('?tab=profiles'));
});

function RefetchSettings() {
  const client = useQueryClient();
  return (
    <button onClick={() => void client.invalidateQueries({ queryKey: ['settings'] })}>
      refetch
    </button>
  );
}

it('background settings refresh does not overwrite an unsaved text API draft', async () => {
  let settings = structuredClone(configSettings);
  mockFetch(configurationRoutes({ 'GET /api/settings': () => settings }));
  renderWithProviders(
    <>
      <GeneralSection />
      <RefetchSettings />
    </>,
  );
  fireEvent.change(await screen.findByDisplayValue('https://shared.test/v1'), {
    target: { value: 'https://draft.test/v1' },
  });
  settings = { ...settings, llm: { ...settings.llm, base_url: 'https://refetched.test/v1' } };
  await userEvent.click(screen.getByRole('button', { name: 'refetch' }));
  await waitFor(() =>
    expect(screen.getByDisplayValue('https://draft.test/v1')).toBeInTheDocument(),
  );
});

it.each(['http://127.0.0.1:8188', 'https://provider.test/v1'])('accepts HTTP base URL %s', (url) =>
  expect(validHttpUrl(url)).toBe(true),
);
it.each([
  'file:///tmp/key',
  'https://user:secret@provider.test/v1',
  'javascript:alert(1)',
  'https://provider.test/v1?token=secret',
])('rejects unsafe or misplaced credential URL %s', (url) => expect(validHttpUrl(url)).toBe(false));
it.each(['[]', 'null', '"string"'])('requires a JSON object, not %s', (value) =>
  expect(() => jsonObject(value)).toThrow(),
);
