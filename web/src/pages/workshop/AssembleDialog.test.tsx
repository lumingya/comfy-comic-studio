import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssembleVars, AssemblyPreview, Preset } from '../../api/workshop';
import { configProfile, configSettings, configurationRoutes } from '../../test/configuration';
import { episode, series } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { workflowLoras } from '../../test/workflowLoras';
import AssembleDialog from './AssembleDialog';

const preset = (id: string): Preset => ({
  id,
  title: id,
  groups: [],
  bindings: [],
  entries: [],
});
const routes = () =>
  configurationRoutes({
    'GET /api/workshop': { ...series, id: 'ws', presets: [preset('Alpha'), preset('Beta')] },
    'GET /api/series/ws/episodes': { items: [{ id: 'sb', title: 'Story', panel_count: 1 }] },
    'GET /api/episodes/sb': { ...episode, id: 'sb' },
  });
const report = (body: AssembleVars): AssemblyPreview => ({
  title: body.title,
  storyboard_id: body.storyboard_id,
  profile_id: '',
  preset_ids: body.preset_ids,
  panels: [
    {
      panel_id: 'frame',
      title: 'A rainy scene',
      order: 0,
      profile_id: '',
      dialect: 'tags',
      positive: Object.hasOwn(body.variables ?? {}, 'weather')
        ? `SERVER ${body.variables!.weather}`
        : 'SERVER {weather}',
      negative: 'SERVER negative',
      dialogues: ['SERVER dialogue'],
      lettering_mode: 'local',
      lettering_texts: [],
      variables: [
        {
          key: 'weather',
          field: 'overrides.raw_prompt',
          value: body.variables?.weather ?? null,
          source: Object.hasOwn(body.variables ?? {}, 'weather') ? 'request' : 'missing',
          source_id: null,
          source_title: null,
          status: Object.hasOwn(body.variables ?? {}, 'weather')
            ? body.variables!.weather
              ? 'resolved'
              : 'empty'
            : 'missing',
          chain: ['weather'],
        },
      ],
    },
  ],
});
const preview = (body: unknown) => report(body as AssembleVars);
const fail = () => new Response(JSON.stringify({ detail: 'offline' }), { status: 503 });
const next = () => fireEvent.click(screen.getByRole('button', { name: '下一步' }));
async function mount() {
  renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
  await screen.findByRole('option', { name: /Story/ });
  await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
  fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
    target: { value: 'workflow:wf_demo' },
  });
  await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
  next();
}
afterEach(() => vi.unstubAllGlobals());

describe('assembly image service selection', () => {
  it('focuses each new step without carrying Enter over to the start button', async () => {
    const calls = mockFetch({ ...routes(), 'POST /api/workshop/assemble/preview': preview });
    const user = userEvent.setup();
    await mount();
    expect(screen.getByRole('heading', { name: '选择预设' })).toHaveFocus();
    screen.getByRole('button', { name: '下一步' }).focus();
    await user.keyboard('{Enter}{Enter}');
    expect(screen.getByRole('heading', { name: '确认生成' })).toHaveFocus();
    expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled();
    await user.tab();
    expect(screen.getByLabelText('画册名称')).toHaveFocus();
    await screen.findByRole('button', { name: /第 1 幕.*weather/ });
    expect(screen.getByLabelText('画册名称')).toHaveFocus();
    expect(calls.some((call) => call.url.endsWith('/assemble'))).toBe(false);
    await user.click(screen.getByRole('button', { name: '上一步' }));
    expect(screen.getByRole('heading', { name: '选择预设' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: '上一步' }));
    expect(screen.getByRole('heading', { name: '选择故事与生成环境' })).toHaveFocus();
  });

  it('reviews a storyboard directly when the workshop has no presets', async () => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/workshop': { ...series, id: 'ws', presets: [] },
      'POST /api/workshop/assemble/preview': preview,
    });
    await mount();
    expect(screen.getByText('第 2 / 2 步')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '确认生成' })).toHaveFocus();
    expect(screen.getByLabelText('画册名称')).toHaveValue('Story');
    expect(screen.queryByText('预设')).toBeNull();
    await waitFor(() =>
      expect(calls.find((call) => call.url.endsWith('/assemble/preview'))?.body).toMatchObject({
        storyboard_id: 'sb',
        preset_ids: [],
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    expect(screen.getByText('第 1 / 2 步')).toBeInTheDocument();
    expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue('workflow:wf_demo');
    expect(screen.queryByRole('button', { name: '上一步' })).toBeNull();
    next();
    expect(screen.getByLabelText('画册名称')).toHaveValue('Story');
  });

  it('keeps the last complete character in both wizard and canvas album names', async () => {
    const expected = 'Story'.repeat(23) + '末班渡轮📮';
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/ws/episodes': {
        items: [{ id: 'sb', title: expected + '尾声', panel_count: 1 }],
      },
      'POST /api/workshop/assemble/preview': preview,
    });
    await mount();
    next();
    expect(screen.getByLabelText('画册名称')).toHaveValue(expected);
    expect(screen.getByRole('button', { name: '开始生成' })).toBeEnabled();
    await waitFor(() =>
      expect(
        calls.find((call) => call.url === '/api/workshop/assemble/preview')?.body,
      ).toMatchObject({ title: expected }),
    );
    fireEvent.click(screen.getByRole('button', { name: '画布连线' }));
    fireEvent.click(screen.getByRole('button', { name: '调入分镜' }));
    expect(screen.getByLabelText('输出画册名称')).toHaveValue(expected);
    const output = screen.getByLabelText('输出画册名称');
    fireEvent.change(output, { target: { value: '📮'.repeat(121) } });
    expect(output).toHaveValue('📮'.repeat(120));
  });

  it('keeps the storyboard selected when it is on the second page', async () => {
    const first = Array.from({ length: 200 }, (_, i) => ({
      id: 'earlier' + i,
      title: 'Earlier ' + i,
      panel_count: 1,
    }));
    let page = 0;
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/ws/episodes': () => ({
        items: page++ ? [{ id: 'sb', title: 'Late chapter', panel_count: 1 }] : first,
        total: 201,
      }),
    });
    renderWithProviders(<AssembleDialog initialStory="sb" onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /Late chapter/ });
    expect(document.getElementById('designer-story')).toHaveValue('sb');
    expect(calls.some((call) => call.url.includes('offset=200'))).toBe(true);
  });

  it('requires an explicit choice when the requested storyboard was moved', async () => {
    const calls = mockFetch(routes());
    renderWithProviders(<AssembleDialog initialStory="missing" onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /Story/ });
    const select = document.getElementById('designer-story')!;
    expect(select).toHaveValue('');
    expect(screen.getByRole('option', { name: /这份分镜可能已被移走或删除/ })).toBeDisabled();
    const route = screen.getByLabelText('出图工作流或云端服务');
    await waitFor(() => expect(route).toBeEnabled());
    fireEvent.change(route, { target: { value: 'workflow:wf_demo' } });
    expect(screen.getByRole('button', { name: '下一步' })).toBeDisabled();
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    fireEvent.change(select, { target: { value: 'sb' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '下一步' })).toBeEnabled());
  });

  it('sends only changed LoRA fields to both preview and assembly', async () => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/workflows/wf_demo/loras': workflowLoras,
      'POST /api/workshop/assemble/preview': preview,
      'POST /api/workshop/assemble': { series, episode },
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    const route = await screen.findByLabelText('出图工作流或云端服务');
    await waitFor(() => expect(route).toBeEnabled());
    fireEvent.change(route, { target: { value: 'workflow:wf_demo' } });
    fireEvent.click(screen.getByText('本次任务的 LoRA'));
    const toggle = await screen.findByRole('checkbox', { name: '启用 ink.safetensors' });
    fireEvent.click(toggle);
    expect(screen.getByRole('spinbutton', { name: 'ink.safetensors 模型强度' })).toHaveValue(0.65);
    expect(screen.getByRole('checkbox', { name: '启用 shade.safetensors' })).toBeChecked();
    next();
    next();
    await screen.findByRole('button', { name: /第 1 幕.*weather/ });
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/workshop/assemble')).toBe(true),
    );
    for (const url of ['/api/workshop/assemble/preview', '/api/workshop/assemble']) {
      expect((calls.find((call) => call.url === url)?.body as AssembleVars).slot_overrides).toEqual(
        {
          groups: [
            { key: 'group', loras: [{ key: 'ink', name: 'ink.safetensors', enabled: false }] },
          ],
        },
      );
    }
  });

  it('blocks an empty storyboard before the next step and links to its editor', async () => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/series/ws/episodes': { items: [{ id: 'empty', title: 'Empty', panel_count: 0 }] },
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await screen.findByText('此分镜尚无分幕');
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    expect(screen.getByRole('button', { name: '下一步' })).toBeDisabled();
    expect(screen.getByRole('link', { name: '编辑分镜' })).toHaveAttribute(
      'href',
      '/workshop/story/empty',
    );
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });
  it('selects a workflow or channel directly and recalls each route independently', async () => {
    const calls = mockFetch({
      ...routes(),
      'GET /api/settings': {
        ...configSettings,
        generation_defaults: {
          'workflow:wf_demo': { candidates: 4, width: 768, height: 1024 },
          'channel:images': { candidates: 2 },
        },
      },
      'POST /api/workshop/assemble/preview': preview,
      'POST /api/workshop/assemble': { series, episode },
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    const route = await screen.findByLabelText('出图工作流或云端服务');
    await waitFor(() => expect(route).toBeEnabled());
    expect(route).toHaveValue('');
    expect(screen.getByRole('button', { name: '下一步' })).toBeDisabled();
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    fireEvent.change(route, { target: { value: 'workflow:wf_demo' } });
    expect(screen.getByLabelText('每幕生成张数')).toHaveValue(4);
    expect(screen.getByLabelText('宽度（像素）')).toHaveValue(768);
    fireEvent.change(route, { target: { value: 'channel:images' } });
    expect(screen.getByLabelText('每幕生成张数')).toHaveValue(2);
    expect(screen.getByLabelText('画面尺寸')).toHaveValue('original');
    next();
    expect(screen.getByRole('checkbox', { name: /Alpha/ })).not.toBeChecked();
    next();
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url === '/api/workshop/assemble')?.body).toMatchObject({
        preset_ids: [],
        generation: { cloud_channel_id: 'images', candidates: 2, width: null, height: null },
      }),
    );
    expect(calls.some((c) => c.url.endsWith('/queue/start'))).toBe(false);
  });

  it('starts the assembled task only when Start generation is chosen', async () => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/workshop/assemble/preview': preview,
      'POST /api/workshop/assemble': { series, episode },
      'POST /api/workshop/queue/start': {},
    });
    await mount();
    next();
    fireEvent.click(screen.getByRole('button', { name: '开始生成' }));
    await waitFor(() =>
      expect(calls.find((c) => c.url.endsWith('/queue/start'))?.body).toEqual({
        album_ids: [series.id],
      }),
    );
  });

  it('blocks submission without a workflow, cloud channel, or advanced plan', async () => {
    mockFetch({
      ...routes(),
      'GET /api/profiles': [],
      'GET /api/workflows': [],
      'GET /api/settings': { ...configSettings, image_channels: [] },
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await screen.findByRole('link', { name: '配置工作流或 API' });
    expect(screen.getByRole('button', { name: '下一步' })).toBeDisabled();
  });

  it('keeps an explicit source plan available alongside direct workflows', async () => {
    mockFetch({
      ...routes(),
      'GET /api/workshop': { ...series, id: 'ws', default_profile_id: configProfile.id },
    });
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await waitFor(() =>
      expect(screen.getByLabelText('出图工作流或云端服务')).toHaveValue(
        `profile:${configProfile.id}`,
      ),
    );
  });
});

describe('assembly review and durable retry intent', () => {
  it.each(['wizard', 'canvas'] as const)(
    'locks %s through assembly and queue start, then unlocks for the same retry on failure',
    async (mode) => {
      let starts = 0;
      const close = vi.fn();
      let finishAssembly!: () => void;
      let rejectStart!: () => void;
      const assembly = new Promise<void>((resolve) => {
        finishAssembly = resolve;
      });
      const queue = new Promise<void>((resolve) => {
        rejectStart = resolve;
      });
      const calls = mockFetch({
        ...routes(),
        'POST /api/workshop/assemble/preview': preview,
        'POST /api/workshop/assemble': async () => {
          await assembly;
          return { series, episode };
        },
        'POST /api/workshop/queue/start': async () => {
          if (++starts !== 1) return {};
          await queue;
          return { notices: { [series.id]: '工作流缺少节点' } };
        },
      });
      renderWithProviders(<AssembleDialog onClose={close} />);
      await screen.findByRole('option', { name: /Story/ });
      await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
      fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
        target: { value: 'workflow:wf_demo' },
      });
      if (mode === 'canvas') {
        fireEvent.click(screen.getByRole('button', { name: '画布连线' }));
        fireEvent.click(screen.getByRole('button', { name: '调入分镜' }));
      } else {
        next();
        next();
      }
      const start = screen.getByRole('button', { name: '开始生成' });
      fireEvent.click(start);
      const dialog = screen.getByRole('dialog');
      const cancel = screen.getByRole('button', { name: '取消' });
      const dismiss = screen.getByRole('button', { name: '关闭' });
      const checkLocked = () => {
        expect(start).toHaveTextContent('正在提交');
        expect(start).toBeDisabled();
        expect(cancel).toBeDisabled();
        expect(dismiss).toBeDisabled();
        expect(dialog.querySelector('.modal-body')).toHaveAttribute('inert');
        fireEvent.click(cancel);
        fireEvent.click(dismiss);
        expect(fireEvent(dialog, new Event('cancel', { cancelable: true }))).toBe(false);
        expect(close).not.toHaveBeenCalled();
      };
      checkLocked();
      if (mode === 'wizard') {
        expect(screen.getByRole('button', { name: '上一步' })).toBeDisabled();
        expect(screen.getByLabelText('画册名称')).toBeDisabled();
      }
      finishAssembly();
      await waitFor(() => expect(starts).toBe(1));
      checkLocked();
      rejectStart();
      await waitFor(() => {
        expect(starts).toBe(1);
        expect(start).toBeEnabled();
      });
      expect(cancel).toBeEnabled();
      expect(dismiss).toBeEnabled();
      expect(dialog.querySelector('.modal-body')).not.toHaveAttribute('inert');
      expect(close).not.toHaveBeenCalled();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      if (mode === 'canvas') expect(screen.getAllByLabelText('输出画册名称')).toHaveLength(1);
      fireEvent.click(start);
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      const sent = calls
        .filter((call) => call.url === '/api/workshop/assemble')
        .map((call) => call.body as AssembleVars);
      expect(sent).toHaveLength(2);
      expect(sent[0].idempotency_key).toBe(sent[1].idempotency_key);
    },
  );
  it('keeps real preset ordering and uses server substitutions with editable empty variables', async () => {
    const calls = mockFetch({
      ...routes(),
      'POST /api/workshop/assemble/preview': preview,
      'POST /api/workshop/assemble': { series, episode },
    });
    await mount();
    fireEvent.click(screen.getByRole('checkbox', { name: /Alpha/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Beta/ }));
    fireEvent.click(screen.getByRole('button', { name: '上移 Beta' }));
    const order = screen.getByRole('list', { name: '预设应用顺序' });
    expect(
      within(order)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Beta', 'Alpha']);
    next();
    const title = screen.getByLabelText('画册名称');
    fireEvent.change(title, { target: { value: '风'.repeat(119) + '📮尾声' } });
    expect(title).toHaveValue('风'.repeat(119) + '📮');
    const missing = await screen.findByRole('button', {
      name: /第 1 幕.*原始提示词.*weather.*未定义/,
    });
    fireEvent.click(missing);
    expect(screen.getByRole('listitem', { name: '原始提示词 · {weather}' })).toHaveFocus();
    expect(screen.getByText('SERVER {weather}')).toBeVisible();
    expect(screen.getByText('SERVER dialogue')).toBeVisible();
    fireEvent.change(screen.getByLabelText('临时变量 weather'), { target: { value: 'rain' } });
    await screen.findByText('SERVER rain');
    fireEvent.change(screen.getByLabelText('临时变量 weather'), { target: { value: '' } });
    await waitFor(() =>
      expect(screen.getByRole('listitem', { name: '原始提示词 · {weather}' })).toHaveTextContent(
        '空值',
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/workshop/assemble')).toBe(true),
    );
    expect(calls.find((call) => call.url === '/api/workshop/assemble')?.body).toMatchObject({
      preset_ids: ['Beta', 'Alpha'],
      variables: { weather: '' },
      idempotency_key: expect.any(String),
    });
    expect(calls.some((call) => call.method === 'PATCH')).toBe(false);
  });

  it('reports preview failure without claiming coverage and allows explicit retry', async () => {
    let attempt = 0;
    mockFetch({
      ...routes(),
      'POST /api/workshop/assemble/preview': (body: unknown) =>
        ++attempt === 1 ? fail() : preview(body),
    });
    await mount();
    next();
    expect(await screen.findByRole('alert')).toHaveTextContent('暂时无法核对变量');
    expect(screen.queryByText(/已核对 \d+ 幕的变量|暂无分幕可核对/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '稍后生成' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: '重试预览' }));
    await screen.findByRole('button', { name: /第 1 幕.*weather/ });
  });

  it('discards a late preview for an older request', async () => {
    let finishOld: (value: unknown) => void = () => {};
    let oldBody: AssembleVars;
    const calls = mockFetch({
      ...routes(),
      'POST /api/workshop/assemble/preview': (body: unknown) => {
        if ((body as AssembleVars).title === 'new') return { ...preview(body), panels: [] };
        oldBody = body as AssembleVars;
        return new Promise((resolve) => {
          finishOld = resolve;
        });
      },
    });
    await mount();
    next();
    await waitFor(() =>
      expect(calls.some((call) => call.url.endsWith('/assemble/preview'))).toBe(true),
    );
    fireEvent.change(screen.getByLabelText('画册名称'), { target: { value: 'new' } });
    expect(await screen.findByText('暂无分幕可核对')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    finishOld(report(oldBody!));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /第 1 幕.*weather/ })).not.toBeInTheDocument(),
    );
  });

  it('reuses the submission key after failure and changes it when the request changes', async () => {
    // Plain HTTP on a LAN exposes getRandomValues but may not expose randomUUID.
    vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
    const calls = mockFetch({
      ...routes(),
      'POST /api/workshop/assemble/preview': preview,
      'POST /api/workshop/assemble': fail,
    });
    await mount();
    next();
    const submit = screen.getByRole('button', { name: '稍后生成' });
    const sent = () =>
      calls
        .filter((call) => call.url === '/api/workshop/assemble')
        .map((call) => call.body as AssembleVars);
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
    expect(sent()[1].idempotency_key).toBe(sent()[0].idempotency_key);
    expect(sent()[0].idempotency_key).toMatch(/^[a-f0-9]{32}$/);
    fireEvent.change(screen.getByLabelText('画册名称'), { target: { value: 'changed' } });
    fireEvent.click(submit);
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(sent()[2].idempotency_key).not.toBe(sent()[1].idempotency_key);
  });

  it('keeps a failed canvas node key after removing already successful nodes', async () => {
    let attempts = 0;
    const calls = mockFetch({
      ...routes(),
      'POST /api/workshop/assemble': () => (++attempts === 2 ? fail() : { series, episode }),
    });
    await mount();
    fireEvent.click(screen.getByRole('button', { name: '画布连线' }));
    fireEvent.click(screen.getByRole('button', { name: '调入分镜' }));
    fireEvent.click(screen.getByRole('button', { name: '调入分镜' }));
    fireEvent.click(screen.getByRole('button', { name: '调入预设' }));
    const checkboxes = screen.getAllByRole('checkbox', { hidden: true });
    checkboxes.forEach((checkbox) => fireEvent.click(checkbox));
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() => expect(screen.getAllByLabelText('输出画册名称')).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: '稍后生成' }));
    await waitFor(() =>
      expect(calls.filter((call) => call.url === '/api/workshop/assemble')).toHaveLength(3),
    );
    const sent = calls
      .filter((call) => call.url === '/api/workshop/assemble')
      .map((call) => call.body as AssembleVars);
    expect(sent[0].idempotency_key).not.toBe(sent[1].idempotency_key);
    expect(sent[2].idempotency_key).toBe(sent[1].idempotency_key);
  });

  it('shows a built-in tutorial hyperlink in canvas wiring mode', async () => {
    mockFetch(routes());
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /Story/ });
    fireEvent.click(screen.getByRole('button', { name: '画布连线' }));
    const link = screen.getByRole('link', { name: /查看画布连线教程/ });
    expect(link).toHaveAttribute('href', '/manual/docs/guide/variables.html#canvas-wiring');
    expect(link).toHaveAttribute('target', '_blank');
  });

  it('guides empty canvas mode and disables adding a duplicate preset', async () => {
    mockFetch(routes());
    renderWithProviders(<AssembleDialog onClose={vi.fn()} />);
    await screen.findByRole('option', { name: /Story/ });
    fireEvent.click(screen.getByRole('button', { name: '画布连线' }));
    expect(screen.getByText('从这里开始连线')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '调入预设' }));
    expect(screen.queryByText('从这里开始连线')).toBeNull();
    expect(screen.getByRole('button', { name: '已在画布中' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('预设'), { target: { value: 'Beta' } });
    expect(screen.getByRole('button', { name: '调入预设' })).toBeEnabled();
  });
});
