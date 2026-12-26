import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssistConversation, AssistSettings } from './api';
import { mockFetch, renderWithProviders } from './test/utils';
import { AssistChat } from './AssistChat';
import { defaultGeneration, defaultPreferences } from './api';

const settings: AssistSettings = {
  mode: 'floating',
  active_channel_id: 'cloud',
  channels: [
    {
      id: 'cloud',
      name: '我的渠道',
      provider: 'openai',
      base_url: 'http://localhost:5104/v1',
      api_key: '••••••',
      model: 'text-model',
    },
  ],
  permissions: {
    scopes: ['read'],
    allow_operations: [],
    deny_operations: [],
    confirm_mutations: true,
  },
};
const makeChat = (patch: Partial<AssistConversation> = {}): AssistConversation => ({
  id: 'chat_1',
  title: '雨后借阅室',
  created_at: '2026-11-17T01:00:00Z',
  updated_at: '2026-11-17T01:00:00Z',
  messages: [
    { id: 'm1', role: 'user', content: '帮我写一个分镜' },
    { id: 'm2', role: 'assistant', content: '我们从雨后的书店开始。' },
  ],
  run: { id: 'run1', status: 'completed' },
  ...patch,
});
const baseRoutes = (conversation = makeChat()) => ({
  'GET /api/ext/ai-assist/settings': settings,
  'GET /api/ext/ai-assist/conversations': { items: [conversation] },
  'GET /api/ext/ai-assist/conversations/chat_1': conversation,
});
const compose = () =>
  screen.getByRole('textbox', { name: '描述你的想法，或让 AI 帮你操作工作室…' });

const switched = {
  ...settings,
  active_channel_id: 'review',
  channels: [
    { ...settings.channels[0], revision: 'original' },
    { ...settings.channels[0], id: 'review', revision: 'second', name: '审稿渠道' },
  ],
};
function pendingDraft() {
  localStorage.setItem('mio.assist.conversation', 'chat_1');
  sessionStorage.setItem(
    'mio.assist.draft.chat_1',
    JSON.stringify({
      text: '再画一把伞',
      attachments: [{ id: 'image-a', name: '雨伞.png' }],
      pending: {
        id: 'chat_1',
        key: 'unconfirmed',
        payload: {
          content: '再画一把伞',
          attachment_ids: ['image-a'],
          expected_channel_id: 'cloud',
          expected_channel_revision: 'original',
        },
      },
    }),
  );
}
const unreceived = { found: false, status: 'not_found', conversation: makeChat() };

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('AI assistant conversations', () => {
  const withGeneration = {
    ...settings,
    settings_revision: 'first',
    storage_path: 'local',
    generation: defaultGeneration,
  };
  const postMessage = 'POST /api/ext/ai-assist/conversations/chat_1/messages';
  it('previews the next turn and edits the retry schedule without sending a message', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const chat = makeChat();
    chat.messages[0].attachment_ids = ['a'];
    let current: AssistSettings = withGeneration;
    const calls = mockFetch({
      ...baseRoutes(chat),
      'GET /api/ext/ai-assist/settings': () => current,
      'PUT /api/ext/ai-assist/settings': (body: unknown) => (current = body as AssistSettings),
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(
      await screen.findByRole('button', {
        name: /上下文与重试.*历史 1 轮 · 旧图 1 张.*不自动重试/,
      }),
    );
    const save = screen.getByRole('button', { name: '保存' });
    await userEvent.click(screen.getByRole('radio', { name: '仅本轮' }));
    expect(screen.getByText('下条消息 · 不带历史')).toBeVisible();
    await userEvent.click(screen.getByRole('radio', { name: '最近几轮' }));
    const setNumber = (name: string, value: string) =>
      fireEvent.change(screen.getByRole('spinbutton', { name }), { target: { value } });
    setNumber('带上最近几轮', '2');
    await userEvent.click(screen.getByRole('switch', { name: /发送历史图片/ }));
    await userEvent.click(screen.getByRole('switch', { name: /自动重试模型请求/ }));
    setNumber('调用总上限', '1');
    expect(save).toBeDisabled();
    setNumber('调用总上限', '3');
    setNumber('每次请求最多重试', '4');
    setNumber('首次等待（秒）', '40');
    expect(screen.getByText(/依次等待 40 → 60 秒/)).toBeVisible();
    const input = screen.getByRole('textbox', { name: '添加状态码' });
    for (const code of ['200', '429', '500']) {
      fireEvent.change(input, { target: { value: code } });
      expect(save).toBeDisabled();
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).toHaveValue(code === '500' ? '' : code);
    }
    await userEvent.click(screen.getByRole('button', { name: '移除状态码 503' }));
    await userEvent.click(save);
    await screen.findByRole('button', { name: /上下文与重试.*旧图 0 张.*最多重试 2 次/ });
    expect(current).toMatchObject({
      settings_revision: 'first',
      generation: {
        history_images: false,
        history_turns: 2,
        retries: 4,
        max_calls: 3,
        retry_delay_seconds: 40,
        retry_statuses: [429, 500],
      },
    });
    expect(current).not.toHaveProperty('storage_path');
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it.each(['assist_generation_changed', 'assist_context_changed'])(
    'keeps a draft editable when the preview changed (%s)',
    async (kind) => {
      localStorage.setItem('mio.assist.conversation', 'chat_1');
      let changed = false;
      const calls = mockFetch({
        ...baseRoutes(),
        'GET /api/ext/ai-assist/settings': () =>
          changed
            ? { ...settings, generation: { ...defaultGeneration, history_turns: 0 } }
            : withGeneration,
        'GET /api/ext/ai-assist/conversations/chat_1': () =>
          changed
            ? makeChat({
                messages: [...makeChat().messages, { id: 'm3', role: 'user', content: '新增消息' }],
              })
            : makeChat(),
        [postMessage]: () => {
          changed = true;
          return Response.json({ kind, detail: 'changed' }, { status: 409 });
        },
      });
      renderWithProviders(<AssistChat />);
      await screen.findByRole('button', { name: /上下文与重试/ });
      fireEvent.change(compose(), { target: { value: '下一幕' } });
      await userEvent.click(screen.getByRole('button', { name: '发送' }));
      if (kind === 'assist_generation_changed') {
        await screen.findByText(/上下文或重试设置已在别处改变/);
        await screen.findByRole('button', { name: /上下文与重试.*不带历史/ });
      } else {
        await screen.findByText(/这段对话已有新消息/);
        await screen.findByText('新增消息');
      }
      expect(compose()).toHaveValue('下一幕');
      expect(compose()).not.toHaveAttribute('readonly');
      const posts = calls.filter((c) => c.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(posts[0].body).toMatchObject({
        expected_generation: defaultGeneration,
        expected_last_message_id: 'm2',
      });
    },
  );

  it.each([204, 408])(
    'checks the receipt after HTTP %s and does not silently widen history on reload',
    async (status) => {
      localStorage.setItem('mio.assist.conversation', 'chat_1');
      let config = { ...defaultGeneration, history_images: false };
      const calls = mockFetch({
        ...baseRoutes(),
        'GET /api/ext/ai-assist/settings': () => ({ ...settings, generation: config }),
        'GET /api/ext/ai-assist/conversations/chat_1/requests/*': unreceived,
        [postMessage]: () => new Response(null, { status }),
      });
      const view = renderWithProviders(<AssistChat />);
      await screen.findByRole('button', { name: /上下文与重试/ });
      fireEvent.change(compose(), { target: { value: '待核对' } });
      await userEvent.click(screen.getByRole('button', { name: '发送' }));
      await screen.findByText(/发送结果尚未确认/);
      view.unmount();
      config = defaultGeneration;
      renderWithProviders(<AssistChat />);
      await userEvent.click(await screen.findByRole('button', { name: '查询原请求' }));
      await screen.findByText(/请求设置已改变/);
      expect(screen.getByRole('button', { name: '返回编辑' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: '按原内容重试' })).not.toBeInTheDocument();
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    },
  );
  it('shows waiting retries, the frozen budget and a direct stop action', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let current = makeChat({
      run: {
        id: 'run1',
        status: 'running',
        rounds: 3,
        retries_used: 1,
        generation: { ...defaultGeneration, max_calls: 6, retries: 2 },
        retry_pending: { attempt: 2, status: 429, delay_seconds: 4 },
      },
    });
    const calls = mockFetch({
      ...baseRoutes(current),
      'GET /api/ext/ai-assist/conversations/chat_1': () => current,
      'POST /api/ext/ai-assist/conversations/chat_1/stop': () =>
        (current = makeChat({ run: { id: 'run1', status: 'stopped' } })),
    });
    renderWithProviders(<AssistChat />);
    await screen.findByText(/HTTP 429 · 等待 4 秒后第 2 次重试/);
    expect(screen.getByText(/本轮已调用模型 3 \/ 6 次.*含重试 1 次/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '停止重试' }));
    expect(await screen.findByText('已停止')).toBeVisible();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('applies saved preferences to existing messages and the editor without losing drafts', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let current = settings;
    const calls = mockFetch({
      ...baseRoutes(
        makeChat({
          messages: [{ id: 'm', role: 'assistant', content: '**场景**\n第三幕' }],
        }),
      ),
      'GET /api/ext/ai-assist/settings': () => current,
      'PUT /api/ext/ai-assist/settings': (body: unknown) => (current = body as AssistSettings),
    });
    renderWithProviders(<AssistChat />);
    expect(await screen.findByText('场景')).toBeVisible();
    fireEvent.change(compose(), { target: { value: '未发送的对白' } });
    await userEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByRole('tab', { name: '对话偏好' })).toHaveAttribute('aria-selected', 'true');
    await userEvent.click(screen.getByRole('radio', { name: '文稿' }));
    await userEvent.click(screen.getByRole('radio', { name: '大' }));
    await userEvent.click(screen.getByRole('switch', { name: /渲染 Markdown/ }));
    await userEvent.selectOptions(screen.getByRole('combobox', { name: '发送方式' }), 'button');
    await userEvent.click(screen.getByRole('button', { name: '保存' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByText(/\*\*场景\*\*/)).toHaveTextContent('第三幕');
    expect(screen.getByRole('region')).toHaveAttribute('data-style', 'document');
    expect(screen.getByRole('region')).toHaveAttribute('data-font', 'large');
    expect(compose()).toHaveValue('未发送的对白');
    expect(screen.getByText('点击发送按钮 · Enter 换行')).toBeVisible();
    fireEvent.keyDown(compose(), { key: 'Enter' });
    fireEvent.keyDown(compose(), { key: 'Enter', ctrlKey: true });
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it.each(['ctrlKey', 'metaKey'])(
    'uses %s with Enter without submitting unfinished text',
    async (modifier) => {
      localStorage.setItem('mio.assist.conversation', 'chat_1');
      const calls = mockFetch({
        ...baseRoutes(),
        'GET /api/ext/ai-assist/settings': {
          ...settings,
          preferences: { ...defaultPreferences, send_shortcut: 'ctrl_enter' },
        },
        'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
      });
      renderWithProviders(<AssistChat />);
      await screen.findByText('Ctrl / ⌘ + Enter 发送 · Enter 换行');
      fireEvent.change(compose(), { target: { value: '这是一段台词' } });
      const shortcut = { key: 'Enter', [modifier]: true };
      expect(fireEvent.keyDown(compose(), { key: 'Enter' })).toBe(true);
      expect(fireEvent.keyDown(compose(), { ...shortcut, isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(compose(), { ...shortcut, keyCode: 229 })).toBe(true);
      expect(fireEvent.keyDown(compose(), shortcut)).toBe(false);
      await waitFor(() => expect(compose()).toHaveValue(''));
      expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    },
  );

  it('blocks both keyboard and button sends while changing the active provider', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let current = {
      ...settings,
      channels: [...settings.channels, { ...settings.channels[0], id: 'another', name: '新渠道' }],
    };
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/settings': () => current,
      'PUT /api/ext/ai-assist/settings': async (body: unknown) => {
        await pending;
        current = body as AssistSettings;
        return current;
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    const select = await screen.findByRole('combobox', { name: '选择渠道' });
    fireEvent.change(compose(), { target: { value: '改用新渠道' } });
    await userEvent.selectOptions(select, 'another');
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(compose(), { key: 'Enter' });
    await act(async () => {
      finish();
      await pending;
    });
    await waitFor(() => expect(select).toHaveValue('another'));
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    fireEvent.keyDown(compose(), { key: 'Enter' });
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(calls.find((call) => call.method === 'POST')?.body).toMatchObject({
      expected_channel_id: 'another',
    });
  });

  it('shows the pinned approval channel separately from the next destination', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const current = makeChat({
      run: {
        id: 'r',
        status: 'waiting_approval',
        channel_id: 'cloud',
        pending_calls: [{ id: 'a', name: 'call', status: 'pending', arguments: {} }],
      },
    });
    mockFetch({ ...baseRoutes(current), 'GET /api/ext/ai-assist/settings': switched });
    renderWithProviders(<AssistChat />);
    const label = await screen.findByText('本轮使用');
    expect(label.parentElement).toHaveTextContent('我的渠道 · text-model');
    expect(screen.getByText(/下轮使用/)).toHaveTextContent('审稿渠道 · text-model');
    expect(screen.queryByText(/Enter 发送/)).not.toBeInTheDocument();
  });

  it('keeps separate drafts in the page and warns before a refresh when storage is full', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage full', 'QuotaExceededError');
    });
    mockFetch(baseRoutes());
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    fireEvent.change(compose(), { target: { value: '另一段未发出的文字' } });
    expect(await screen.findByText(/关闭或刷新前请复制/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '新对话' }));
    expect(compose()).toHaveValue('');
    fireEvent.change(compose(), { target: { value: '新对话里的草稿' } });
    await userEvent.click(screen.getByRole('button', { name: '对话记录' }));
    await userEvent.click(screen.getByRole('button', { name: '雨后借阅室' }));
    expect(compose()).toHaveValue('另一段未发出的文字');
    await userEvent.click(screen.getByRole('button', { name: '新对话' }));
    expect(compose()).toHaveValue('新对话里的草稿');
  });

  it('creates and sends a conversation when browser storage is blocked', async () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const)
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new DOMException('Storage is blocked', 'SecurityError');
      });
    let current = makeChat({ messages: [] });
    const calls = mockFetch({
      ...baseRoutes(current),
      'POST /api/ext/ai-assist/conversations': current,
      'GET /api/ext/ai-assist/conversations/chat_1': () => current,
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => {
        current = makeChat();
        return current;
      },
    });
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '一本雨后的画册' } });
    fireEvent.keyDown(compose(), { key: 'Enter' });
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
      '/api/ext/ai-assist/conversations',
      '/api/ext/ai-assist/conversations/chat_1/messages',
    ]);
    expect(await screen.findByText('我们从雨后的书店开始。')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '新对话' }));
    expect(compose()).toHaveValue('');
  });

  it('restores the selected conversation and loads persistent history', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const calls = mockFetch(baseRoutes());
    renderWithProviders(<AssistChat />);
    const log = await screen.findByRole('log');
    expect(await within(log).findByText('我们从雨后的书店开始。')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '对话记录' }));
    expect(screen.getByRole('button', { name: '雨后借阅室' })).toBeVisible();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('creates one conversation and sends only once with a UUID during repeated Enter', async () => {
    let finish!: (value: AssistConversation) => void;
    const response = new Promise<AssistConversation>((resolve) => {
      finish = resolve;
    });
    const calls = mockFetch({
      ...baseRoutes(makeChat({ messages: [] })),
      'POST /api/ext/ai-assist/conversations': makeChat({ messages: [] }),
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => response,
    });
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '  一本雨后的画册  ' } });
    fireEvent.keyDown(compose(), { key: 'Enter' });
    fireEvent.keyDown(compose(), { key: 'Enter' });
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1));
    const sent = calls.find((c) => c.url.endsWith('/messages'))!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ content: '一本雨后的画册', attachment_ids: [] });
    expect(sent.idempotency_key).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(
      calls.filter((c) => c.method === 'POST' && c.url.endsWith('/conversations')),
    ).toHaveLength(1);
    await act(async () => {
      finish(makeChat());
      await response;
    });
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(localStorage.getItem('mio.assist.conversation')).toBe('chat_1');
  });

  it('does not send on Shift+Enter or an unfinished IME composition', async () => {
    const calls = mockFetch(baseRoutes());
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '你好' } });
    fireEvent.keyDown(compose(), { key: 'Enter', shiftKey: true });
    fireEvent.keyDown(compose(), { key: 'Enter', isComposing: true });
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('stops the current run without sending a new message', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let current = makeChat({ run: { id: 'run1', status: 'running' } });
    const calls = mockFetch({
      ...baseRoutes(current),
      'GET /api/ext/ai-assist/conversations/chat_1': () => current,
      'POST /api/ext/ai-assist/conversations/chat_1/stop': () => {
        current = makeChat({ run: { id: 'run1', status: 'stopped' } });
        return current;
      },
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(await screen.findByRole('button', { name: '停止' }));
    expect(await screen.findByText('已停止')).toBeVisible();
    expect(calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual([
      '/api/ext/ai-assist/conversations/chat_1/stop',
    ]);
  });

  it.each([
    { label: '拒绝', approved: false },
    { label: '允许这次操作', approved: true },
  ])('submits only the visible pending call when choosing $label', async ({ label, approved }) => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let current = makeChat({
      run: {
        id: 'run1',
        status: 'waiting_approval',
        pending_calls: [
          {
            id: 'call1',
            status: 'pending',
            name: 'mio_call',
            summary: '新建分镜',
            arguments: { operation_id: 'create_storyboard', body: { name: '雨后' } },
          },
        ],
      },
    });
    const calls = mockFetch({
      ...baseRoutes(current),
      'GET /api/ext/ai-assist/conversations/chat_1': () => current,
      'POST /api/ext/ai-assist/conversations/chat_1/approval': () => {
        current = makeChat();
        return current;
      },
    });
    renderWithProviders(<AssistChat />);
    expect(await screen.findByText('等待你确认')).toBeVisible();
    await userEvent.click(screen.getByText('具体操作'));
    expect(screen.getByText(/create_storyboard/)).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/approval'))).toBe(true));
    expect(calls.find((c) => c.url.endsWith('/approval'))!.body).toEqual({
      call_id: 'call1',
      approved,
    });
    await waitFor(() => expect(screen.queryByText('等待你确认')).not.toBeInTheDocument());
  });

  it('renders markdown without fetching remote images or rendering raw HTML', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    mockFetch(
      baseRoutes(
        makeChat({
          messages: [
            {
              id: 'm2',
              role: 'assistant',
              content:
                '**画册**\n\n![remote preview](https://third-party.example/tracker.png)\n\n<img src="https://third-party.example/raw.png" />',
            },
          ],
        }),
      ),
    );
    renderWithProviders(<AssistChat />);
    expect(await screen.findByText('画册')).toBeVisible();
    expect(screen.getByText('remote preview')).toBeVisible();
    expect(document.querySelectorAll('img')).toHaveLength(0);
  });

  it('blocks repeated sends while a request outcome remains unknown', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const calls = mockFetch({
      ...baseRoutes(),
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => {
        throw new TypeError('Connection closed');
      },
    });
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    fireEvent.change(compose(), { target: { value: '生成下一幕' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText(/发送结果尚未确认/)).toBeVisible();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    fireEvent.keyDown(compose(), { key: 'Enter' });
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1);
  });

  it('starts a new local draft without deleting the previous conversation', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const calls = mockFetch(baseRoutes());
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    await userEvent.click(screen.getByRole('button', { name: '新对话' }));
    expect(screen.getByText('今天想创作什么？')).toBeVisible();
    expect(localStorage.getItem('mio.assist.conversation')).toBeNull();
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it('isolates a deleted conversation pending request from the existing new draft', async () => {
    const pending = {
      id: 'chat_deleted',
      key: 'original-key',
      payload: { content: '旧消息', attachment_ids: ['old-image'] },
    };
    const oldDraft = {
      text: '旧消息',
      attachments: [{ id: 'old-image', name: '旧图.png', mime_type: 'image/png', url: '' }],
      pending,
    };
    localStorage.setItem('mio.assist.conversation', 'chat_deleted');
    sessionStorage.setItem('mio.assist.draft.chat_deleted', JSON.stringify(oldDraft));
    sessionStorage.setItem(
      'mio.assist.draft.new',
      JSON.stringify({ text: '独立的新草稿', attachments: [] }),
    );
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations': { items: [] },
      'POST /api/ext/ai-assist/conversations': makeChat({ messages: [] }),
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    await waitFor(() => expect(localStorage.getItem('mio.assist.conversation')).toBeNull());
    expect(compose()).toHaveValue('独立的新草稿');
    expect(compose()).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '查询原请求' })).not.toBeInTheDocument();
    expect(screen.queryByRole('img', { name: '旧图.png' })).not.toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_deleted')!)).toEqual(oldDraft);
    await waitFor(() =>
      expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.new')!).pending).toBeNull(),
    );
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: '新对话' }));
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.find((c) => c.url.endsWith('/messages'))!.body).toMatchObject({
      content: '独立的新草稿',
      attachment_ids: [],
    });
  });

  it('recovers text from a contaminated new draft without restoring another conversation pending', async () => {
    const pending = {
      id: 'chat_deleted',
      key: 'original-key',
      payload: { content: '旧消息', attachment_ids: [] },
    };
    sessionStorage.setItem(
      'mio.assist.draft.new',
      JSON.stringify({ text: '保留可编辑正文', attachments: [], pending }),
    );
    const calls = mockFetch(baseRoutes());
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    expect(compose()).toHaveValue('保留可编辑正文');
    expect(compose()).not.toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.new')!).pending).toBeNull();
    expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
  });

  it.each(['accepted', 'not_found', 'error'])(
    'ignores a late %s receipt after the selected conversation returns 404',
    async (outcome) => {
      const oldDraft = {
        text: '旧消息',
        attachments: [],
        pending: {
          id: 'chat_deleted',
          key: 'original-key',
          payload: { content: '旧消息', attachment_ids: [] },
        },
      };
      localStorage.setItem('mio.assist.conversation', 'chat_deleted');
      sessionStorage.setItem('mio.assist.draft.chat_deleted', JSON.stringify(oldDraft));
      let finishRead!: (value: Response) => void;
      const read = new Promise<Response>((resolve) => {
        finishRead = resolve;
      });
      let finishReceipt!: (value: unknown) => void;
      const receipt = new Promise((resolve) => {
        finishReceipt = resolve;
      });
      const calls = mockFetch({
        ...baseRoutes(),
        'GET /api/ext/ai-assist/conversations/chat_deleted': () => read,
        'GET /api/ext/ai-assist/conversations/chat_deleted/requests/original-key': () => receipt,
      });
      renderWithProviders(<AssistChat />);
      await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
      await waitFor(() => expect(calls.some((c) => c.url.includes('/requests/'))).toBe(true));
      await act(async () => {
        finishRead(new Response(JSON.stringify({ detail: '对话不存在' }), { status: 404 }));
        await read;
      });
      await waitFor(() => expect(compose()).not.toHaveAttribute('readonly'));
      fireEvent.change(compose(), { target: { value: '新的可编辑草稿' } });
      expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
      await act(async () => {
        finishReceipt(
          outcome === 'error'
            ? new Response(JSON.stringify({ detail: '旧回执读取失败' }), { status: 404 })
            : {
                found: outcome === 'accepted',
                status: outcome,
                conversation: makeChat({ id: 'chat_deleted' }),
              },
        );
        await receipt;
      });
      expect(compose()).toHaveValue('新的可编辑草稿');
      expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: '查询原请求' })).not.toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_deleted')!)).toEqual(
        oldDraft,
      );
      expect(calls.filter((c) => c.method !== 'GET')).toHaveLength(0);
    },
  );

  it('releases an in-flight send after a conversation 404 without losing its original pending record', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_deleted');
    let finishRead!: (value: Response) => void;
    const read = new Promise<Response>((resolve) => {
      finishRead = resolve;
    });
    let finishSend!: (value: Response) => void;
    const send = new Promise<Response>((resolve) => {
      finishSend = resolve;
    });
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_deleted': () => read,
      'POST /api/ext/ai-assist/conversations/chat_deleted/messages': () => send,
      'POST /api/ext/ai-assist/conversations': makeChat({ messages: [] }),
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '旧消息' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/messages'))).toBe(true));
    const oldDraft = JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_deleted')!);
    await act(async () => {
      finishRead(new Response(JSON.stringify({ detail: '对话不存在' }), { status: 404 }));
      await read;
    });
    await waitFor(() => expect(compose()).not.toHaveAttribute('readonly'));
    fireEvent.change(compose(), { target: { value: '新消息' } });
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    await act(async () => {
      finishSend(new Response(JSON.stringify({ detail: '旧发送结束' }), { status: 404 }));
      await send;
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_deleted')!)).toEqual(oldDraft);
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(2);
    expect(calls.filter((c) => c.url.includes('/requests/'))).toHaveLength(0);
  });

  it('checks an unreceived request before explicitly retrying the same key and payload', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let attempts = 0;
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/*': {
        found: false,
        status: 'not_found',
        conversation: makeChat(),
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': (body: unknown) => {
        attempts++;
        if (attempts === 1) throw new TypeError('Connection closed');
        return makeChat({
          run: {
            id: 'run2',
            status: 'running',
            request_key: (body as { idempotency_key: string }).idempotency_key,
          },
        });
      },
    });
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    fireEvent.change(compose(), { target: { value: '生成下一幕' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(/发送结果尚未确认/);
    expect(screen.queryByRole('button', { name: '按原内容重试' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    expect(await screen.findByText('服务端未收到这条消息。')).toBeVisible();
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled();
    expect(compose()).toHaveValue('生成下一幕');
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '按原内容重试' }));
    await waitFor(() => expect(screen.queryByText(/服务端未收到/)).not.toBeInTheDocument());
    expect(compose()).toHaveValue('');
    const sent = calls.filter((c) => c.url.endsWith('/messages'));
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toEqual(sent[0].body);
    const receiptCalls = calls.filter((c) => c.url.includes('/requests/'));
    expect(receiptCalls).toHaveLength(2);
    expect(receiptCalls[0].url).toBe(receiptCalls[1].url);
    expect(calls.indexOf(receiptCalls[1])).toBeLessThan(calls.indexOf(sent[1]));
  });

  it('withdraws a missing request before editing and requires a new send after switching channels', async () => {
    pendingDraft();
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/settings': switched,
      'GET /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed': unreceived,
      'POST /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed/withdraw': {
        ...unreceived,
        status: 'withdrawn',
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    expect(await screen.findByText('我的渠道 · text-model')).toBeVisible();
    expect(screen.getByText(/下轮使用/)).toHaveTextContent('审稿渠道 · text-model');
    expect(screen.queryByRole('button', { name: '返回编辑' })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    const edit = await screen.findByRole('button', { name: '返回编辑' });
    expect(screen.queryByRole('button', { name: '按原内容重试' })).not.toBeInTheDocument();
    await userEvent.click(edit);
    await waitFor(() => expect(compose()).not.toHaveAttribute('readonly'));
    expect(compose()).toHaveValue('再画一把伞');
    expect(screen.getByRole('img', { name: '雨伞.png' })).toBeVisible();
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_1')!).pending).toBeNull();
    fireEvent.change(compose(), { target: { value: '修改后的文字' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.find((c) => c.url.endsWith('/messages'))?.body).toMatchObject({
      expected_channel_id: 'review',
      expected_channel_revision: 'second',
      content: '修改后的文字',
      attachment_ids: ['image-a'],
      idempotency_key: expect.not.stringMatching(/^unconfirmed$/),
    });
  });

  it('blocks a replay after the original channel is replaced under the same ID', async () => {
    pendingDraft();
    mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/settings': {
        ...settings,
        channels: [{ ...settings.channels[0], revision: 'replaced' }],
      },
      'GET /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed': unreceived,
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await screen.findByRole('button', { name: '返回编辑' });
    expect(screen.getByText('原渠道已修改或删除')).toBeVisible();
    expect(screen.queryByRole('button', { name: '按原内容重试' })).not.toBeInTheDocument();
  });

  it('recovers an acceptance racing with return to draft without sending again', async () => {
    pendingDraft();
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed': unreceived,
      'POST /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed/withdraw': {
        found: true,
        status: 'accepted',
        conversation: makeChat({
          messages: [{ id: 'late', role: 'assistant', content: '已收到这把伞。' }],
        }),
      },
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await userEvent.click(await screen.findByRole('button', { name: '返回编辑' }));
    expect(await screen.findByText('已收到这把伞。')).toBeVisible();
    expect(compose()).toHaveValue('');
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(0);
  });

  it('keeps a draft locked until a lost withdrawal can be confirmed', async () => {
    pendingDraft();
    let checks = 0;
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed': () =>
        ++checks === 1 ? unreceived : { ...unreceived, status: 'withdrawn' },
      'POST /api/ext/ai-assist/conversations/chat_1/requests/unconfirmed/withdraw': () => {
        throw new TypeError('Network disconnected');
      },
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await userEvent.click(await screen.findByRole('button', { name: '返回编辑' }));
    expect(await screen.findByText('Network disconnected')).toBeVisible();
    expect(compose()).toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await waitFor(() => expect(compose()).not.toHaveAttribute('readonly'));
    expect(compose()).toHaveValue('再画一把伞');
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(0);
  });

  it('refreshes the channel after a rejected stale send and keeps the draft editable', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    let changed = false;
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/settings': () => (changed ? switched : settings),
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => {
        changed = true;
        return Response.json(
          { kind: 'assist_channel_changed', detail: 'changed' },
          { status: 409 },
        );
      },
    });
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '不应自动改发' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(/请确认当前渠道后重新发送/);
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: '选择渠道' })).toHaveValue('review'),
    );
    expect(compose()).toHaveValue('不应自动改发');
    expect(compose()).not.toHaveAttribute('readonly');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
  });

  it('recovers a lost response from the request receipt without resending a historical request', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    const recovered = makeChat({
      title: '收到的原会话',
      messages: [{ id: 'answer', role: 'assistant', content: '这条消息早已收到。' }],
      // A newer request owns the current run. The historical receipt remains authoritative.
      run: { id: 'new-run', status: 'completed', request_key: 'newer-request' },
    });
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/*': {
        found: true,
        status: 'accepted',
        conversation: recovered,
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => {
        throw new TypeError('Connection closed after acceptance');
      },
    });
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    fireEvent.change(compose(), { target: { value: '先前的消息' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(/发送结果尚未确认/);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    expect(await screen.findByText('这条消息早已收到。')).toBeVisible();
    expect(screen.getByText('收到的原会话')).toBeVisible();
    expect(compose()).toHaveValue('');
    expect(screen.queryByRole('button', { name: '查询原请求' })).not.toBeInTheDocument();
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1);
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_1')!).pending).toBeNull();
  });

  it('rechecks before retrying and does not resend a request accepted after the first check', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    sessionStorage.setItem(
      'mio.assist.draft.chat_1',
      JSON.stringify({
        text: '待恢复的消息',
        attachments: [],
        pending: { id: 'chat_1', key: 'saved-key' },
      }),
    );
    let checks = 0;
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/saved-key': () => ({
        found: ++checks > 1,
        status: checks > 1 ? 'accepted' : 'not_found',
        conversation: makeChat(),
      }),
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await userEvent.click(await screen.findByRole('button', { name: '按原内容重试' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(checks).toBe(2);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('persists the original content and attachment IDs across a reload', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    sessionStorage.setItem(
      'mio.assist.draft.chat_1',
      JSON.stringify({
        text: '  原始消息  ',
        attachments: [{ id: 'img-original', name: '参考图.png', mime_type: 'image/png', url: '' }],
      }),
    );
    let attempts = 0;
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/*': {
        found: false,
        status: 'not_found',
        conversation: makeChat(),
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': () => {
        if (++attempts === 1) throw new TypeError('Disconnected');
        return makeChat();
      },
    });
    const first = renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await screen.findByText(/发送结果尚未确认/);
    const saved = JSON.parse(sessionStorage.getItem('mio.assist.draft.chat_1')!);
    expect(saved.pending.payload).toEqual({
      content: '原始消息',
      expected_channel_id: 'cloud',
      attachment_ids: ['img-original'],
    });
    first.unmount();
    // Composer content may differ in an older tab; replay must still use the immutable payload.
    sessionStorage.setItem(
      'mio.assist.draft.chat_1',
      JSON.stringify({ ...saved, text: '另一个草稿', attachments: [] }),
    );
    renderWithProviders(<AssistChat />);
    expect(compose()).toHaveValue('另一个草稿');
    expect(compose()).toHaveAttribute('readonly');
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await userEvent.click(await screen.findByRole('button', { name: '按原内容重试' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    const sent = calls.filter((c) => c.url.endsWith('/messages'));
    expect(sent).toHaveLength(2);
    expect(sent[1].body).toEqual(sent[0].body);
  });

  it('restores old drafts that only stored a request key', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    sessionStorage.setItem(
      'mio.assist.draft.chat_1',
      JSON.stringify({
        text: '  旧版草稿  ',
        attachments: [{ id: 'img-old', name: '旧图.png', mime_type: 'image/png', url: '' }],
        pending: { id: 'chat_1', key: 'legacy-key' },
      }),
    );
    const calls = mockFetch({
      ...baseRoutes(),
      'GET /api/ext/ai-assist/conversations/chat_1/requests/legacy-key': {
        found: false,
        status: 'not_found',
        conversation: makeChat(),
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    await userEvent.click(screen.getByRole('button', { name: '查询原请求' }));
    await userEvent.click(await screen.findByRole('button', { name: '按原内容重试' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.find((c) => c.url.endsWith('/messages'))!.body).toEqual({
      content: '旧版草稿',
      attachment_ids: ['img-old'],
      expected_channel_id: 'cloud',
      idempotency_key: 'legacy-key',
    });
  });

  it('keeps a failed new-conversation creation as an editable local draft', async () => {
    let attempts = 0;
    const calls = mockFetch({
      ...baseRoutes(),
      'POST /api/ext/ai-assist/conversations': () => {
        if (++attempts === 1) throw new TypeError('Cannot reach server');
        return makeChat({ messages: [] });
      },
      'POST /api/ext/ai-assist/conversations/chat_1/messages': makeChat(),
    });
    renderWithProviders(<AssistChat />);
    await screen.findByRole('option', { name: '我的渠道 · text-model' });
    fireEvent.change(compose(), { target: { value: '未发送的新会话' } });
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('Cannot reach server')).toBeVisible();
    expect(screen.queryByRole('button', { name: '查询原请求' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
    expect(compose()).not.toHaveAttribute('readonly');
    expect(compose()).toHaveValue('未发送的新会话');
    expect(localStorage.getItem('mio.assist.conversation')).toBeNull();
    expect(JSON.parse(sessionStorage.getItem('mio.assist.draft.new')!).pending).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(compose()).toHaveValue(''));
    expect(calls.filter((c) => c.url.endsWith('/messages'))).toHaveLength(1);
    expect(calls.filter((c) => c.url.includes('/requests/'))).toHaveLength(0);
  });

  it('does not present completed tool calls as pending approvals', async () => {
    localStorage.setItem('mio.assist.conversation', 'chat_1');
    mockFetch(
      baseRoutes(
        makeChat({
          run: {
            id: 'run1',
            status: 'completed',
            pending_calls: [
              { id: 'old-call', name: 'mio_call', arguments: {}, status: 'completed' },
            ],
          },
        }),
      ),
    );
    renderWithProviders(<AssistChat />);
    await screen.findByText('我们从雨后的书店开始。');
    expect(screen.queryByRole('button', { name: '允许这次操作' })).not.toBeInTheDocument();
    expect(screen.queryByText('等待你确认')).not.toBeInTheDocument();
  });
});
