import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { browserStorage } from './browserStorage';
import { migrateChoice, SYSTEM, type ThemeChoice, type ThemeMode } from './theme';
import type { NativeLayout } from '../pages/works/readingStage';

export const LETTERING_OPTS = ['editorial', 'calligraphy', 'classic'] as const;
export type LetteringStyle = (typeof LETTERING_OPTS)[number];

interface UIState {
  /** 'system' or a theme id (see app/theme.ts). */
  theme: ThemeChoice;
  themeOpacity: Record<string, number>;
  themeBackgroundPaused: boolean;
  pauseWallpaperWhenUnfocused: boolean;
  wallpaperIdleTimeout: WallpaperIdleTimeout;
  allowThemeVideoWithReducedMotion: boolean;
  enabledThemeScripts: string[];
  /** Last explicit theme id per mode, for the quick toggle (see theme.toggled). */
  recentThemes: Partial<Record<'dark' | 'light', string>>;
  /** Selected palette per theme id; media preferences remain keyed by the theme id. */
  themeVariants: Partial<Record<string, ThemeMode>>;
  setTheme: (theme: ThemeChoice, mode?: 'dark' | 'light') => void;
  setThemeOpacity: (id: string, opacity: number) => void;
  setThemeBackgroundPaused: (paused: boolean) => void;
  setPauseWallpaperWhenUnfocused: (pause: boolean) => void;
  setWallpaperIdleTimeout: (seconds: WallpaperIdleTimeout) => void;
  setAllowThemeVideoWithReducedMotion: (allow: boolean) => void;
  setThemeScriptEnabled: (key: string, enabled: boolean) => void;
  showRejected: boolean;
  setShowRejected: (v: boolean) => void;
  candidates: number;
  setCandidates: (n: number) => void;
  /** Rail collapsed to icons (legacy 折叠侧栏). */
  navCollapsed: boolean;
  setNavCollapsed: (on: boolean) => void;
  /** Script tab: the panel inspector drawer is open. */
  inspectorOpen: boolean;
  setInspectorOpen: (on: boolean) => void;
  /** Works page layout: one featured book at a time (legacy 精选展示) or the compact grid. */
  worksView: WorksView;
  setWorksView: (view: WorksView) => void;
  /** Starred series ids (legacy 星标收藏; kept on this device). */
  starred: string[];
  toggleStar: (id: string) => void;
  /** 画册排序 (legacy collectionSort), remembered on this device. */
  shelfSort: ShelfSort;
  setShelfSort: (sort: ShelfSort) => void;
  /** 手动排序: album ids in the order dragged on the shelf (legacy bookOrder). */
  shelfOrder: string[];
  setShelfOrder: (ids: string[]) => void;
  /** Home: the GET STARTED guide is folded away (legacy 收起指引). */
  homeGuideHidden: boolean;
  setHomeGuideHidden: (on: boolean) => void;
  /** 界面密度 (legacy appearance.density). */
  density: DisplayDensity;
  setDensity: (v: DisplayDensity) => void;
  /** 界面字号 (legacy appearance.fontScale). */
  fontScale: DisplayFontScale;
  setFontScale: (v: DisplayFontScale) => void;
  /** 减少动态效果 (legacy appearance.reduceMotion). */
  reduceMotion: boolean;
  setReduceMotion: (on: boolean) => void;
  /** 艺术字体风格 (legacy presentation.lettering). */
  lettering: LetteringStyle;
  setLettering: (v: LetteringStyle) => void;
  /** 阅读与翻页: the default reader layout (legacy presentation.defaultReaderMode). */
  defaultReaderMode: NativeLayout;
  setDefaultReaderMode: (v: NativeLayout) => void;
}

export type WorksView = 'showcase' | 'grid';

/** Legacy 界面密度. */
export const DENSITY_OPTS = ['comfortable', 'compact'] as const;
export type DisplayDensity = (typeof DENSITY_OPTS)[number];
/** Legacy 界面字号. */
export const FONT_SCALE_OPTS = ['standard', 'large', 'xlarge'] as const;
export type DisplayFontScale = (typeof FONT_SCALE_OPTS)[number];

/** Legacy 画册排序 options; 手动排序 is the order dragged on the shelf. */
export const SHELF_SORTS = ['manual', 'createdAt', 'updatedAt', 'totalSteps'] as const;
export type ShelfSort = (typeof SHELF_SORTS)[number];

/** Seconds of inactivity before the animated wallpaper is paused; zero disables the timer. */
export const WALLPAPER_IDLE_TIMEOUTS = [0, 30, 60, 180] as const;
export type WallpaperIdleTimeout = (typeof WALLPAPER_IDLE_TIMEOUTS)[number];

export const useUI = create<UIState>()(
  persist(
    (set) => ({
      theme: SYSTEM,
      themeOpacity: {},
      themeBackgroundPaused: false,
      pauseWallpaperWhenUnfocused: true,
      wallpaperIdleTimeout: 30,
      allowThemeVideoWithReducedMotion: false,
      enabledThemeScripts: [],
      recentThemes: {},
      themeVariants: {},
      setTheme: (theme, mode) =>
        set((s) => ({
          theme,
          recentThemes:
            mode && theme !== SYSTEM ? { ...s.recentThemes, [mode]: theme } : s.recentThemes,
          themeVariants:
            mode && theme !== SYSTEM ? { ...s.themeVariants, [theme]: mode } : s.themeVariants,
        })),
      setThemeOpacity: (id, opacity) =>
        set((state) => ({
          themeOpacity: {
            ...state.themeOpacity,
            [id]: Math.max(0, Math.min(1, opacity)),
          },
        })),
      setThemeBackgroundPaused: (themeBackgroundPaused) => set({ themeBackgroundPaused }),
      setPauseWallpaperWhenUnfocused: (pauseWallpaperWhenUnfocused) =>
        set({ pauseWallpaperWhenUnfocused }),
      setWallpaperIdleTimeout: (wallpaperIdleTimeout) => set({ wallpaperIdleTimeout }),
      setAllowThemeVideoWithReducedMotion: (allowThemeVideoWithReducedMotion) =>
        set({ allowThemeVideoWithReducedMotion }),
      setThemeScriptEnabled: (key, enabled) =>
        set((state) => ({
          enabledThemeScripts: enabled
            ? [...new Set([...state.enabledThemeScripts, key])]
            : state.enabledThemeScripts.filter((item) => item !== key),
        })),
      showRejected: false,
      setShowRejected: (showRejected) => set({ showRejected }),
      candidates: 2,
      setCandidates: (candidates) => set({ candidates }),
      navCollapsed: false,
      setNavCollapsed: (navCollapsed) => set({ navCollapsed }),
      inspectorOpen: true,
      setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
      worksView: 'showcase',
      setWorksView: (worksView) => set({ worksView }),
      homeGuideHidden: false,
      setHomeGuideHidden: (homeGuideHidden) => set({ homeGuideHidden }),
      shelfSort: 'createdAt',
      setShelfSort: (shelfSort) => set({ shelfSort }),
      shelfOrder: [],
      setShelfOrder: (shelfOrder) => set({ shelfOrder }),
      density: 'comfortable',
      setDensity: (density) => set({ density }),
      fontScale: 'standard',
      setFontScale: (fontScale) => set({ fontScale }),
      reduceMotion: false,
      setReduceMotion: (reduceMotion) => set({ reduceMotion }),
      lettering: 'editorial',
      setLettering: (lettering) => set({ lettering }),
      defaultReaderMode: 'webtoon',
      setDefaultReaderMode: (defaultReaderMode) => set({ defaultReaderMode }),
      starred: [],
      toggleStar: (id) =>
        set((s) => ({
          starred: s.starred.includes(id) ? s.starred.filter((x) => x !== id) : [...s.starred, id],
        })),
    }),
    {
      name: 'mio.ui',
      storage: createJSONStorage(() => browserStorage),
      version: 3,
      partialize: (s) => ({
        theme: s.theme,
        themeOpacity: s.themeOpacity,
        themeBackgroundPaused: s.themeBackgroundPaused,
        pauseWallpaperWhenUnfocused: s.pauseWallpaperWhenUnfocused,
        wallpaperIdleTimeout: s.wallpaperIdleTimeout,
        allowThemeVideoWithReducedMotion: s.allowThemeVideoWithReducedMotion,
        enabledThemeScripts: s.enabledThemeScripts,
        recentThemes: s.recentThemes,
        themeVariants: s.themeVariants,
        candidates: s.candidates,
        navCollapsed: s.navCollapsed,
        inspectorOpen: s.inspectorOpen,
        worksView: s.worksView,
        starred: s.starred,
        shelfSort: s.shelfSort,
        shelfOrder: s.shelfOrder,
        homeGuideHidden: s.homeGuideHidden,
        density: s.density,
        fontScale: s.fontScale,
        reduceMotion: s.reduceMotion,
        lettering: s.lettering,
        defaultReaderMode: s.defaultReaderMode,
      }),
      migrate: (persisted) => {
        const state = (persisted ?? {}) as Partial<UIState>;
        return {
          ...state,
          theme: migrateChoice(state.theme),
          themeOpacity: Object.fromEntries(
            Object.entries(state.themeOpacity ?? {}).filter(
              ([id, value]) =>
                /^[a-z0-9][a-z0-9_-]{1,47}$/.test(id) &&
                typeof value === 'number' &&
                Number.isFinite(value) &&
                value >= 0 &&
                value <= 1,
            ),
          ),
          themeBackgroundPaused: !!state.themeBackgroundPaused,
          pauseWallpaperWhenUnfocused: state.pauseWallpaperWhenUnfocused !== false,
          wallpaperIdleTimeout: WALLPAPER_IDLE_TIMEOUTS.includes(
            state.wallpaperIdleTimeout as WallpaperIdleTimeout,
          )
            ? (state.wallpaperIdleTimeout as WallpaperIdleTimeout)
            : 30,
          allowThemeVideoWithReducedMotion: !!state.allowThemeVideoWithReducedMotion,
          enabledThemeScripts: Array.isArray(state.enabledThemeScripts)
            ? state.enabledThemeScripts.filter(
                (key): key is string =>
                  typeof key === 'string' && /^[a-z0-9][a-z0-9_-]{1,47}:[a-f0-9]{64}$/.test(key),
              )
            : [],
          recentThemes: state.recentThemes ?? {},
          themeVariants: Object.fromEntries(
            Object.entries(state.themeVariants ?? {}).filter(
              ([id, mode]) =>
                /^[a-z0-9][a-z0-9_-]{1,47}$/.test(id) && (mode === 'dark' || mode === 'light'),
            ),
          ) as Partial<Record<string, ThemeMode>>,
          worksView: state.worksView === 'grid' ? 'grid' : 'showcase',
          starred: Array.isArray(state.starred) ? state.starred : [],
          shelfSort: (SHELF_SORTS as readonly string[]).includes(state.shelfSort ?? '')
            ? state.shelfSort
            : 'createdAt',
          shelfOrder: Array.isArray(state.shelfOrder) ? state.shelfOrder : [],
          density: DENSITY_OPTS.includes(state.density as DisplayDensity)
            ? (state.density as DisplayDensity)
            : 'comfortable',
          fontScale: FONT_SCALE_OPTS.includes(state.fontScale as DisplayFontScale)
            ? (state.fontScale as DisplayFontScale)
            : 'standard',
          reduceMotion: !!state.reduceMotion,
          lettering: LETTERING_OPTS.includes(state.lettering as LetteringStyle)
            ? (state.lettering as LetteringStyle)
            : 'editorial',
          defaultReaderMode: (['webtoon', 'gallery', 'spread'] as const).includes(
            state.defaultReaderMode as NativeLayout,
          )
            ? (state.defaultReaderMode as NativeLayout)
            : 'webtoon',
        } as UIState;
      },
    },
  ),
);
