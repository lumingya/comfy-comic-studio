import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GenerationOptions } from '../../api/workshop';
import { configurationRoutes, configSettings } from '../../test/configuration';
import { series, episode } from '../../test/fixtures';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { GenerationSettings, generationValid, useGenerationServices } from './GenerationSettings';
import PresetsTab from './PresetsTab';

afterEach(() => vi.unstubAllGlobals());

describe('generation controls', () => {
  it.each([
    { candidates: 2, width: 640, height: 896 },
    { candidates: 2, width: 5120, height: null },
    { candidates: 2, width: null, height: null },
  ])('keeps imported task defaults ahead of remembered route settings: %j', async (defaults) => {
    mockFetch(
      configurationRoutes({
        'GET /api/settings': {
          ...configSettings,
          generation_defaults: { 'workflow:wf_demo': { candidates: 8, width: 768, height: 1024 } },
        },
      }),
    );
    function Editor() {
      const [value, setValue] = useState<GenerationOptions>();
      return (
        <>
          <GenerationSettings
            services={useGenerationServices(value)}
            onChange={setValue}
            sourceDefaults={defaults}
          />
          <output data-testid="submitted">{JSON.stringify(value)}</output>
        </>
      );
    }
    renderWithProviders(<Editor />);
    const route = await screen.findByLabelText('出图工作流或云端服务');
    await waitFor(() => expect(route).toBeEnabled());
    fireEvent.change(route, { target: { value: 'workflow:wf_demo' } });
    expect(JSON.parse(screen.getByTestId('submitted').textContent!)).toEqual({
      workflow_id: 'wf_demo',
      ...defaults,
    });
    fireEvent.change(screen.getByLabelText('每幕生成张数'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('画面尺寸'), { target: { value: 'original' } });
    expect(JSON.parse(screen.getByTestId('submitted').textContent!)).toEqual({
      workflow_id: 'wf_demo',
      candidates: 3,
      width: null,
      height: null,
    });
  });

  it('allows count editing and blocks invalid dimensions before submission', async () => {
    mockFetch(configurationRoutes());
    function Editor() {
      const [value, setValue] = useState<GenerationOptions>({
        workflow_id: 'wf_demo',
        candidates: 1,
      });
      return (
        <>
          <GenerationSettings services={useGenerationServices(value)} onChange={setValue} />
          <button disabled={!generationValid(value)}>Submit</button>
        </>
      );
    }
    renderWithProviders(<Editor />);
    const count = await screen.findByLabelText('每幕生成张数');
    await waitFor(() => expect(count).toBeEnabled());
    fireEvent.change(count, { target: { value: '' } });
    expect(count).toHaveValue(null);
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    fireEvent.change(count, { target: { value: '12' } });
    fireEvent.blur(count);
    expect(count).toHaveValue(12);
    fireEvent.change(screen.getByLabelText('画面尺寸'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('宽度（像素）'), { target: { value: '8193' } });
    expect(screen.getByRole('button', { name: 'Submit' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('宽度（像素）'), { target: { value: '768' } });
    expect(screen.getByRole('button', { name: 'Submit' })).toBeEnabled();
  });

  it('edits user-defined negative variables without dedicated prompt additions', async () => {
    const preset = {
      id: 'p',
      title: 'Watercolor',
      groups: [],
      bindings: [],
      entries: [{ id: 'v', key: 'negative', label: '负向词', value: '', hint: '', group_id: null }],
    };
    const workshop = { ...series, id: 'ws', kind: 'workshop', presets: [preset] };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workshop': workshop,
        'GET /api/series': [],
        'PATCH /api/series/ws': (body: unknown) => ({ ...workshop, ...(body as object) }),
      }),
    );
    renderWithProviders(<PresetsTab />, '/workshop/presets');
    fireEvent.change(await screen.findByLabelText('负向词'), { target: { value: 'watermark' } });
    expect(screen.queryByLabelText('正向追加词')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('负向追加词')).not.toBeInTheDocument();
    await waitFor(() =>
      expect(calls.find((call) => call.method === 'PATCH')?.body).toMatchObject({
        presets: [{ ...preset, entries: [{ ...preset.entries[0], value: 'watermark' }] }],
      }),
    );
  });

  it('locks the submitting preview and retries a failed start without another album', async () => {
    const workshop = {
      ...series,
      id: 'ws',
      kind: 'workshop',
      presets: [{ id: 'p', title: 'Watercolor', groups: [], bindings: [], entries: [] }],
    };
    let starts = 0;
    let rejectStart!: () => void;
    const queue = new Promise<void>((resolve) => {
      rejectStart = resolve;
    });
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workshop': workshop,
        'GET /api/series': [],
        'POST /api/workshop/preview': { series, episode },
        'POST /api/workshop/queue/start': async () => {
          if (++starts !== 1) return {};
          await queue;
          return { fault: '无法保存生成队列' };
        },
      }),
    );
    renderWithProviders(<PresetsTab />, '/workshop/presets');
    fireEvent.click(await screen.findByRole('button', { name: '独立试绘' }));
    fireEvent.change(screen.getByLabelText('画面描述'), { target: { value: 'a quiet sea' } });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    const start = screen.getByRole('button', { name: '开始生成' });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(starts).toBe(1));
    const dialog = screen.getByRole('dialog', { name: '预设独立试绘' });
    const cancel = within(dialog).getByRole('button', { name: '取消' });
    const dismiss = within(dialog).getByRole('button', { name: '关闭' });
    expect(start).toBeDisabled();
    expect(start).toHaveTextContent('正在提交');
    expect(cancel).toBeDisabled();
    expect(dismiss).toBeDisabled();
    expect(screen.getByLabelText('画面描述')).toBeDisabled();
    fireEvent.click(cancel);
    fireEvent.click(dismiss);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog).toBeInTheDocument();
    rejectStart();
    await waitFor(() => {
      expect(starts).toBe(1);
      expect(start).toBeEnabled();
    });
    expect(cancel).toBeEnabled();
    expect(dismiss).toBeEnabled();
    expect(screen.getByLabelText('画面描述')).toBeEnabled();
    fireEvent.click(start);
    await waitFor(() => expect(starts).toBe(2));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(calls.filter((call) => call.url === '/api/workshop/preview')).toHaveLength(1);
  });

  it('keeps a preview receipt key after a lost response and replaces it when the prompt changes', async () => {
    const workshop = {
      ...series,
      id: 'ws',
      kind: 'workshop',
      presets: [{ id: 'p', title: 'Watercolor', groups: [], bindings: [], entries: [] }],
    };
    const calls = mockFetch(
      configurationRoutes({
        'GET /api/workshop': workshop,
        'GET /api/series': [],
        'POST /api/workshop/preview': () =>
          new Response(JSON.stringify({ detail: 'response lost' }), { status: 503 }),
      }),
    );
    renderWithProviders(<PresetsTab />, '/workshop/presets');
    fireEvent.click(await screen.findByRole('button', { name: '独立试绘' }));
    const prompt = screen.getByLabelText('画面描述');
    fireEvent.change(prompt, { target: { value: 'a quiet sea' } });
    await waitFor(() => expect(screen.getByLabelText('出图工作流或云端服务')).toBeEnabled());
    fireEvent.change(screen.getByLabelText('出图工作流或云端服务'), {
      target: { value: 'workflow:wf_demo' },
    });
    const start = screen.getByRole('button', { name: '开始生成' });
    const sent = () =>
      calls
        .filter((call) => call.url === '/api/workshop/preview')
        .map((call) => call.body as { idempotency_key: string });
    fireEvent.click(start);
    await waitFor(() => {
      expect(sent()).toHaveLength(1);
      expect(start).toBeEnabled();
    });
    fireEvent.click(start);
    await waitFor(() => {
      expect(sent()).toHaveLength(2);
      expect(start).toBeEnabled();
    });
    expect(sent()[0].idempotency_key).toBeTruthy();
    expect(sent()[0].idempotency_key).toBe(sent()[1].idempotency_key);
    fireEvent.change(prompt, { target: { value: 'a sunny sea' } });
    fireEvent.click(start);
    await waitFor(() => expect(sent()).toHaveLength(3));
    expect(sent()[2].idempotency_key).not.toBe(sent()[1].idempotency_key);
  });
});
