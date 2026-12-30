import { afterEach, describe, expect, it, vi } from 'vitest';

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: URL, encoding: 'utf8') => string;
}>('node:fs');

// CSS imports are disabled in Vitest; an indirect URL also avoids Vite's asset rewrite.
const moduleUrl = import.meta.url;
const backdropCss = readFileSync(new URL('./themeBackdrop.css', moduleUrl), 'utf8');
const frames: HTMLIFrameElement[] = [];

afterEach(() => {
  for (const frame of frames.splice(0)) frame.remove();
});

const surfaces = [
  ['Radix modal', '<div class="dialog lg"></div>', '.dialog'],
  ['Radix drawer', '<aside class="drawer"></aside>', '.drawer'],
  ['command palette', '<dialog class="command-dialog" open></dialog>', '.command-dialog'],
  ['prompt completion', '<div id="prompt-completion" role="listbox"></div>', '#prompt-completion'],
  ['assembly modal', '<dialog id="modal" open></dialog>', '#modal'],
  ['help dialog', '<dialog id="guide-dialog" open></dialog>', '#guide-dialog'],
  ['template customization', '<dialog class="template-dialog" open></dialog>', '.template-dialog'],
  [
    'template preview',
    '<dialog class="album-preview-dialog" open></dialog>',
    '.album-preview-dialog',
  ],
  [
    'reader export drawer',
    '<dialog id="reader" open><aside class="presentation-drawer export-drawer"></aside></dialog>',
    '.export-drawer',
  ],
] as const;

function mount(
  markup: string,
  selector: string,
  mode: string,
  dynamic?: boolean,
  background = dynamic,
) {
  const frame = document.createElement('iframe');
  frames.push(frame);
  document.body.append(frame);
  const doc = frame.contentDocument!;
  doc.documentElement.dataset.theme = mode;
  if (background !== undefined) {
    doc.documentElement.dataset.themeBackground = String(background);
  }
  if (dynamic !== undefined) {
    doc.documentElement.dataset.themeDynamicBackground = String(dynamic);
  }
  const style = doc.createElement('style');
  style.textContent = backdropCss;
  doc.head.append(style);
  doc.body.innerHTML = markup;
  expect(style.sheet?.cssRules.length).toBeGreaterThan(0);
  const rules = Array.from(style.sheet!.cssRules).filter(
    (rule): rule is CSSStyleRule => rule.type === CSSRule.STYLE_RULE,
  );
  const target = doc.querySelector(selector)!;
  const matchingRules = rules.filter(
    (rule) => !rule.selectorText.includes('::') && target.matches(rule.selectorText),
  );
  return { rules, matchingRules, target };
}

describe('wallpaper navigation and workspace surfaces', () => {
  const editor = 'var(--wallpaper-editor, var(--modal-surface))';
  const sidebar = [
    '.sidebar',
    '<aside class="sidebar"></aside>',
    'var(--wallpaper-navigation, var(--side))',
  ] as const;
  const workspaces = [
    ['.settings-layout', '<div class="settings-layout"></div>', editor],
    ['.assembly-workshop', '<div class="assembly-workshop"></div>', editor],
    ['.config-page', '<div class="config-page"></div>', editor],
    ['.extension-center', '<div class="extension-center"></div>', editor],
    ['#mio-home', '<section id="mio-home"></section>', editor],
    ['#collection-home', '<section id="collection-home"></section>', editor],
    ['.page', '<main class="main"><div class="page"></div></main>', editor],
  ] as const;
  it.each([
    sidebar,
    [
      '.topbar',
      '<header class="topbar"></header>',
      'var(--wallpaper-overlay, var(--modal-surface))',
    ],
    [
      '.statusbar',
      '<footer class="statusbar"></footer>',
      'var(--wallpaper-overlay, var(--modal-surface))',
    ],
    ...workspaces,
  ] as const)('protects %s whenever a wallpaper is visible', (selector, markup, expected) => {
    const backgrounds = (mode: string, dynamic: boolean, background: boolean) =>
      mount(markup, selector, mode, dynamic, background)
        .matchingRules.map((rule) => rule.style.getPropertyValue('background'))
        .filter(Boolean);
    for (const mode of ['dark', 'light']) {
      expect(backgrounds(mode, false, false)).toEqual([]);
      expect(backgrounds(mode, false, true)).toEqual([expected]);
      expect(backgrounds(mode, true, true)).toEqual([expected]);
    }
  });

  it.each([sidebar, ...workspaces])(
    'softens the wallpaper behind %s only for still images',
    (selector, markup) => {
      const filters = (dynamic: boolean, background: boolean) => {
        const { rules, matchingRules, target } = mount(
          markup,
          selector,
          'light',
          dynamic,
          background,
        );
        for (const rule of matchingRules) {
          expect(rule.style.getPropertyValue('backdrop-filter')).toBe('');
        }
        return rules
          .filter(
            (rule) =>
              rule.selectorText.endsWith('::before') &&
              target.matches(rule.selectorText.slice(0, -'::before'.length)),
          )
          .map((rule) => rule.style.getPropertyValue('backdrop-filter'))
          .filter(Boolean);
      };
      expect(filters(false, true)).toEqual(['blur(8px)']);
      expect(filters(false, false)).toEqual([]);
      expect(filters(true, true)).toEqual([]);
    },
  );

  it('leaves page content nested inside another workspace alone', () => {
    const { matchingRules } = mount(
      '<main class="main"><section class="extension-center"><div class="page"></div></section></main>',
      '.page',
      'light',
      false,
      true,
    );
    expect(matchingRules.some((rule) => rule.style.getPropertyValue('background'))).toBe(false);
  });
});

describe('dynamic wallpaper overlay surfaces', () => {
  it.each(surfaces)('gives the %s a stable surface in both theme modes', (_, markup, selector) => {
    for (const mode of ['light', 'dark']) {
      const { matchingRules } = mount(markup, selector, mode, true);
      const backgrounds = matchingRules
        .map((rule) => rule.style.getPropertyValue('background'))
        .filter(Boolean);
      expect(backgrounds.at(-1)).toBe('var(--wallpaper-surface)');
    }
  });

  it.each(surfaces)('preserves static theme surfaces for the %s', (_, markup, selector) => {
    for (const mode of ['light', 'dark']) {
      for (const dynamic of [undefined, false]) {
        const { matchingRules } = mount(markup, selector, mode, dynamic);
        expect(matchingRules.some((rule) => rule.style.getPropertyValue('background'))).toBe(false);
      }
    }
  });

  it('keeps the reader stage and ordinary page panels outside the surface override', () => {
    for (const selector of ['#reader', '.panel']) {
      const { matchingRules } = mount(
        '<dialog id="reader" open><div class="panel"></div></dialog>',
        selector,
        'dark',
        true,
      );
      expect(matchingRules.some((rule) => rule.style.getPropertyValue('background'))).toBe(false);
    }
  });

  it.each(surfaces)('keeps the %s free of wallpaper blur', (_, markup, selector) => {
    for (const dynamic of [true, false]) {
      const { matchingRules } = mount(markup, selector, 'dark', dynamic, true);
      for (const rule of matchingRules) {
        for (const property of ['backdrop-filter', '-webkit-backdrop-filter']) {
          expect(['', 'none']).toContain(rule.style.getPropertyValue(property));
        }
      }
    }
  });
});
