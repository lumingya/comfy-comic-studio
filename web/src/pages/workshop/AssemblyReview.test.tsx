import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AssembleVars, AssemblyPreview, AssemblyVariable } from '../../api/workshop';
import i18n, { setLocale } from '../../i18n';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { AssemblyReview } from './AssemblyReview';

function report(body: AssembleVars): AssemblyPreview {
  const variable = (key: string, field: string): AssemblyVariable =>
    Object.hasOwn(body.variables ?? {}, key)
      ? {
          key,
          field,
          value: body.variables![key],
          status: body.variables![key] ? 'resolved' : 'empty',
          source: 'request',
          chain: [key],
        }
      : { key, field, value: null, status: 'missing', source: 'missing', chain: [key] };
  return {
    title: body.title,
    storyboard_id: body.storyboard_id,
    profile_id: 'profile',
    preset_ids: [],
    panels: Array.from({ length: 60 }, (_, order) => {
      const n = order + 1;
      return {
        panel_id: `scene-${n}`,
        order,
        title: `Scene ${n}`,
        profile_id: 'profile',
        dialect: 'tags',
        positive: `Prompt ${n}`,
        negative: '',
        dialogues: [`Line ${n}`],
        lettering_mode: 'local',
        lettering_texts: [],
        variables:
          n === 2
            ? [variable('weather', 'overrides.raw_prompt')]
            : n === 60
              ? [variable('person', 'dialogues.0'), variable('place', 'dialogues.0')]
              : [],
      };
    }),
  };
}

function Review() {
  const [variables, setVariables] = useState<Record<string, string>>({});
  const body = { title: 'Work', storyboard_id: 'story', preset_ids: [], variables };
  return <AssemblyReview body={body} variables={variables} onVariables={setVariables} />;
}

function setup(
  response: (body: AssembleVars) => AssemblyPreview | Promise<AssemblyPreview> = report,
) {
  const calls = mockFetch({
    'POST /api/workshop/assemble/preview': (body: unknown) => response(body as AssembleVars),
  });
  renderWithProviders(<Review />);
  return calls;
}

// Hold the actual network response after the preview's input debounce, including
// refetches for previously cached bodies such as undo.
function delayedReview() {
  let initial = true;
  const pending: (() => void)[] = [];
  const calls = setup((body) => {
    if (initial) {
      initial = false;
      return report(body);
    }
    return new Promise<AssemblyPreview>((resolve) => pending.push(() => resolve(report(body))));
  });
  const waitForRequest = async () => {
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(screen.getByRole('status')).toHaveTextContent('正在核对实际替换结果');
    expect(screen.queryByRole('article')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByText(/处待核对|变量待核对|已替换|未定义/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Prompt \d+$/)).not.toBeInTheDocument();
    return pending.shift()!;
  };
  return { calls, waitForRequest };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('focused assembly review', () => {
  it('keeps red issue counts readable on selected tabs in both default themes', async () => {
    // jsdom exposes the declarations but does not composite color-mix over the selected tab.
    const { readFileSync } = await vi.importActual<{
      readFileSync: (path: URL, encoding: 'utf8') => string;
    }>('node:fs');
    const moduleUrl = import.meta.url;
    const style = document.createElement('style');
    style.textContent = ['../../styles/base.css', './assembly-review.css']
      .map((path) => readFileSync(new URL(path, moduleUrl), 'utf8'))
      .join('\n');
    document.head.append(style);
    const rules = Array.from(style.sheet!.cssRules).filter(
      (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule,
    );
    style.remove();
    const rule = (selector: string) => rules.find((item) => item.selectorText === selector)!.style;
    const badge = rule('.assembly-review-count');
    const redShare = (color: string, other: string) => {
      const mix = color.match(/^color-mix\(in srgb, var\(--red\) (\d+)%, (.+)\)$/);
      expect(mix?.[2]).toBe(other);
      return Number(mix?.[1]) / 100;
    };
    const ink = redShare(badge.color, 'var(--text)');
    const tint = redShare(badge.background, 'transparent');
    const selected = rule(".assembly-review-navigation [role='tab'][aria-selected='true']");
    expect(selected.background).toBe('var(--panel-2)');

    for (const theme of [':root', "[data-theme='light']"]) {
      const palette = rule(theme);
      const rgb = (key: string) =>
        palette
          .getPropertyValue(key)
          .match(/[a-f\d]{2}/gi)!
          .map((hex) => parseInt(hex, 16));
      const red = rgb('--red');
      const luminance = (base: string, share: number) => {
        const [r, g, b] = rgb(base).map((channel, i) => {
          const value = (channel * (1 - share) + red[i] * share) / 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const fg = luminance('--text', ink);
      const bg = luminance('--panel-2', tint);
      expect((Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05), theme).toBeGreaterThanOrEqual(
        4.5,
      );
    }
  });

  it('distinguishes an empty preview from one or more checked scenes in English', async () => {
    await setLocale('en');
    try {
      const checked = (count: number) => i18n.t('ws.assemble.review.checked', { count });
      expect(checked(0)).toBe('No scenes to check');
      expect(checked(1)).toBe('Variables checked in 1 scene');
      expect(checked(12)).toBe('Variables checked in 12 scenes');
    } finally {
      await setLocale('zh-CN');
    }
  });

  it('flags a blank built-in until a creator supplies a value or chooses an empty one', async () => {
    setup((body) => {
      const result = report(body);
      result.panels = result.panels.slice(0, 2);
      const value = body.variables?.['画风'];
      result.panels[1].variables = [
        {
          key: '画风',
          field: 'overrides.raw_prompt',
          chain: ['画风'],
          source: value === undefined ? 'builtin' : 'request',
          status: value ? 'resolved' : 'empty',
          value: value ?? '',
        },
        {
          key: 'scene',
          field: 'overrides.raw_prompt',
          chain: ['scene'],
          source: 'preset',
          status: 'empty',
          value: '',
        },
      ];
      return result;
    });

    const problem = { name: /第 2 幕.*\{画风\}.*未赋值/ };
    expect(await screen.findByRole('button', problem)).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('1 处变量待核对');
    expect(screen.getByText('原始提示词 · 内置 · 未赋值')).toBeVisible();
    expect(screen.getByText('原始提示词 · 预设 · 空值')).toBeVisible();
    expect(screen.getByRole('article').querySelector('q')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: '使用空值' }));
    await screen.findByText('已核对 2 幕的变量');
    expect(screen.getByText('原始提示词 · 本次临时值 · 空值')).toBeVisible();
    expect(screen.queryByRole('button', problem)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '撤销临时值' }));
    await screen.findByRole('button', problem);
    expect(screen.getByRole('textbox', { name: '临时变量 画风' })).toHaveFocus();
    await userEvent.type(screen.getByRole('textbox', { name: '临时变量 画风' }), '水彩');
    await screen.findByText('已核对 2 幕的变量');
    expect(screen.getByRole('textbox', { name: '临时变量 画风' })).toHaveValue('水彩');
    expect(screen.getByRole('article').querySelector('q')).toHaveTextContent('水彩');
  });

  it('finds blank final positive prompts even with dialogue, negative text or an empty variable', async () => {
    setup((body) => {
      const result = report({ ...body, variables: { weather: '' } });
      result.panels = result.panels.slice(0, 4);
      result.panels[1].positive = '  \n ';
      result.panels[1].negative = 'crowds';
      result.panels[3].positive = '';
      return result;
    });

    await screen.findByText('2 / 4 幕的正向提示词为空。');
    expect(screen.queryByText(/已核对 \d+ 幕的变量/)).not.toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /Scene 2.*正向提示词为空/ })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(screen.getByText('（空）')).toBeVisible();
    expect(screen.getByText('crowds')).toBeVisible();
    await userEvent.click(screen.getByRole('checkbox', { name: '仅看待核对的分幕' }));
    expect(screen.getAllByRole('tab')).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: '下一幕' }));
    expect(screen.getByText('Line 4')).toBeVisible();
    const link = screen.getByRole('link', { name: '在新标签页编辑分镜原稿的第 4 幕' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('href', '/workshop/story/story?frame=scene-4');
  });

  it('keeps the variable editor and both counts when every positive prompt is blank', async () => {
    setup((body) => {
      const result = report(body);
      result.panels = result.panels.slice(0, 3).map((scene) => ({ ...scene, positive: '' }));
      return result;
    });

    await screen.findByText('3 / 3 幕的正向提示词为空。');
    expect(screen.getByRole('status')).toHaveTextContent('1 处变量待核对');
    expect(screen.getByRole('textbox', { name: '临时变量 weather' })).toBeVisible();
    await userEvent.click(screen.getByRole('checkbox', { name: '仅看有问题的分幕' }));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '使用空值' }));
    await screen.findByText('3 / 3 幕的正向提示词为空。');
    expect(screen.getAllByRole('tab')).toHaveLength(3);
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText('Line 2')).toBeVisible();
  });

  it('shows the resolved lettering mode for the selected scene before submitting', async () => {
    setup((body) => {
      const result = report(body);
      result.panels[1].lettering_mode = 'model';
      return result;
    });
    expect(await screen.findByText('台词 1 · 模型绘字')).toBeVisible();
    await userEvent.click(screen.getByRole('button', { name: '下一幕' }));
    expect(screen.getByText('台词 1 · 本地排字')).toBeVisible();
    expect(screen.queryByText('台词 1 · 模型绘字')).toBeNull();
  });

  it('renders one of sixty scenes and jumps to an exact variable within the shared dialogue field', async () => {
    setup();
    expect(await screen.findByText('共 60 幕 · 3 处变量待核对')).toHaveAttribute('role', 'status');
    const tabs = within(screen.getByRole('tablist', { name: '核对分幕' }));
    expect(tabs.getAllByRole('tab')).toHaveLength(60);
    expect(screen.getAllByRole('article')).toHaveLength(1);
    expect(screen.getByText('Prompt 2')).toBeVisible();
    expect(screen.queryByText('Prompt 60')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: '仅看有问题的分幕' }));
    expect(tabs.getAllByRole('tab')).toHaveLength(2);

    const jump = screen.getByRole('combobox', { name: '跳到变量问题…' });
    const place = within(jump).getByRole('option', { name: /第 60 幕.*place/ });
    await userEvent.selectOptions(jump, place);
    expect(tabs.getByRole('tab', { name: /Scene 60/, selected: true })).toBeVisible();
    const missing = screen.getByRole('listitem', { name: '台词 1 · {place}' });
    expect(missing).toHaveFocus();
    expect(missing.querySelector('span')).toHaveTextContent(/^台词 1 · 未定义$/);
    expect(missing.querySelector('q')).toBeNull();
    expect(screen.getByRole('listitem', { name: '台词 1 · {person}' })).not.toHaveFocus();
    expect(screen.getByText('Line 60')).toBeVisible();
    expect(screen.queryByText('Line 2')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '下一幕' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: '上一幕' }));
    expect(screen.getByText('Prompt 2')).toBeVisible();
    await userEvent.click(tabs.getByRole('tab', { name: /Scene 2/ }));
    await userEvent.keyboard('{ArrowRight}');
    expect(tabs.getByRole('tab', { name: /Scene 60/, selected: true })).toHaveFocus();
  });

  it('keeps typing in one field across delayed results, including a filtered-out issue', async () => {
    const { waitForRequest } = delayedReview();
    await screen.findByText('Prompt 2');
    await userEvent.click(screen.getByRole('checkbox', { name: '仅看有问题的分幕' }));
    const input = screen.getByRole('textbox', { name: '临时变量 weather' });
    await userEvent.type(input, 'rai');
    const first = await waitForRequest();
    expect(input).toHaveFocus();
    first();
    await screen.findByText('共 60 幕 · 2 处变量待核对');
    expect(input).toHaveFocus();
    await userEvent.keyboard('n');
    const second = await waitForRequest();
    expect(screen.queryByText('rai')).not.toBeInTheDocument();
    expect(input).toHaveValue('rain');
    second();
    await screen.findByText('rain');
    expect(input).toHaveFocus();
    expect(screen.getByRole('listitem', { name: '原始提示词 · {weather}' })).toHaveTextContent(
      '已替换',
    );
    expect(screen.queryByRole('button', { name: /第 2 幕.*weather/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: '下一幕' }));
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByText('Prompt 60')).toBeVisible();
  });

  it.each(['mouse', 'touch', 'keyboard'])(
    'keeps the last filtered edit through blur and clears the filter once by %s',
    async (method) => {
      const user = userEvent.setup();
      setup((body) => {
        const result = report(body);
        result.panels[8].variables = [result.panels[59].variables[0]];
        result.panels.length = 12;
        return result;
      });
      const filter = await screen.findByRole('checkbox', { name: '仅看有问题的分幕' });
      await user.click(filter);
      expect(screen.getAllByRole('tab')).toHaveLength(2);
      await user.type(screen.getByRole('textbox', { name: '临时变量 weather' }), '晴天');
      await screen.findByText('共 12 幕 · 1 处变量待核对');
      await user.click(screen.getByRole('tab', { name: /Scene 9/ }));
      const input = screen.getByRole('textbox', { name: '临时变量 person' });
      await user.type(input, '版画');
      expect(await screen.findByText('已核对 12 幕的变量')).toHaveAttribute('role', 'status');
      expect(input).toHaveFocus();
      expect(filter).toBeChecked();
      expect(filter).toBeEnabled();
      expect(filter).toHaveAccessibleName('仅看当前分幕');

      if (method === 'mouse') {
        // The dialog must not shrink and move the checkbox before mouseup.
        await user.pointer({ target: filter, keys: '[MouseLeft>]' });
        expect(filter).toHaveFocus();
        expect(filter).toBeChecked();
        expect(input).toBeVisible();
        expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Scene 9');
        await user.pointer({ keys: '[/MouseLeft]' });
      } else if (method === 'touch') {
        await user.pointer({ target: filter.closest('label')!, keys: '[TouchA]' });
      } else {
        for (let i = 0; i < 3 && document.activeElement !== filter; i++) {
          await user.tab({ shift: true });
        }
        expect(filter).toHaveFocus();
        expect(input).toBeVisible();
        await user.keyboard(' ');
      }

      expect(filter).not.toBeChecked();
      expect(filter).toBeDisabled();
      expect(filter).toHaveAccessibleName('仅看有问题的分幕');
      expect(screen.getAllByRole('tab')).toHaveLength(12);
      expect(screen.getByRole('tab', { name: /Scene 9/, selected: true })).toHaveFocus();
      expect(input).toHaveValue('版画');
      await user.click(screen.getByRole('tab', { name: /Scene 2$/ }));
      expect(screen.getByRole('textbox', { name: '临时变量 weather' })).toHaveValue('晴天');
    },
  );

  it('keeps the unchecked filter in place at zero and re-enables it on undo', async () => {
    const user = userEvent.setup();
    setup((body) => {
      const result = report(body);
      result.panels.length = 12;
      return result;
    });
    const filter = await screen.findByRole('checkbox', { name: '仅看有问题的分幕' });
    const input = screen.getByRole('textbox', { name: '临时变量 weather' });
    await user.type(input, '版画');
    await screen.findByText('已核对 12 幕的变量');
    expect(screen.getByRole('checkbox')).toBe(filter);
    expect(filter).toBeDisabled();
    expect(input).toHaveFocus();
    await user.click(filter);
    expect(filter).not.toBeChecked();
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Scene 2');
    expect(input).toHaveValue('版画');
    await user.click(screen.getByRole('button', { name: '撤销临时值' }));
    await screen.findByText('共 12 幕 · 1 处变量待核对');
    expect(filter).toBeEnabled();
    expect(filter).not.toBeChecked();
    expect(input).toHaveFocus();
    await user.click(filter);
    expect(screen.getAllByRole('tab')).toHaveLength(1);
    expect(screen.getByRole('tab', { selected: true })).toHaveTextContent('Scene 2');
  });

  it('moves keyboard focus to the chosen tab when a scene arrow becomes disabled', async () => {
    const user = userEvent.setup();
    setup();
    await screen.findByText('Prompt 2');
    const prev = screen.getByRole('button', { name: '上一幕' });
    const next = screen.getByRole('button', { name: '下一幕' });
    prev.focus();
    await user.keyboard('{Enter}');
    expect(prev).toBeDisabled();
    expect(screen.getByRole('tab', { name: /Scene 1$/, selected: true })).toHaveFocus();
    await user.click(screen.getByRole('tab', { name: /Scene 58$/ }));
    next.focus();
    await user.keyboard('{Enter}');
    expect(next).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(next).toBeDisabled();
    expect(screen.getByRole('tab', { name: /Scene 60/, selected: true })).toHaveFocus();
  });

  it('reveals a clipped tab on resize without resetting manual horizontal scroll', async () => {
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      'ResizeObserver',
      vi.fn((callback: () => void) => ({
        observe: (element: Element) => observers.set(element, callback),
        disconnect: vi.fn(),
      })),
    );
    setup();
    const list = await screen.findByRole('tablist');
    const fourth = within(list).getByRole('tab', { name: /Scene 4$/ });
    let width = 600;
    vi.spyOn(list, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, width, 40));
    vi.spyOn(fourth, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(412 - list.scrollLeft, 0, 130, 32),
    );
    await userEvent.click(fourth);
    expect(list.scrollLeft).toBe(0);
    const resize = observers.get(list)!;
    width = 240;
    resize();
    expect(list.scrollLeft).toBe(306);
    expect(screen.getByText('Prompt 4')).toBeVisible();
    list.scrollLeft = 50;
    resize();
    expect(list.scrollLeft).toBe(50);
    width = 580;
    resize();
    expect(list.scrollLeft).toBe(50);
  });

  it.each([
    { width: 568, top: 212, height: 340, row: 34, buttonOffset: 0 },
    { width: 280, top: 309, height: 320, row: 54, buttonOffset: 44 },
  ])(
    'anchors the active control through empty and undo at $width px',
    async ({ width, top, height, row, buttonOffset }) => {
      const { calls, waitForRequest } = delayedReview();
      await screen.findByText('Prompt 2');
      const scroll = screen.getByRole('tabpanel');
      const input = screen.getByRole('textbox', { name: '临时变量 weather' });
      const action = screen.getByRole('button', { name: '使用空值' });
      const findings = scroll.querySelector<HTMLElement>('.assembly-review-findings')!;
      const result = screen.getByRole('article');

      // jsdom has no layout. Model the variable row below a jump menu and a changing
      // list of issues, with its action wrapped below the textbox on narrow screens.
      scroll.scrollTop = 236;
      vi.spyOn(scroll, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, top, width, height));
      vi.spyOn(result, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 540));
      vi.spyOn(findings, 'getBoundingClientRect').mockImplementation(
        () => new DOMRect(0, 0, width, 36 + findings.querySelectorAll('li').length * row),
      );
      const rect = (offset: number) =>
        new DOMRect(
          0,
          top + 300 + findings.getBoundingClientRect().height + offset - scroll.scrollTop,
          width,
          36,
        );
      vi.spyOn(input, 'getBoundingClientRect').mockImplementation(() => rect(0));
      vi.spyOn(action, 'getBoundingClientRect').mockImplementation(() => rect(buttonOffset));

      await userEvent.click(input);
      await userEvent.tab();
      expect(action).toHaveFocus();
      const before = input.getBoundingClientRect().top;
      await userEvent.keyboard('{Enter}');
      const empty = await waitForRequest();
      expect(action).toHaveFocus();
      expect(action).toHaveAccessibleName('撤销临时值');
      expect(input.getBoundingClientRect().top).toBe(before);
      empty();
      await screen.findByText('原始提示词 · 本次临时值 · 空值');
      expect(action).toHaveFocus();
      expect(input.getBoundingClientRect().top).toBe(before);

      await userEvent.keyboard('{Enter}');
      const undo = await waitForRequest();
      expect(input).toHaveFocus();
      expect(input.getBoundingClientRect().top).toBe(before);
      expect(findings.style.getPropertyValue('--review-height')).toBe('36px');
      expect(result.style.getPropertyValue('--review-height')).toBe('540px');
      undo();
      await screen.findByText('共 60 幕 · 3 处变量待核对');
      expect(input).toHaveFocus();
      expect(input.getBoundingClientRect().top).toBe(before);
      expect(scroll.scrollTop).toBe(236);
      expect(calls.every(({ url }) => url === '/api/workshop/assemble/preview')).toBe(true);
    },
  );

  it('keeps scene navigation and horizontal position while refreshing counts', async () => {
    const { waitForRequest } = delayedReview();
    await screen.findByText('Prompt 2');
    const list = screen.getByRole('tablist');
    const selected = within(list).getByRole('tab', { selected: true });
    const fourth = within(list).getByRole('tab', { name: /Scene 4$/ });
    const filter = screen.getByRole('checkbox', { name: '仅看有问题的分幕' });
    const expectStableControls = () => {
      expect(within(list).getByRole('tab', { selected: true })).toBe(selected);
      expect(within(list).getAllByRole('tab')[3]).toBe(fourth);
      expect(screen.getByRole('checkbox', { name: '仅看有问题的分幕' })).toBe(filter);
    };
    expect(selected).toHaveAccessibleName(/Scene 2.*1 处待核对/);
    expectStableControls();
    await userEvent.type(screen.getByRole('textbox', { name: '临时变量 weather' }), '版画');
    const finish = await waitForRequest();
    expect(selected).toHaveAccessibleName(/Scene 2$/);
    expect(list.querySelector('.assembly-review-count')).toBeNull();
    expectStableControls();

    // The user scrolls horizontally to the fourth scene before the response arrives.
    list.scrollLeft = 184;
    vi.spyOn(list, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 188, 36));
    vi.spyOn(selected, 'getBoundingClientRect').mockReturnValue(new DOMRect(-50, 0, 130, 32));
    finish();
    await screen.findByText('共 60 幕 · 2 处变量待核对');
    expectStableControls();
    expect(list.scrollLeft).toBe(184);
    expect(selected).toHaveAccessibleName(/Scene 2$/);
    await userEvent.click(fourth);
    expect(screen.getByText('Prompt 4')).toBeVisible();
    await userEvent.click(filter);
    expect(filter).toBeChecked();
    expect(screen.getByText('Prompt 60')).toBeVisible();
  });

  it('allows immediate undo and respects a new scene and field while another check is pending', async () => {
    const { waitForRequest } = delayedReview();
    await screen.findByText('Prompt 2');
    const original = screen.getByRole('textbox', { name: '临时变量 weather' });
    fireEvent.click(screen.getByRole('button', { name: '使用空值' }));
    fireEvent.click(screen.getByRole('button', { name: '撤销临时值' }));
    expect(original).toHaveFocus();
    fireEvent.change(original, { target: { value: 'rain' } });
    const finish = await waitForRequest();
    await userEvent.click(screen.getByRole('tab', { name: /Scene 60/ }));
    const next = screen.getByRole('textbox', { name: '临时变量 place' });
    await userEvent.click(next);
    finish();
    await screen.findByText('Prompt 60');
    expect(next).toHaveFocus();
    expect(screen.queryByText('Prompt 2')).not.toBeInTheDocument();
    expect(screen.getAllByRole('article')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: /第 60 幕.*person/ }));
    expect(screen.getByRole('listitem', { name: '台词 1 · {person}' })).toHaveFocus();
  });
});
