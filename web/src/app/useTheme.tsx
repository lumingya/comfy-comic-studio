import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useThemePreferences, useThemeWallpapers, useThemes } from '../api/open';
import {
  applyTheme,
  effectiveThemeBackground,
  resolveTheme,
  resolveThemePalette,
  shouldPauseThemeVideo,
  systemPrefersDark,
  toggled,
  hasThemeMode,
  SYSTEM,
  type ThemeMode,
} from './theme';
import { useUI } from './ui-store';
import { ThemeBackdrop } from './themeBackdrop';
import { themeScriptKey, useThemeScript } from './themeScript';
import { ThemeStylesheet } from './themeStylesheet';

type ThemeContextValue = {
  id: string;
  mode: ThemeMode;
  theme?: import('../api/open').ThemeInfo;
};
const ThemeMode = createContext<ThemeContextValue | null>(null);

/** The shell owns theme resolution, the system subscription and writes to <html>. */
export function ThemeProvider({ children }: { children: ReactNode }) {
  const choice = useUI((s) => s.theme);
  const setTheme = useUI((s) => s.setTheme);
  const themeVariants = useUI((s) => s.themeVariants);
  const themeOpacity = useUI((s) => s.themeOpacity);
  const paused = useUI((s) => s.themeBackgroundPaused);
  const pauseWhenUnfocused = useUI((s) => s.pauseWallpaperWhenUnfocused);
  const wallpaperIdleTimeout = useUI((s) => s.wallpaperIdleTimeout);
  const allowThemeVideoWithReducedMotion = useUI((s) => s.allowThemeVideoWithReducedMotion);
  const enabledThemeScripts = useUI((s) => s.enabledThemeScripts);
  const reduceMotion = useUI((s) => s.reduceMotion);
  const themes = useThemes();
  const [prefersDark, setPrefersDark] = useState(systemPrefersDark);
  const [reducedMotion, setReducedMotion] = useState(
    () =>
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => setPrefersDark(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReducedMotion(query.matches);
    onChange();
    query.addEventListener?.('change', onChange);
    return () => query.removeEventListener?.('change', onChange);
  }, []);

  const resolved = resolveTheme(choice, themes.data ?? [], prefersDark, themeVariants);
  const activeThemeId = resolved.theme?.id ?? null;
  const preferences = useThemePreferences(activeThemeId);
  const wallpapers = useThemeWallpapers(activeThemeId);
  const background = effectiveThemeBackground(
    resolved.theme,
    preferences.data,
    wallpapers.data?.items,
  );
  const playbackRate =
    typeof preferences.data?.playbackRate === 'number'
      ? Math.max(0.25, Math.min(4, preferences.data.playbackRate))
      : 1;
  const loop = preferences.data?.loop !== false;
  const opacity = background ? (themeOpacity[resolved.id] ?? background.opacity) : 0;
  const backgroundEnabled = opacity > 0;
  const dynamicBackground =
    backgroundEnabled && (background?.kind === 'video' || !!background?.animated);
  useEffect(() => {
    applyTheme(
      document.documentElement,
      resolved.mode,
      resolved.theme,
      backgroundEnabled,
      dynamicBackground,
      resolveThemePalette(resolved.theme, resolved.mode),
    );
  }, [resolved.mode, resolved.theme, backgroundEnabled, dynamicBackground, themeVariants]);
  useEffect(() => {
    const resetTheme = (event: KeyboardEvent) => {
      if (
        !(event.ctrlKey || event.metaKey) ||
        !event.shiftKey ||
        !['Digit0', 'Numpad0'].includes(event.code)
      )
        return;
      event.preventDefault();
      setTheme('system');
    };
    window.addEventListener('keydown', resetTheme);
    return () => window.removeEventListener('keydown', resetTheme);
  }, [setTheme]);
  useThemeScript(
    resolved.theme,
    !reduceMotion &&
      !reducedMotion &&
      enabledThemeScripts.includes(themeScriptKey(resolved.theme) ?? ''),
  );
  return (
    <ThemeMode.Provider value={{ id: resolved.id, mode: resolved.mode, theme: resolved.theme }}>
      <ThemeStylesheet theme={resolved.theme} />
      <ThemeBackdrop
        background={background}
        opacity={opacity}
        paused={shouldPauseThemeVideo(
          paused,
          reduceMotion,
          reducedMotion,
          background?.kind === 'video' && allowThemeVideoWithReducedMotion,
        )}
        pauseWhenUnfocused={pauseWhenUnfocused}
        idleTimeoutSeconds={wallpaperIdleTimeout}
        playbackRate={playbackRate}
        loop={loop}
      />
      {children}
    </ThemeMode.Provider>
  );
}

/** Flip between the last dark and light themes (top bar button, command palette). */
export function useThemeToggle() {
  const current = useContext(ThemeMode);
  const setTheme = useUI((s) => s.setTheme);
  const choice = useUI((s) => s.theme);
  const recentThemes = useUI((s) => s.recentThemes);
  if (current === null) throw new Error('useThemeToggle requires ThemeProvider');
  const target: ThemeMode = current.mode === 'dark' ? 'light' : 'dark';
  const followsFallback = choice === SYSTEM || choice !== current.id;
  const hasAlternatePalette = followsFallback || hasThemeMode(current.theme, target);
  return {
    mode: current.mode,
    theme: current.theme,
    canToggle: hasAlternatePalette,
    hasAlternatePalette,
    toggle: () => {
      if (followsFallback) {
        setTheme(toggled(current.mode, recentThemes), target);
      } else if (hasAlternatePalette) {
        setTheme(current.id, target);
      }
    },
  };
}
