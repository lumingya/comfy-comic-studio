import { Fragment, useEffect, useLayoutEffect, useRef } from 'react';
import { Puzzle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  Link,
  NavLink,
  Outlet,
  useLocation,
  useMatch,
  useNavigate,
  useNavigationType,
} from 'react-router-dom';
import { useJobEvents, useJobs, useLive } from '../api/jobs';
import { useUpdateStatus } from '../api/open';
import { useSettings } from '../api/system';
import { ConfirmHost } from '../components/confirm';
import { HelpDrawer, QuickStart, useHelp, useHelpShortcut } from '../components/HelpDrawer';
import { Toaster } from '../components/toast';
import { CommandPalette, useCommand } from './CommandPalette';
import { CollectionSwitch } from './CollectionSwitch';
import { Icon } from './icons';
import { NAV } from './nav';
import { isMac, shortcutBlocked } from './shortcuts';
import { ThemeProvider, useThemeToggle } from './useTheme';
import { useUI } from './ui-store';
import { useWorkspaceSurfaces, WorkspaceExtensionOverlays } from '../extensions/host';
import { compareSurfaces, type WorkspaceSurface } from '../extensions/hostSurfaces';
import './shell.css';

function selectedSurface(items: WorkspaceSurface[], path: string) {
  return items
    .filter(
      (item) =>
        path === `/extensions/${item.extension_id}` ||
        path === `/extensions/${item.extension_id}/${item.id}`,
    )
    .sort(compareSurfaces)[0];
}

function scrollPage(path: string) {
  // The reader overlays the shelf. The workshop index redirects to the current storyboard.
  if (path.startsWith('/gallery/')) return '/gallery';
  if (path === '/workshop' || path.startsWith('/workshop/story/')) return '/workshop/story';
  return path;
}

function usePageScroll() {
  const { pathname, search, hash } = useLocation();
  const action = useNavigationType();
  const page = scrollPage(pathname);
  const previous = useRef(page);
  useLayoutEffect(() => {
    const changed = previous.current !== page;
    previous.current = page;
    if (!changed || action === 'POP' || hash) return;
    // Leave explicit targets to the destination, including its own layout effects.
    const params = new URLSearchParams(search);
    // In the script editor a panel selects content, not a scroll destination.
    if (params.has('panel') && !page.endsWith('/script')) return;
    if (['frame', 'task', 'job', 'item'].some((key) => params.has(key))) return;
    if (window.scrollX === 0 && window.scrollY === 0) return;
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [page, action, search, hash]);
}

function useNumberFieldScroll() {
  useEffect(() => {
    function scroll(event: WheelEvent) {
      const field = event.target;
      if (
        !(field instanceof HTMLInputElement) ||
        field.type !== 'number' ||
        field !== document.activeElement ||
        field.readOnly ||
        field.disabled ||
        !event.deltaY ||
        event.ctrlKey
      )
        return;

      // Let the browser scroll the page or the containing dialog. Blurring would
      // commit drafts, and a microtask runs before the native numeric step.
      field.readOnly = true;
      window.setTimeout(() => {
        field.readOnly = false;
      }, 0);
    }
    document.addEventListener('wheel', scroll, { capture: true, passive: true });
    return () => document.removeEventListener('wheel', scroll, true);
  }, []);
}

/** The legacy Mio mark: four tilted comic panels. */
export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden>
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

export function useVersion() {
  const { data } = useUpdateStatus();
  return (data?.current ?? '').replace(/^v/, '');
}

/** Page name for the top bar breadcrumb (legacy shows just the current page). */
function useSection(): string {
  const { t } = useTranslation();
  const path = useLocation().pathname;
  const surfaces = useWorkspaceSurfaces();
  const surface = selectedSurface(surfaces.data?.items ?? [], path);
  if (surface) return surface.title;
  if (path.startsWith('/workshop')) {
    const tab = path.split('/')[2] || 'story';
    return ['story', 'presets', 'assembly'].includes(tab)
      ? t(`ws.head.${tab}`)
      : t('legacy.nav.workshop');
  }
  if (path.startsWith('/gallery/')) return t('legacy.nav.gallery');
  if (path.startsWith('/jobs')) return t('guide.pages.jobs.title');
  if (path.startsWith('/series/')) return t('legacy.nav.gallery');
  if (path.startsWith('/trash')) return t('legacy.settings.trashTitle');
  const item = NAV.find((n) => n.match(path));
  if (path.startsWith('/extensions/')) return t('settings.tabs.extensions');
  return item ? t(item.label) : '';
}

function Sidebar() {
  const { t } = useTranslation();
  const path = useLocation().pathname;
  const collapsed = useUI((s) => s.navCollapsed);
  const setCollapsed = useUI((s) => s.setNavCollapsed);
  const openCommand = useCommand((s) => s.set);
  const version = useVersion();
  const studio = useSettings().data?.studio_name?.trim() || t('legacy.studio');
  const surfaces = useWorkspaceSurfaces();
  const currentSurface = selectedSurface(surfaces.data?.items ?? [], path);
  return (
    <aside className="sidebar" id="sidebar" aria-label={t('nav.main')}>
      <Link className="brand" to="/" aria-label={t('app.name')}>
        <BrandMark />
        <div className="brand-text">
          <div className="brand-name">Mio</div>
          <div className="brand-sub">
            {t('legacy.brandSub')} {version ? <span>v{version.split('-')[0]}</span> : null}
          </div>
        </div>
      </Link>
      <button
        className="side-search"
        aria-label={t('legacy.searchLabel')}
        aria-haspopup="dialog"
        aria-controls="command-dialog"
        title={t('legacy.searchLabel')}
        onClick={() => openCommand(true)}
      >
        <Icon name="search" />
        <span className="grow">{t('legacy.search')}</span>
        <kbd className="kbd">{isMac() ? '⌘ K' : 'Ctrl K'}</kbd>
      </button>
      <nav className="nav-list" aria-label={t('legacy.navLabel')}>
        {NAV.map((n) => {
          const active = n.match(path);
          const item = (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/' || n.to === '/extensions'}
              className={() =>
                `nav-item ${active ? 'active' : ''} ${n.key === ',' ? 'nav-settings' : ''}`
              }
              aria-current={active ? 'page' : undefined}
              aria-label={t(n.label)}
              aria-keyshortcuts={`Alt+${n.key}`}
              title={`${t(n.label)} (Alt + ${n.key})`}
            >
              <Icon name={n.icon} />
              <span>{t(n.label)}</span>
              {n.short ? (
                <span className="nav-short" aria-hidden>
                  {t(n.short)}
                </span>
              ) : null}
              <b className="nav-key" aria-hidden>
                {n.key}
              </b>
            </NavLink>
          );
          return n.key === ',' ? (
            <Fragment key={n.to}>
              {surfaces.data?.items
                .filter((surface) => surface.mode === 'page' || surface.global === false)
                .map((surface) => {
                  const active = currentSurface === surface;
                  return (
                    <Link
                      key={`${surface.extension_id}:${surface.id}`}
                      to={`/extensions/${surface.extension_id}/${surface.id}`}
                      className={`nav-item ${active ? 'active' : ''}`}
                      aria-current={active ? 'page' : undefined}
                      title={surface.title}
                    >
                      <Puzzle size={17} aria-hidden />
                      <span>{surface.title}</span>
                    </Link>
                  );
                })}
              {item}
            </Fragment>
          ) : (
            item
          );
        })}
      </nav>
      <div className="spacer" />
      <button
        className="nav-collapse"
        aria-label={collapsed ? t('legacy.expand') : t('legacy.collapse')}
        title={collapsed ? t('legacy.expand') : t('legacy.collapse')}
        onClick={() => setCollapsed(!collapsed)}
      >
        <Icon name="list" />
        <span>{collapsed ? t('legacy.expand') : t('legacy.collapse')}</span>
      </button>
      <div className="profile">
        <Link
          className="workspace-profile-button"
          to="/settings?tab=workspace"
          aria-label={t('legacy.profileLabel')}
          title={t('legacy.profileTip')}
        >
          <span className="avatar">{[...studio][0]}</span>
          <span className="grow">
            <strong>{studio}</strong>
          </span>
        </Link>
      </div>
    </aside>
  );
}

function Topbar() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const theme = useThemeToggle();
  const openHelp = useHelp((s) => s.set);
  const openCommand = useCommand((s) => s.set);
  const section = useSection();
  const onTaskList = useMatch('/workshop/assembly');
  return (
    <header aria-label={t('legacy.toolbar')} className="topbar" id="topbar">
      <CollectionSwitch />
      {section && (
        <>
          <div className="top-separator" />
          <div className="breadcrumb">
            <strong title={section}>{section}</strong>
          </div>
        </>
      )}
      <span className="spacer" />
      {!onTaskList && (
        <button
          className="top-queue"
          onClick={() => navigate('/workshop/assembly')}
          title={t('ws.head.assembly')}
        >
          <Icon name="nodes" sm />
          {t('ws.head.assembly')}
        </button>
      )}
      <button
        type="button"
        className="ibtn mobile-command"
        aria-label={t('legacy.searchLabel')}
        aria-haspopup="dialog"
        aria-controls="command-dialog"
        onClick={() => openCommand(true)}
      >
        <Icon name="search" />
      </button>
      <button
        type="button"
        className="ibtn"
        title={
          theme.hasAlternatePalette
            ? t('legacy.theme')
            : t('settings.themes.mode.single', { mode: t(`settings.themes.mode.${theme.mode}`) })
        }
        aria-label={t('legacy.theme')}
        aria-disabled={!theme.canToggle}
        onClick={theme.canToggle ? theme.toggle : undefined}
      >
        <Icon name={theme.mode === 'dark' ? 'sun' : 'moon'} />
      </button>
      <button
        type="button"
        className="ibtn"
        title={`${t('legacy.help')} (?)`}
        aria-label={t('legacy.help')}
        aria-haspopup="dialog"
        onClick={() => openHelp(true)}
      >
        <Icon name="help" />
      </button>
    </header>
  );
}

function StatusBar() {
  const { t } = useTranslation();
  const connected = useLive((s) => s.connected);
  const { data } = useJobs(undefined, true);
  const jobs = data ?? [];
  const review = jobs.filter((job) => job.uncertain || job.state === 'blocked');
  const running = jobs.filter((job) => job.state === 'running' && !job.paused);
  const waiting = jobs.filter((job) => job.state === 'queued' && !job.paused);
  const paused = jobs.filter((job) => job.paused || job.state === 'paused');
  // Prefer the first job that needs a decision, even if another is still working.
  const [key, group] = review.length
    ? (['reviewJobs', review] as const)
    : running.length
      ? (['running', running] as const)
      : waiting.length
        ? (['waitingJobs', waiting] as const)
        : (['pausedJobs', paused] as const);
  const version = useVersion();
  return (
    <footer className="statusbar" id="statusbar" aria-label={t('classic.statusbar')}>
      <i className={`dot ${connected === false ? 'amber' : ''}`} />
      <Link className="disk-status-action" to="/settings?tab=data">
        {connected === false ? t('classic.reconnecting') : t('legacy.settings.tabs.data')}
      </Link>
      {group.length ? (
        <Link
          className="status-running"
          data-state={key}
          to={'/jobs?' + new URLSearchParams({ job: group[0].id, active: '1' })}
        >
          <span className="beacon" aria-hidden />
          {t(`classic.${key}`, { count: group.length })}
        </Link>
      ) : null}
      <span className="spacer" />
      <span>{t('legacy.storage')}</span>
      {version ? <span className="status-version">Mio v{version}</span> : null}
    </footer>
  );
}

export function Shell() {
  const collapsed = useUI((s) => s.navCollapsed);
  const connected = useLive((s) => s.connected);
  const navigate = useNavigate();
  const { t } = useTranslation();
  const path = useLocation().pathname;
  useJobEvents();
  useHelpShortcut();
  usePageScroll();
  useNumberFieldScroll();

  const density = useUI((s) => s.density);
  const fontScale = useUI((s) => s.fontScale);
  const reduceMotion = useUI((s) => s.reduceMotion);
  const lettering = useUI((s) => s.lettering);
  // Legacy nav state lives on <html> (the legacy stylesheet keys off it).
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.navCollapsed = String(collapsed);
    root.dataset.density = density;
    root.dataset.fontScale = fontScale;
    root.dataset.reduceMotion = String(reduceMotion);
    root.dataset.lettering = lettering;
  }, [collapsed, density, fontScale, reduceMotion, lettering]);

  // Alt+0 / 1 / 2 / 3 / , jump between sections (legacy nav keys; e.code survives macOS Alt).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || shortcutBlocked(e)) return;
      const key = /^Digit(\d)$/.exec(e.code)?.[1] ?? (e.code === 'Comma' ? ',' : e.key);
      const item = NAV.find((n) => n.key === key);
      if (!item) return;
      e.preventDefault();
      navigate(item.to);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  return (
    <ThemeProvider>
      <Sidebar />
      <div className="app">
        <Topbar />
        <main className="main" id="main">
          {connected === false ? <div className="offline-banner">{t('app.offline')}</div> : null}
          <Outlet />
        </main>
      </div>
      <StatusBar />
      <CommandPalette />
      <Toaster />
      <ConfirmHost />
      <HelpDrawer />
      <QuickStart />
      <WorkspaceExtensionOverlays path={path} />
    </ThemeProvider>
  );
}
