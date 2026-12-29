import type { ThemeInfo, ThemeWallpaper } from '../api/open';

/** 'system' follows the OS; anything else is a theme id from /api/themes. */
export type ThemeChoice = string;

export const SYSTEM = 'system';
const FALLBACK = { dark: 'ink', light: 'paper' } as const;
export type ThemeMode = 'dark' | 'light';

/** Old builds stored 'dark' / 'light'; map them onto the built-in ink / paper themes. */
export function migrateChoice(value: unknown): ThemeChoice {
  if (value === 'dark') return 'ink';
  if (value === 'light') return 'paper';
  return typeof value === 'string' && value ? value : SYSTEM;
}

export function systemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Pick the theme to show; unknown ids (a removed extension) fall back like 'system'. */
export function resolveTheme(
  choice: ThemeChoice,
  themes: ThemeInfo[],
  prefersDark: boolean,
  preferredModes: Partial<Record<string, ThemeMode>> = {},
): { id: string; mode: ThemeMode; theme?: ThemeInfo } {
  const direct = choice !== SYSTEM ? themes.find((t) => t.id === choice) : undefined;
  if (direct) {
    const mode =
      preferredModes[direct.id] && hasThemeMode(direct, preferredModes[direct.id]!)
        ? preferredModes[direct.id]!
        : direct.mode;
    return { id: direct.id, mode, theme: direct };
  }
  const mode: ThemeMode = prefersDark ? 'dark' : 'light';
  const id = FALLBACK[mode];
  const theme = themes.find((t) => t.id === id);
  return { id, mode, theme };
}

export function hasThemeMode(theme: ThemeInfo | undefined, mode: ThemeMode): boolean {
  return (
    !!theme &&
    (Object.prototype.hasOwnProperty.call(theme.variants ?? {}, mode) || theme.mode === mode)
  );
}

/** Resolve a palette without changing the identity or private media preferences of a theme. */
export function resolveThemePalette(
  theme: ThemeInfo | undefined,
  mode: ThemeMode,
): Record<string, string> {
  if (!theme) return {};
  const variant = theme.variants?.[mode];
  return variant ? { ...theme.tokens, ...variant.tokens } : theme.tokens;
}

export function shouldPauseThemeVideo(
  manuallyPaused: boolean,
  reduceMotion: boolean,
  systemPrefersReducedMotion: boolean,
  allowSystemOverride: boolean,
): boolean {
  return manuallyPaused || reduceMotion || (systemPrefersReducedMotion && !allowSystemOverride);
}

/** Resolve ownership once so the player and theme cards make the same media decisions. */
export function effectiveThemeBackground(
  theme: ThemeInfo | undefined,
  preferences?: Record<string, unknown>,
  wallpapers: readonly ThemeWallpaper[] = [],
): ThemeInfo['background'] {
  const selected = wallpapers.find((wallpaper) => wallpaper.id === preferences?.wallpaper_id);
  return selected
    ? { ...selected, opacity: theme?.background?.opacity ?? 0.35 }
    : theme?.background;
}

const applied = new Set<string>();
const SURFACE_OPACITY: Record<string, number> = {
  bg: 0.56,
  'bg-deep': 0.62,
  panel: 0.68,
  'panel-2': 0.72,
  hover: 0.78,
};

/** Palette loads and later theme script changes must composite against the same background. */
export const WALLPAPER_SURFACE_OPACITY: Readonly<Record<string, number>> = {
  'wallpaper-navigation': 84,
  'wallpaper-toolbar': 76,
  'wallpaper-editor': 88,
  'wallpaper-overlay': 96,
};

/** Write the resolved theme onto <html>: data-theme for the CSS fallbacks + token variables. */
export function applyTheme(
  root: HTMLElement,
  mode: ThemeMode,
  theme?: ThemeInfo,
  backgroundEnabled = Boolean(theme?.background?.url),
  dynamicBackground = backgroundEnabled &&
    (theme?.background?.kind === 'video' || !!theme?.background?.animated),
  paletteTokens: Record<string, string> = resolveThemePalette(theme, mode),
): void {
  root.dataset.theme = mode;
  root.dataset.themeBackground = backgroundEnabled ? 'true' : 'false';
  root.dataset.themeDynamicBackground = dynamicBackground ? 'true' : 'false';
  root.style.colorScheme = mode;
  for (const name of applied) root.style.removeProperty(`--${name}`);
  applied.clear();
  for (const [name, value] of Object.entries(paletteTokens)) {
    const opacity = backgroundEnabled ? SURFACE_OPACITY[name] : undefined;
    root.style.setProperty(
      `--${name}`,
      opacity === undefined ? value : `color-mix(in srgb, ${value} ${opacity * 100}%, transparent)`,
    );
    applied.add(name);
  }
  const solidPanel = paletteTokens.panel ?? (mode === 'dark' ? '#1c1f21' : '#ffffff');
  root.style.setProperty('--panel-solid', solidPanel);
  applied.add('panel-solid');
  if (backgroundEnabled) {
    const side = mode === 'dark' ? '#17191b' : '#ecefe7';
    root.style.setProperty('--side', `color-mix(in srgb, ${side} 68%, transparent)`);
    applied.add('side');
    const modalBase = paletteTokens['wallpaper-overlay'] ?? paletteTokens['bg-deep'] ?? solidPanel;
    root.style.setProperty('--modal-surface', `color-mix(in srgb, ${modalBase} 96%, transparent)`);
    applied.add('modal-surface');
  } else {
    root.style.setProperty('--modal-surface', solidPanel);
    applied.add('modal-surface');
  }
  if (dynamicBackground) {
    const neutral = mode === 'dark' ? '#17191b' : '#ecefe7';
    const overlay = paletteTokens['wallpaper-overlay'] ?? paletteTokens['bg-deep'] ?? neutral;
    root.style.setProperty(
      '--wallpaper-surface',
      `color-mix(in srgb, ${overlay} 96%, transparent)`,
    );
    applied.add('wallpaper-surface');
  }
  if (backgroundEnabled) {
    const fallbackSurface: Record<string, string | undefined> = {
      'wallpaper-navigation': paletteTokens['bg-deep'],
      'wallpaper-toolbar': paletteTokens.panel,
      'wallpaper-editor': paletteTokens.bg,
      'wallpaper-overlay': paletteTokens['bg-deep'],
    };
    for (const [token, opacity] of Object.entries(WALLPAPER_SURFACE_OPACITY)) {
      const value = paletteTokens[token] ?? fallbackSurface[token];
      if (value) {
        root.style.setProperty(
          `--${token}`,
          `color-mix(in srgb, ${value} ${opacity}%, transparent)`,
        );
        applied.add(token);
      }
    }
  }
}

/**
 * Next theme for the quick toggle in the rail: the other mode's last-used theme, so someone on
 * an extension's dark theme comes back to it after a trip through light (ink / paper otherwise).
 */
export function toggled(
  currentMode: 'dark' | 'light',
  recent: Partial<Record<'dark' | 'light', string>> = {},
): ThemeChoice {
  const target = currentMode === 'dark' ? 'light' : 'dark';
  return recent[target] || FALLBACK[target];
}
