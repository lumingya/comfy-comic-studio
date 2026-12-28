import { useQueryClient } from '@tanstack/react-query';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { KitImport, KitInspection } from '../../api/creationKits';
import { keys } from '../../api/keys';
import type { AssemblyPreview } from '../../api/workshop';
import { setLocale } from '../../i18n';
import {
  configInstance,
  configProfile,
  configSettings,
  configurationRoutes,
} from '../../test/configuration';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { CreationKitImport, CreationKitImportPreview } from './CreationKitImport';
import { ExportPicker } from './ExportPicker';
import AssembleDialog from './AssembleDialog';

const file = () => new File(['opaque archive'], 'sample.mio-kit.zip', { type: 'application/zip' });
const kitReport: KitInspection = {
  title: 'Rainy stories',
  sha256: 'a'.repeat(64),
  episodes: [{ id: 'old_board', title: 'Rainy street', panels: 2 }],
  presets: [{ id: 'old_preset', title: 'Watercolor' }],
  profiles: [{ id: 'old_profile', name: 'Mixed profile' }],
  workflows: [{ id: 'old_workflow', name: 'Custom workflow' }],
  external: [{ profile_id: 'old_profile', local: true, cloud: true }],
  asset_count: 2,
  warnings: ['independent_copy', 'service_binding', 'Server inspection warning'],
};
const fail = () => new Response(JSON.stringify({ detail: 'offline' }), { status: 503 });

function kitFetch(extra: Record<string, unknown> = {}, report = kitReport) {
  const calls = mockFetch(configurationRoutes(extra));
  const dispatch = globalThis.fetch;
  const inspections: Request[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init);
    if (new URL(request.url).pathname === '/api/creation-kits/inspect') {
      inspections.push(request);
      return new Response(JSON.stringify(report), {
        headers: { 'content-type': 'application/json' },
      });
    }
    return dispatch(input, init);
  });
  return { calls, inspections };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('creation kit import', () => {
  it('keeps the original import action and opens kit preview without saving', async () => {
    const { calls, inspections } = kitFetch();
    const legacy = vi.fn();
    const { container } = renderWithProviders(
      <CreationKitImport label="导入" legacyLabel="分镜 JSON" onLegacy={legacy} />,
    );
    await userEvent.click(screen.getByRole('button', { name: '导入' }));
    await userEvent.click(screen.getByRole('menuitem', { name: '分镜 JSON' }));
    expect(legacy).toHaveBeenCalledOnce();
    const input = container.querySelector<HTMLInputElement>('input[accept=".zip"]')!;
    await userEvent.upload(input, file());
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText('1 份分镜 · 1 份预设 · 2 个引用素材');
    expect(within(dialog).getByText('查看套装明细').closest('details')).not.toHaveAttribute('open');
    expect(within(dialog).getByRole('button', { name: '确认导入' })).toBeDisabled();
    await userEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(inspections).toHaveLength(1);
    expect(calls).toHaveLength(0);
  });

  it('uses independent English counts for each kind of content and each storyboard', async () => {
    kitFetch(
      {},
      {
        ...kitReport,
        episodes: [{ ...kitReport.episodes[0], panels: 1 }],
        asset_count: 1,
      },
    );
    await setLocale('en');
    const preview = renderWithProviders(
      <CreationKitImportPreview file={file()} onClose={vi.fn()} />,
    );
    try {
      await screen.findByText('1 storyboard · 1 preset · 1 referenced asset');
      await userEvent.click(screen.getByText('View kit details'));
      expect(screen.getByText('Rainy street · 1 panel')).toBeVisible();
    } finally {
      preview.unmount();
      await setLocale('zh-CN');
    }
  });

  it('does not load service lists when the kit needs no bindings or the user defers them', async () => {
    const { calls } = kitFetch(
      { 'GET /api/instances': fail, 'GET /api/settings': fail },
      { ...kitReport, external: [] },
    );
    const preview = renderWithProviders(
      <CreationKitImportPreview file={file()} onClose={vi.fn()} />,
    );
    await screen.findByTitle(kitReport.title);
    expect(screen.getByRole('button', { name: '确认导入' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls).toEqual([]);
    preview.unmount();

    const deferred = kitFetch({ 'GET /api/instances': fail, 'GET /api/settings': fail });
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={vi.fn()} />);
    await userEvent.selectOptions(await screen.findByLabelText('Mixed profile'), 'unbound');
    expect(screen.getByRole('button', { name: '确认导入' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(deferred.calls).toEqual([]);
  });

  it('distinguishes a pending local lookup from a failure and retries without reading channels', async () => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const read = vi
      .fn()
      .mockReturnValueOnce(pending)
      .mockReturnValue({ instances: [configInstance], pool: {} });
    const { calls } = kitFetch(
      { 'GET /api/instances': read },
      {
        ...kitReport,
        external: [{ ...kitReport.external[0], cloud: false }],
      },
    );
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={vi.fn()} />);
    expect(await screen.findByRole('option', { name: '选择本地 ComfyUI' })).toHaveValue('bind');
    await userEvent.selectOptions(await screen.findByLabelText('Mixed profile'), 'bind');
    const submit = screen.getByRole('button', { name: '确认导入' });
    expect(await screen.findByRole('status')).toHaveTextContent('加载中');
    expect(screen.queryByText(/暂无已启用/)).toBeNull();
    expect(submit).toBeDisabled();
    finish(fail());
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.queryByText(/暂无已启用/)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '重试' }));
    await userEvent.click(await screen.findByLabelText('测试 ComfyUI'));
    expect(submit).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(calls.map((c) => c.url)).toEqual(['/api/instances', '/api/instances']);
  });

  it('shows an empty cloud list only after a successful response, and clears a previous error on deferral', async () => {
    const read = vi.fn().mockImplementationOnce(fail).mockReturnValue({ image_channels: [] });
    const { calls } = kitFetch(
      { 'GET /api/settings': read },
      {
        ...kitReport,
        external: [{ ...kitReport.external[0], local: false }],
      },
    );
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={vi.fn()} />);
    const mode = await screen.findByLabelText('Mixed profile');
    expect(within(mode).getByRole('option', { name: '选择云端渠道' })).toHaveValue('bind');
    await userEvent.selectOptions(mode, 'bind');
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.queryByText(/暂无已保存/)).toBeNull();
    await userEvent.selectOptions(mode, 'unbound');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '确认导入' })).toBeEnabled();
    await userEvent.selectOptions(mode, 'bind');
    expect(await screen.findByText(/暂无已保存的云端渠道/)).toBeVisible();
    expect(screen.queryByRole('combobox', { name: '云端渠道' })).toBeNull();
    expect(screen.getByRole('button', { name: '确认导入' })).toBeDisabled();
    expect(calls.map((c) => c.url)).toEqual(['/api/settings', '/api/settings']);
  });

  it('keeps a long kit name out of the fixed header and exposes the full title in details', async () => {
    const title = '雨停以后，信会抵达' + '沿河的老邮局'.repeat(12) + ' · 📮完结篇';
    kitFetch({}, { ...kitReport, title, presets: [], workflows: [] });
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={vi.fn()} />);
    const dialog = await screen.findByRole('dialog', { name: '导入创作套装' });
    const summary = await within(dialog).findByTitle(title);
    expect(summary.querySelector('[aria-hidden]')?.textContent).toMatch(/^雨停以后.*….*📮完结篇$/);
    expect(summary.querySelector('.sr-only')).toHaveTextContent(title);
    const label = within(dialog).getByText('查看套装明细');
    await userEvent.click(label);
    const details = within(label.closest('details')!);
    expect(details.getByText(title)).toBeVisible();
    expect(details.getByText(/Rainy street · 2 幕/)).toBeVisible();
    expect(details.queryByText('随包预设')).toBeNull();
    expect(details.queryByText('工作流')).toBeNull();
    expect(details.getByText(/导入会创建独立副本/)).toBeVisible();
    expect(details.getByText(/出图服务需要重新选择/)).toBeVisible();
    expect(details.getByText('Server inspection warning')).toBeVisible();
    expect(screen.getByRole('option', { name: '选择本地 ComfyUI 和云端渠道' })).toHaveValue('bind');
    expect(within(dialog).getByRole('button', { name: '确认导入' })).toBeDisabled();
  });

  it('requires both local and cloud bindings for a hybrid profile and excludes disabled instances', async () => {
    const { calls } = kitFetch({
      'GET /api/instances': {
        instances: [
          configInstance,
          { ...configInstance, id: 'off', name: 'Disabled server', enabled: false },
        ],
        pool: {},
      },
      'POST /api/creation-kits/import': {
        series_id: 'kit_new',
        episode_ids: ['board_new'],
        preset_ids: ['preset_new'],
        id_map: {},
        unbound_profile_ids: [],
      },
    });
    const close = vi.fn();
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={close} />);
    await userEvent.selectOptions(await screen.findByLabelText('Mixed profile'), 'bind');
    expect(screen.queryByLabelText('Disabled server')).toBeNull();
    const submit = screen.getByRole('button', { name: '确认导入' });
    expect(submit).toBeDisabled();
    await userEvent.click(screen.getByLabelText('测试 ComfyUI'));
    expect(submit).toBeDisabled();
    await userEvent.selectOptions(screen.getByLabelText('云端渠道'), 'images');
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    await waitFor(() => expect(close).toHaveBeenCalled());
    const body = calls.find((call) => call.url === '/api/creation-kits/import')?.body as KitImport;
    expect(body.profiles).toEqual({
      old_profile: { instances: ['comfy_test'], cloud_channel: 'images' },
    });
    expect(atob(body.archive_base64)).toBe('opaque archive');
    expect(body.idempotency_key).toEqual(expect.any(String));
  });

  it('keeps missing services identifiable after a rejected binding and never auto-selects replacements', async () => {
    const backup = { ...configInstance, id: 'backup', name: '本机备用' };
    const instances = vi
      .fn()
      .mockReturnValueOnce({ instances: [configInstance, backup], pool: {} })
      .mockReturnValue({ instances: [backup], pool: {} });
    const settings = vi
      .fn()
      .mockReturnValueOnce(configSettings)
      .mockReturnValue({
        ...configSettings,
        image_channels: configSettings.image_channels?.slice(1),
      });
    const submitImport = vi
      .fn()
      .mockReturnValueOnce(
        new Response(JSON.stringify({ detail: '所选实例已停用' }), { status: 400 }),
      )
      .mockReturnValue({ series_id: 'new_kit', unbound_profile_ids: [] });
    kitFetch({
      'GET /api/instances': instances,
      'GET /api/settings': settings,
      'POST /api/creation-kits/import': submitImport,
    });
    const close = vi.fn();
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={close} />);
    await userEvent.selectOptions(await screen.findByLabelText('Mixed profile'), 'bind');
    await userEvent.click(await screen.findByLabelText('测试 ComfyUI'));
    await userEvent.click(screen.getByLabelText('本机备用'));
    const channel = screen.getByLabelText('云端渠道');
    await userEvent.selectOptions(channel, 'images');
    const submit = screen.getByRole('button', { name: '确认导入' });
    await userEvent.click(submit);
    const missing = await screen.findByRole('checkbox', { name: /测试 ComfyUI.*不可用/ });
    expect(missing).toBeChecked();
    expect(screen.getByLabelText('本机备用')).toBeChecked();
    expect(await screen.findByText(/主力图像服务.*不可用/)).toBeVisible();
    expect(channel).toHaveValue('');
    expect(submit).toBeDisabled();
    await userEvent.selectOptions(channel, 'chat');
    expect(submit).toBeDisabled();
    await userEvent.click(missing);
    expect(screen.queryByText(/已不可用/)).toBeNull();
    expect(submit).toBeEnabled();
    expect(submitImport).toHaveBeenCalledOnce();
    await userEvent.click(submit);
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(submitImport.mock.calls[1][0].profiles).toEqual({
      old_profile: { instances: ['backup'], cloud_channel: 'chat' },
    });
    expect(instances).toHaveBeenCalledTimes(2);
    expect(settings).toHaveBeenCalledTimes(2);
  });

  it('allows explicit pending configuration and reuses a failed import intent until bindings change', async () => {
    const { calls } = kitFetch({ 'POST /api/creation-kits/import': fail });
    renderWithProviders(<CreationKitImportPreview file={file()} onClose={vi.fn()} />);
    const mode = await screen.findByLabelText('Mixed profile');
    await userEvent.selectOptions(mode, 'unbound');
    const submit = screen.getByRole('button', { name: '确认导入' });
    const sent = () =>
      calls
        .filter((call) => call.url === '/api/creation-kits/import')
        .map((call) => call.body as KitImport);
    await userEvent.click(submit);
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(submit).toBeEnabled();
    await userEvent.click(submit);
    await waitFor(() => {
      expect(sent()).toHaveLength(2);
      expect(submit).toBeEnabled();
    });
    expect(sent()[0].profiles).toEqual({ old_profile: { unbound: true } });
    expect(sent()[1].idempotency_key).toBe(sent()[0].idempotency_key);
    await userEvent.selectOptions(mode, 'bind');
    await userEvent.click(screen.getByLabelText('测试 ComfyUI'));
    await userEvent.selectOptions(screen.getByLabelText('云端渠道'), 'chat');
    await userEvent.click(submit);
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(sent()[2].idempotency_key).not.toBe(sent()[1].idempotency_key);
  });
});

const preset = (id: string) => ({ id, title: id, entries: [], groups: [], bindings: [] });
const kit = {
  ...series,
  id: 'kit_new',
  kind: 'kit' as const,
  title: 'Imported kit',
  presets: [preset('kit_preset')],
  default_profile_id: 'kit_profile',
};
const assemblyReport: AssemblyPreview = {
  title: 'Ready',
  storyboard_id: 'kit_board',
  profile_id: 'kit_profile',
  preset_ids: ['kit_preset'],
  panels: [
    {
      panel_id: 'kit_panel',
      title: 'Kit panel',
      order: 0,
      profile_id: 'kit_profile',
      dialect: 'tags',
      positive: 'SERVER COMPOSED',
      negative: '',
      dialogues: [],
      lettering_mode: 'local',
      lettering_texts: [],
      variables: [],
    },
  ],
};
const assemblyRoutes = () =>
  configurationRoutes({
    'GET /api/creation-kits': [kit],
    'GET /api/series/kit_new': kit,
    'GET /api/workshop': { ...series, id: 'ws', presets: [preset('workshop_preset')] },
    'GET /api/series/ws/episodes': {
      items: [{ id: 'ws_board', title: 'Workshop story', panel_count: 1 }],
    },
    'GET /api/episodes/ws_board': { ...episode, id: 'ws_board' },
    'GET /api/series/kit_new/episodes': {
      items: [{ id: 'kit_board', title: 'Kit story', panel_count: 2 }],
    },
    'GET /api/episodes/kit_board': { ...episode, id: 'kit_board', series_id: 'kit_new' },
    'GET /api/profiles': [
      configProfile,
      { ...configProfile, id: 'kit_profile', name: 'Kit profile', binding_required: true },
    ],
    'POST /api/creation-kits/kit_new/preview': assemblyReport,
  });
const next = () => fireEvent.click(screen.getByRole('button', { name: '下一步' }));

describe('kit assembly source', () => {
  it('keeps the original kit name in the native menu and preserves complete suffix characters', async () => {
    const title = '雨停以后，沿岸的灯一盏接一盏亮起 · 👩🏽‍🎨完结篇';
    const longKit = { ...kit, title };
    mockFetch({
      ...assemblyRoutes(),
      'GET /api/creation-kits': [longKit],
      'GET /api/series/kit_new': longKit,
    });
    renderWithProviders(
      <AssembleDialog onClose={vi.fn()} />,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    const source = screen.getByRole('combobox', { name: '分镜来源' });
    expect(await within(source).findByRole('option', { name: title })).toHaveValue('kit_new');
    expect(source).toHaveAttribute('title', title);
    const display = source.nextElementSibling!;
    expect(display).toHaveAttribute('aria-hidden', 'true');
    expect(display.lastElementChild).toHaveTextContent('👩🏽‍🎨完结篇');
    expect(display.textContent).toBe(title);
    await userEvent.selectOptions(source, '');
    expect(source).not.toHaveAttribute('title');
    expect(source.nextElementSibling).toBeNull();
  });

  it('only offers a preset step for sources with available presets', async () => {
    const emptyKit = { ...kit, presets: [] };
    const calls = mockFetch({
      ...assemblyRoutes(),
      'GET /api/creation-kits': [emptyKit],
      'GET /api/series/kit_new': emptyKit,
      'POST /api/creation-kits/kit_new/preview': { ...assemblyReport, preset_ids: [] },
    });
    renderWithProviders(
      <AssembleDialog onClose={vi.fn()} />,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    await screen.findByText('此方案尚未绑定出图服务');
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    next();
    expect(screen.getByText('第 2 / 2 步')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '开始生成' })).toHaveAccessibleDescription(
      '服务未绑定，可稍后生成。',
    );
    expect(screen.getByRole('button', { name: '稍后生成' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '开始生成' })).toBeDisabled();
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith('/kit_new/preview'))?.body).toMatchObject({
        preset_ids: [],
      }),
    );
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: '' } });
    await screen.findByRole('option', { name: /Workshop story/ });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    expect(screen.getByText('第 1 / 3 步')).toBeInTheDocument();
    next();
    expect(screen.getByRole('heading', { name: '选择预设' })).toBeVisible();
    expect(screen.getByRole('checkbox', { name: /workshop_preset/ })).not.toBeChecked();
  });

  it('returns to the service picker without losing the reviewed title or selected presets', async () => {
    const calls = mockFetch(assemblyRoutes());
    const user = userEvent.setup();
    renderWithProviders(
      <AssembleDialog onClose={vi.fn()} />,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    await screen.findByText('此方案尚未绑定出图服务');
    next();
    fireEvent.click(screen.getByRole('checkbox', { name: /kit_preset/ }));
    next();
    fireEvent.change(screen.getByLabelText('画册名称'), { target: { value: '雨后的站台' } });
    const changeRoute = screen.getByRole('button', { name: '更换服务' });
    changeRoute.focus();
    await user.keyboard('{Enter}');
    const picker = screen.getByLabelText('出图工作流或云端服务');
    expect(picker).toHaveFocus();
    await user.selectOptions(picker, 'workflow:wf_demo');
    next();
    expect(screen.getByRole('checkbox', { name: /kit_preset/ })).toBeChecked();
    next();
    expect(screen.getByLabelText('画册名称')).toHaveValue('雨后的站台');
    expect(screen.queryByRole('button', { name: '更换服务' })).toBeNull();
    expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled();
    expect(calls.some((call) => call.url.endsWith('/assemble'))).toBe(false);
  });

  it('tracks binding changes and distinguishes a removed service while reviewing', async () => {
    mockFetch(assemblyRoutes());
    function RefreshProfiles() {
      const client = useQueryClient();
      return (
        <>
          <button
            onClick={() =>
              client.setQueryData(keys.profiles, [{ ...configProfile, id: 'kit_profile' }])
            }
          >
            Bind profile
          </button>
          <button onClick={() => client.setQueryData(keys.profiles, [])}>Remove profile</button>
        </>
      );
    }
    renderWithProviders(
      <>
        <AssembleDialog onClose={vi.fn()} />
        <RefreshProfiles />
      </>,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    await screen.findByText('此方案尚未绑定出图服务');
    next();
    next();
    const start = screen.getByRole('button', { name: '开始生成' });
    expect(start).toBeDisabled();
    fireEvent.click(screen.getByText('Bind profile'));
    await waitFor(() => expect(start).toBeEnabled());
    expect(screen.queryByRole('button', { name: '更换服务' })).toBeNull();
    fireEvent.click(screen.getByText('Remove profile'));
    await screen.findByText('所选出图服务暂不可用。');
    expect(start).toBeDisabled();
    expect(screen.queryByText('服务未绑定，可稍后生成。')).toBeNull();
  });

  it('reuses an imported kit with server preview and its own profile, including pending configuration', async () => {
    const calls = mockFetch({
      ...assemblyRoutes(),
      'POST /api/creation-kits/kit_new/assemble': { series, episode },
    });
    renderWithProviders(
      <AssembleDialog onClose={vi.fn()} />,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    await screen.findByRole('option', { name: /Kit story/ });
    expect(screen.getByLabelText('分镜来源')).toHaveValue('kit_new');
    await screen.findByText('此方案尚未绑定出图服务');
    expect(screen.getByRole('combobox', { name: '出图工作流或云端服务' })).toHaveValue(
      'profile:kit_profile',
    );
    next();
    expect(screen.getByRole('checkbox', { name: /kit_preset/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: /kit_preset/ }));
    expect(screen.queryByRole('checkbox', { name: /workshop_preset/ })).toBeNull();
    next();
    await screen.findByText('已核对 1 幕，没有未解决的变量。');
    await screen.findByRole('tab', { name: /01/ });
    expect(screen.getByRole('link', { name: /在新标签页编辑分镜原稿/ })).toHaveAttribute(
      'href',
      '/workshop/story/kit_board?frame=kit_panel&kit=kit_new',
    );
    expect(screen.getByText('SERVER COMPOSED')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.some((call) => call.url.endsWith('/kit_new/assemble'))).toBe(true),
    );
    const body = calls.find((call) => call.url.endsWith('/kit_new/assemble'))?.body;
    expect(body).toMatchObject({
      episode_id: 'kit_board',
      preset_ids: ['kit_preset'],
      variables: {},
      idempotency_key: expect.any(String),
    });
    expect(body).toHaveProperty('generation.profile_id', 'kit_profile');
    expect(calls.some((call) => call.url === '/api/workshop/assemble')).toBe(false);
    expect(
      calls.some((call) => call.url.includes('/render') || call.url.includes('/generate')),
    ).toBe(false);
  });

  it('clears selections, titles and intent keys when changing sources and preserves retries within a source', async () => {
    const calls = mockFetch({
      ...assemblyRoutes(),
      'POST /api/creation-kits/kit_new/assemble': fail,
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /Workshop story/ });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    next();
    next();
    fireEvent.change(screen.getByLabelText('画册名称'), { target: { value: 'Workshop draft' } });
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: 'kit_new' } });
    await screen.findByRole('option', { name: /Kit story/ });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    next();
    next();
    expect(screen.getByLabelText('画册名称')).not.toHaveValue('Workshop draft');
    const submit = screen.getByRole('button', { name: '稍后生成' });
    const sent = () =>
      calls
        .filter((call) => call.url.endsWith('/kit_new/assemble'))
        .map(
          (call) =>
            call.body as { idempotency_key: string; episode_id: string; preset_ids: string[] },
        );
    fireEvent.click(submit);
    await waitFor(() => {
      expect(sent()).toHaveLength(1);
      expect(submit).toBeEnabled();
    });
    fireEvent.click(submit);
    await waitFor(() => {
      expect(sent()).toHaveLength(2);
      expect(submit).toBeEnabled();
    });
    expect(sent()[0].idempotency_key).toBe(sent()[1].idempotency_key);
    expect(sent()[0].preset_ids).toEqual([]);
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: '' } });
    await screen.findByRole('option', { name: /Workshop story/ });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    next();
    expect(screen.getByRole('checkbox', { name: /workshop_preset/ })).not.toBeChecked();
    expect(screen.queryByRole('checkbox', { name: /kit_preset/ })).toBeNull();
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: 'kit_new' } });
    await screen.findByRole('option', { name: /Kit story/ });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
    next();
    next();
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(sent()[2].idempotency_key).not.toBe(sent()[1].idempotency_key);
  });

  it('uses a chosen cloud profile for kit preview and assembly without changing the kit', async () => {
    const cloud = {
      ...configProfile,
      id: 'cloud',
      name: 'Cloud profile',
      cloud_shape: true,
      cloud_channel: 'images',
    };
    const calls = mockFetch({
      ...assemblyRoutes(),
      'GET /api/profiles': [
        configProfile,
        { ...configProfile, id: 'kit_profile', name: 'Kit profile' },
        cloud,
      ],
      'POST /api/creation-kits/kit_new/assemble': { series, episode },
    });
    renderWithProviders(
      <AssembleDialog onClose={vi.fn()} />,
      '/workshop/assembly?new=1&kit=kit_new',
    );
    await screen.findByRole('option', { name: /Kit story/ });
    await waitFor(() =>
      expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue('profile:kit_profile'),
    );
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'profile:cloud' },
    });
    expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue('profile:cloud');
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: '' } });
    await screen.findByRole('option', { name: /Workshop story/ });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue(''));
    fireEvent.change(screen.getByLabelText('分镜来源'), { target: { value: 'kit_new' } });
    await screen.findByRole('option', { name: /Kit story/ });
    await waitFor(() =>
      expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue('profile:kit_profile'),
    );
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'profile:cloud' },
    });
    next();
    next();
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith('/kit_new/preview'))?.body).toMatchObject({
        generation: { profile_id: 'cloud' },
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith('/kit_new/assemble'))?.body).toMatchObject({
        generation: { profile_id: 'cloud' },
      }),
    );
    expect(calls.some((call) => call.method === 'PATCH' || call.method === 'PUT')).toBe(false);
  });
});

it('exports selected storyboards and presets through the kit API without creating documents', async () => {
  const fullTitle = '春'.repeat(119) + '📮返程';
  const calls = mockFetch(
    configurationRoutes({
      'GET /api/series/source': {
        ...series,
        id: 'source',
        title: fullTitle,
        presets: [preset('A'), preset('B')],
      },
      'POST /api/creation-kits/export': new Response('archive', {
        headers: { 'content-type': 'application/zip', 'content-disposition': 'attachment' },
      }),
    }),
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = vi.fn(() => 'blob:test');
      static revokeObjectURL = vi.fn();
    },
  );
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  renderWithProviders(
    <ExportPicker
      title="Export"
      noun="分镜"
      items={[
        { id: 'first', title: 'First', meta: '' },
        { id: 'second', title: 'Second', meta: '' },
      ]}
      current="first"
      kit={{ seriesId: 'source' }}
      onExport={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  await userEvent.selectOptions(screen.getByLabelText('导出格式'), 'kit');
  await userEvent.click(await screen.findByLabelText('B'));
  await userEvent.click(screen.getByLabelText('Second'));
  expect(screen.getByLabelText('套装名称')).toHaveValue('');
  expect(screen.getByLabelText('套装名称')).toHaveAttribute('placeholder', fullTitle);
  const user = userEvent.setup();
  await user.click(screen.getByLabelText('套装名称'));
  await user.paste(fullTitle);
  await userEvent.click(screen.getByRole('button', { name: '导出创作套装' }));
  await waitFor(() =>
    expect(calls.some((call) => call.url === '/api/creation-kits/export')).toBe(true),
  );
  expect(calls.filter((call) => call.method !== 'GET')).toEqual([
    {
      method: 'POST',
      url: '/api/creation-kits/export',
      body: {
        series_id: 'source',
        episode_ids: ['first', 'second'],
        preset_ids: ['B'],
        title: '春'.repeat(119) + '📮',
      },
    },
  ]);
});
