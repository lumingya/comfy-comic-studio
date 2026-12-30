import { expect, it, vi } from 'vitest';
import { resolveThemePalette, WALLPAPER_SURFACE_OPACITY } from './theme';

const { readFileSync } = await vi.importActual<{
  readFileSync: (path: URL, encoding: 'utf8') => string;
}>('node:fs');
const moduleUrl = import.meta.url;
const css = readFileSync(new URL('../../../themes/theme-wallpaper/theme.css', moduleUrl), 'utf8');
const scope = '.theme-card[data-theme-id="theme-wallpaper"]';

function themeRules() {
  const style = document.createElement('style');
  style.textContent = css;
  document.head.append(style);
  const rules = Array.from(style.sheet!.cssRules).filter(
    (rule): rule is CSSStyleRule => rule instanceof CSSStyleRule,
  );
  style.remove();
  return rules;
}

function luminance(hex: string) {
  expect(hex).toMatch(/^#[0-9a-f]{6}$/i);
  const [r, g, b] = hex.match(/\w\w/g)!.map((channel) => {
    const value = parseInt(channel, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string) {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

// Inactive cards receive only rules starting with the exact theme scope.
it.each([
  ['gallery', scope],
  ['active light', `:root[data-theme='light'] ${scope}`],
])('keeps the %s wallpaper card readable in every action state', (_, selector) => {
  const rules = themeRules();
  const rule = (selector: string) => rules.find((rule) => rule.selectorText === selector)!.style;
  const palette = rule(selector);
  const token = (name: string) => palette.getPropertyValue(name);
  const stops = token('background').match(/#[0-9a-f]{6}/gi) ?? [];
  expect(stops.length).toBeGreaterThan(0);
  for (const background of stops) {
    expect(contrast(token('--text'), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('--muted'), background)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(token('--button-border'), background)).toBeGreaterThanOrEqual(3);
    expect(contrast(token('--accent'), background)).toBeGreaterThanOrEqual(3);
  }
  expect(contrast(token('--text'), token('--button-hover'))).toBeGreaterThanOrEqual(4.5);
  expect(rule(scope).getPropertyValue('--control-focus')).toBe('var(--accent)');
  expect(rule(`${scope} button:focus-visible`).getPropertyValue('outline')).toBe(
    '2px solid var(--control-focus)',
  );
});

it.each(['light', 'dark'] as const)('keeps %s settings hints and readings legible', (mode) => {
  const doc = document.implementation.createHTMLDocument();
  doc.documentElement.dataset.theme = mode;
  doc.body.innerHTML = `
    <div class="dialog-body">
      <p class="dialog-desc" id="intro"></p>
      <div class="theme-settings-body">
        <label class="theme-setting-field">
          <span class="theme-setting-label"></span>
          <small id="hint"></small>
          <span class="theme-setting-slider"><input type="range"><output id="value">35%</output></span>
        </label>
      </div>
    </div>
    <div class="dialog-body"><p class="dialog-desc" id="other"></p></div>`;
  const overrides = themeRules().flatMap((rule) =>
    Array.from(doc.querySelectorAll(rule.selectorText), (node) => [node.id, rule.style.color]),
  );
  expect(overrides).toEqual(
    mode === 'light' ? ['intro', 'hint', 'value'].map((id) => [id, 'var(--soft)']) : [],
  );

  const themeUrl = new URL('../../../themes/theme-wallpaper/theme.json', moduleUrl);
  const tokens = resolveThemePalette(JSON.parse(readFileSync(themeUrl, 'utf8')), mode);
  // The darkest possible backing is worst for light mode, the brightest for dark mode.
  const alpha = WALLPAPER_SURFACE_OPACITY['wallpaper-overlay'] / 100;
  const backing = mode === 'light' ? 0 : 255;
  const surface = tokens['wallpaper-overlay'].replace(/[\da-f]{2}/gi, (hex) =>
    Math.round(parseInt(hex, 16) * alpha + backing * (1 - alpha))
      .toString(16)
      .padStart(2, '0'),
  );
  const text = mode === 'light' ? tokens.soft : tokens.muted;
  expect(contrast(text, surface)).toBeGreaterThanOrEqual(4.5);
});
