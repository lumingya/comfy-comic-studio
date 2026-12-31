import { useEffect, useRef, useState, type FocusEventHandler, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Link,
  Navigate,
  Outlet,
  useLocation,
  useNavigate,
  useOutletContext,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { ApiError } from '../../api/client';
import { useEpisodeDirectory } from '../../api/episodeDirectory';
import { useCreateEpisode, useEpisode, usePatchEpisode, useSeries } from '../../api/series';
import { useStoryboardChanges, useWorkshop } from '../../api/workshop';
import type { Series } from '../../api/types';
import { QueryError } from '../../app/errors';
import { Icon } from '../../app/icons';
import { useRecents } from '../../app/recents';
import { shortcutBlocked } from '../../app/shortcuts';
import { usePageTitle } from '../../app/title';
import { flushEditors, useAutoDraft } from '../../app/useAutoDraft';
import { EpisodeDraftBoundary, EpisodeDraftGuard, useEpisodeDrafts } from '../../app/episodeDrafts';
import { browserStorage } from '../../app/browserStorage';
import { SaveState } from '../../components/SaveState';
import { toast, toastError } from '../../components/toast';
import { Loading } from '../../components/ui';
import type { EpisodeContext } from '../episode/EpisodePage';
import { createStoryboard, importStoryboards } from './storyActions';
import { useStoryboardExport } from './ExportPicker';
import { CreationKitImport } from './CreationKitImport';
import { CheckpointDialog } from './CheckpointDialog';
import { chapterReaderPath } from './taskChapter';
import { RenderReceipts } from '../jobs/RenderReceipts';
import { EpisodeOrganizeMenu } from '../longform/EpisodeOrganizeMenu';
import { PromptSurface } from './PromptSurface';
import { WorkshopName } from './WorkshopName';
import { EpisodeExtensionMenu } from '../../extensions/hostSlots';
import StoryboardEditor, { useKnownVariables, usePromptSources } from './StoryboardEditor';
import type { FramePositionRef } from './useStoryboardFrames';
import { useWorkshopSource, WorkshopSourcePicker, workshopHref } from './workshopSource';
import './workshop.css';

/** Where the template lived before it moved onto the storyboard (moved over once on open). */
const basePromptKey = (id: string) => `mio.basePrompt.${id}`;

export type WorkshopTab = 'story' | 'presets' | 'assembly';
const TABS: WorkshopTab[] = ['story', 'presets', 'assembly'];

/** Navigation and actions shared by the workshop tabs. */
export function WorkshopFrame({
  tab,
  actions,
  children,
  onFocusCapture,
}: {
  tab: WorkshopTab;
  actions?: ReactNode;
  children: ReactNode;
  onFocusCapture?: FocusEventHandler<HTMLDivElement>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  usePageTitle(t(`ws.head.${tab}`));
  return (
    <div className={`assembly-workshop is-${tab}`} onFocusCapture={onFocusCapture}>
      <h1 className="sr-only">{t(`ws.head.${tab}`)}</h1>
      <div className="workshop-toolbar">
        <nav className="quiet-tabs workshop-tabs" aria-label={t('ws.tabsLabel')}>
          {TABS.map((id) => (
            <button
              key={id}
              type="button"
              className={tab === id ? 'active' : ''}
              aria-current={tab === id ? 'page' : undefined}
              onClick={() => navigate(workshopHref(`/workshop/${id}`, params.get('kit') ?? ''))}
            >
              {t(`ws.tab.${id}`)}
            </button>
          ))}
        </nav>
        {actions ? (
          <div className="workshop-heading-actions" role="group">
            {actions}
          </div>
        ) : null}
      </div>
      {tab !== 'assembly' ? <WorkshopSourcePicker key={tab} tab={tab} /> : null}
      {children}
    </div>
  );
}

/** `/workshop/story` — reopen the last storyboard (or the first one). */
export function StoryIndex() {
  const ws = useWorkshopSource();
  const boards = useEpisodeDirectory(ws.data?.id);
  const recents = useRecents((s) => s.items);
  const [params] = useSearchParams();
  if (ws.error)
    return (
      <WorkshopFrame tab="story">
        <QueryError error={ws.error} onRetry={() => ws.refetch()} />
      </WorkshopFrame>
    );
  if (!ws.data || boards.isLoading)
    return (
      <WorkshopFrame tab="story">
        <Loading />
      </WorkshopFrame>
    );
  if (boards.error)
    return (
      <WorkshopFrame tab="story">
        <QueryError error={boards.error} onRetry={boards.refetch} />
      </WorkshopFrame>
    );
  const items = boards.data ?? [];
  const pick = recents.find((r) => items.some((e) => e.id === r.id))?.id ?? items[0]?.id;
  if (params.get('new') === '1')
    return <CreateStoryboardEntry workshopId={ws.data.id} kitId={ws.kitId} existing={pick} />;
  if (pick)
    return (
      <WorkshopFrame tab="story">
        <Navigate to={workshopHref(`/workshop/story/${pick}`, ws.kitId)} replace />
      </WorkshopFrame>
    );
  return <StoryEmpty />;
}

function CreateStoryboardEntry({
  workshopId,
  kitId,
  existing,
}: {
  workshopId: string;
  kitId?: string;
  existing?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const create = useCreateEpisode(workshopId);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void createStoryboard(create, t)
      .catch((error: unknown) => {
        toastError(error);
        return null;
      })
      .then((episode) => {
        const id = episode?.id ?? existing;
        navigate(workshopHref(id ? `/workshop/story/${id}` : '/workshop/story', kitId), {
          replace: true,
        });
      });
  }, [create, existing, kitId, navigate, t]);
  return (
    <WorkshopFrame tab="story">
      <Loading />
    </WorkshopFrame>
  );
}

function StoryEmpty() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const ws = useWorkshopSource();
  const navigate = useNavigate();
  const create = useCreateEpisode(ws.data?.id ?? '');
  return (
    <WorkshopFrame
      tab="story"
      actions={
        <CreationKitImport
          label={t('ws.import')}
          legacyLabel={t('kits.json')}
          onLegacy={() => {
            if (!ws.data) return;
            void importStoryboards(qc, ws.data.id)
              .then(({ last }) => {
                if (last) navigate(workshopHref(`/workshop/story/${last}`, ws.kitId));
              })
              .catch(toastError);
          }}
        />
      }
    >
      <div className="eco-empty">
        <h3>{t('ws.story.emptyTitle')}</h3>
        <p>{t('ws.story.emptyBody')}</p>
        <button
          type="button"
          className="btn primary"
          disabled={create.isPending}
          onClick={() =>
            createStoryboard(create, t)
              .then((e) => e && navigate(workshopHref(`/workshop/story/${e.id}`, ws.kitId)))
              .catch(toastError)
          }
        >
          <Icon name="plus" />
          {t('ws.story.new')}
        </button>
      </div>
    </WorkshopFrame>
  );
}

/** 分镜工坊 for one storyboard: 「当前分镜」 row, synopsis, and the frames editor. */
type StoryContext = EpisodeContext & { rename: () => void; position: FramePositionRef };

export function StoryTab() {
  const { episodeId } = useParams();
  const [params] = useSearchParams();
  const position: FramePositionRef = useRef(null);
  return (
    <EpisodeDraftBoundary key={`${params.get('kit') ?? ''}:${episodeId}`}>
      <StoryTabContent position={position} />
    </EpisodeDraftBoundary>
  );
}

function StoryTabContent({ position }: { position: FramePositionRef }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const { episodeId } = useParams();
  const ws = useWorkshopSource();
  const boards = useEpisodeDirectory(ws.data?.id);
  const episode = useEpisode(episodeId);
  const patch = usePatchEpisode(episodeId ?? '');
  const drafts = useEpisodeDrafts();
  const create = useCreateEpisode(ws.data?.id ?? '');
  const [renaming, setRenaming] = useState(false);
  const [checkpointsOpen, setCheckpointsOpen] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const titleDraft = useAutoDraft(
    episode.data?.title ?? '',
    async (value) => {
      const title = value.trim();
      if (!title) throw new Error(t('workshopSource.titleRequired'));
      if (episode.data && title !== episode.data.title) {
        await drafts.write(episode.data.revision, (revision) =>
          patch.mutateAsync({ title, revision }),
        );
      }
    },
    null,
  );
  const { visit, forget } = useRecents();
  const exporter = useStoryboardExport(ws.data?.id, episode.data?.id);
  const loaded = episode.data;
  useStoryboardChanges(loaded, ws.kitId);
  // A failed blur can leave focus on the page itself. Keep the promised retry
  // available there, while fields, menus and conflict dialogs own their shortcuts.
  useEffect(() => {
    if (
      !renaming ||
      (titleDraft.state !== 'error' && titleDraft.state !== 'saving') ||
      drafts.conflict
    )
      return;
    document.addEventListener('keydown', saveStoryShortcut);
    return () => document.removeEventListener('keydown', saveStoryShortcut);
  }, [renaming, titleDraft.state, drafts.conflict]);
  useEffect(() => {
    if (loaded) drafts.sync(loaded);
  }, [loaded, drafts]);
  useEffect(() => {
    if (loaded && ws.data && loaded.series_id === ws.data.id)
      visit({ id: loaded.id!, title: loaded.title, seriesId: loaded.series_id, seriesTitle: '' });
    else if (!loaded && episode.error && episodeId) forget(episodeId);
  }, [loaded, ws.data, episode.error, episodeId, visit, forget]);

  if (ws.isLoading || episode.isLoading)
    return (
      <WorkshopFrame tab="story">
        <Loading />
      </WorkshopFrame>
    );
  if (!episode.data && episode.error instanceof ApiError && episode.error.status === 404)
    return (
      <WorkshopFrame tab="story">
        <div className="notice error query-error" role="alert">
          <span className="grow">{t('workshopSource.storyMissing')}</span>
          <Link className="btn sm" to={workshopHref('/workshop/story', ws.kitId)}>
            {t('workshopSource.backToStory')}
          </Link>
        </div>
      </WorkshopFrame>
    );
  if (!ws.data || !episode.data)
    return (
      <WorkshopFrame tab="story">
        <QueryError
          error={ws.error ?? episode.error}
          onRetry={() => Promise.all([ws.refetch(), episode.refetch()])}
        />
      </WorkshopFrame>
    );
  const ep = drafts.editable(episode.data);
  const saveEpisode = (changes: { title?: string; synopsis?: string; base_prompt?: string }) =>
    drafts.write(ep.revision, (revision) => patch.mutateAsync({ ...changes, revision }));
  // An album's episode opened through an old link: its frames live in the queue task.
  if (ep.series_id !== ws.data.id) {
    if (ws.kitId)
      return (
        <WorkshopFrame tab="story">
          <QueryError error={new Error(t('workshopSource.mismatch'))} />
        </WorkshopFrame>
      );
    return <Navigate to={`/workshop/assembly/${ep.id}`} replace />;
  }

  const startRename = () => {
    if (renaming) titleInput.current?.focus();
    else setRenaming(true);
  };
  const newBoard = async () => {
    const e = await createStoryboard(create, t);
    if (!e) return;
    navigate(workshopHref(`/workshop/story/${e.id}`, ws.kitId));
  };
  const importBoards = async () => {
    try {
      const { last, count } = await importStoryboards(qc, ep.series_id);
      if (last) {
        navigate(workshopHref(`/workshop/story/${last}`, ws.kitId));
        toast(t('ws.imported', { count }));
      }
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <WorkshopFrame
      tab="story"
      actions={
        <>
          <CreationKitImport
            label={t('ws.story.menu.libraryGroup')}
            legacyLabel={t('ws.story.importHint')}
            onLegacy={() => void importBoards()}
            libraryExport={{
              label: t('ws.exportDots'),
              icon: <Icon name="download" sm />,
              disabled: patch.isPending || renaming,
              onSelect: exporter.open,
            }}
          />
          <button
            type="button"
            className="btn"
            disabled={create.isPending}
            onClick={() => newBoard().catch(toastError)}
          >
            <Icon name="plus" />
            {t('ws.story.new')}
          </button>
        </>
      }
    >
      {ws.error || episode.error || boards.error ? (
        <QueryError
          error={ws.error ?? episode.error ?? boards.error}
          onRetry={() => Promise.all([ws.refetch(), episode.refetch(), boards.refetch()])}
        />
      ) : null}
      <div className="workshop-asset-head">
        <WorkshopName
          label={t('ws.story.current')}
          inputLabel={t('ws.story.name')}
          inputRef={titleInput}
          editing={renaming}
          name={titleDraft.value}
          failed={titleDraft.state === 'error'}
          onStart={startRename}
          onChange={titleDraft.change}
          onSave={flushEditors}
          onCommit={async () => {
            try {
              await titleDraft.flushAll();
            } catch (error) {
              // The adjacent review action explains this conflict and keeps the typed title.
              if (error instanceof ApiError && error.status === 409 && drafts.conflict) return;
              throw error;
            }
            setRenaming(false);
          }}
          onCancel={() => {
            titleDraft.change(ep.title);
            titleDraft.discard();
            patch.reset();
            setRenaming(false);
          }}
          menu={
            <EpisodeOrganizeMenu
              episode={ep}
              onCopied={(copy) => navigate(workshopHref(`/workshop/story/${copy.id}`, ws.kitId))}
              actions={[
                {
                  label: t('recovery.title'),
                  icon: <Icon name="clock" sm />,
                  onSelect: () => setCheckpointsOpen(true),
                },
              ]}
            />
          }
        >
          <select
            id="workshop-story-select"
            title={ep.title}
            value={ep.id}
            disabled={!boards.data?.length}
            onChange={(e) => navigate(workshopHref(`/workshop/story/${e.target.value}`, ws.kitId))}
          >
            {!boards.data?.some((b) => b.id === ep.id) && (
              <option value={ep.id}>
                {ep.title} · {t('ws.story.frames', { count: ep.panels.length })}
              </option>
            )}
            {(boards.data ?? []).map((b) => (
              <option key={b.id} value={b.id}>
                {b.id === ep.id ? ep.title : b.title}
                {' · '}
                {t('ws.story.frames', {
                  count: b.id === ep.id ? ep.panels.length : b.panel_count,
                })}
              </option>
            ))}
          </select>
        </WorkshopName>
        {titleDraft.state !== 'idle' ? (
          <SaveState
            state={titleDraft.state}
            errorLabel={drafts.conflict ? t('draftReview.title') : undefined}
          />
        ) : null}
        <EpisodeDraftGuard
          returnId="workshop-story-select"
          save={titleDraft}
          read={() => {
            const title = titleDraft.read().trim();
            if (!title) throw new Error(t('workshopSource.titleRequired'));
            return { title };
          }}
        />
        <div>
          <button
            type="button"
            className="btn primary"
            onClick={() => navigate(workshopHref('/workshop/assembly', ws.kitId, { story: ep.id }))}
          >
            <Icon name="arrow" />
            {t('ws.story.toAssembly')}
          </button>
        </div>
      </div>
      <Synopsis
        key={ep.id}
        episodeId={ep.id!}
        value={ep.synopsis}
        base={ep.base_prompt ?? ''}
        series={ws.data}
        onSave={(changes) => saveEpisode(changes)}
      />
      <Outlet
        key={`story-editor:${ep.id}`}
        context={
          { episode: ep, series: ws.data, rename: startRename, position } satisfies StoryContext
        }
      />
      {exporter.element}
      {checkpointsOpen ? (
        <CheckpointDialog
          seriesId={ws.data.id}
          title={ws.data.title}
          storyboard={{ id: ep.id, title: ep.title }}
          onClose={() => setCheckpointsOpen(false)}
        />
      ) : null}
    </WorkshopFrame>
  );
}

function saveStoryShortcut(e: React.KeyboardEvent | KeyboardEvent) {
  const scope = e.currentTarget instanceof Element ? e.currentTarget : null;
  if (
    !(e.ctrlKey || e.metaKey) ||
    e.altKey ||
    e.shiftKey ||
    e.keyCode === 229 ||
    e.key.toLowerCase() !== 's' ||
    shortcutBlocked(e, scope, !!scope)
  )
    return false;
  e.preventDefault();
  if (!e.repeat) void flushEditors().catch(toastError);
  return true;
}

function Synopsis({
  episodeId,
  value,
  base: savedBase,
  series,
  onSave,
}: {
  episodeId: string;
  value: string;
  base: string;
  series: Series;
  onSave: (changes: { synopsis: string; base_prompt: string }) => Promise<unknown>;
}) {
  const { t } = useTranslation();
  const known = useKnownVariables(series);
  const sources = usePromptSources(series);
  const draft = useAutoDraft({ synopsis: value, base_prompt: savedBase }, onSave);
  const commit = () => void draft.flushAll().catch(toastError);
  const saveOnBlur = draft.state === 'error' ? undefined : commit;
  // Before the field existed the template was kept in this browser only: move it over once.
  const migrate = useRef({ savedBase, draft });
  useEffect(() => {
    const key = basePromptKey(episodeId);
    const local = browserStorage.getItem(key);
    if (local === null) return;
    const { savedBase: current, draft: save } = migrate.current;
    if (!current && local.trim()) {
      save.change((old) => ({ ...old, base_prompt: local }));
      void save
        .flushAll()
        .then(() => browserStorage.removeItem(key))
        .catch(toastError);
      return;
    }
    browserStorage.removeItem(key);
  }, [episodeId]);
  return (
    <details className="story-synopsis" onKeyDown={saveStoryShortcut}>
      <summary id="workshop-story-summary">{t('ws.story.synopsis')}</summary>
      <div className="field">
        <label className="label" htmlFor="workshop-outline">
          {t('ws.story.outline')}
        </label>
        <textarea
          id="workshop-outline"
          className="workshop-outline"
          value={draft.value.synopsis}
          placeholder={t('ws.story.outlineHint')}
          onChange={(e) => draft.change((old) => ({ ...old, synopsis: e.target.value }))}
          onBlur={saveOnBlur}
        />
      </div>
      <div className="field">
        <label className="label" htmlFor="workshop-base-prompt">
          {t('ws.story.base')}
        </label>
        <PromptSurface
          id="workshop-base-prompt"
          className="workshop-base-prompt"
          value={draft.value.base_prompt}
          known={known}
          sources={sources}
          placeholder={t('ws.story.baseHint')}
          onChange={(base_prompt) => draft.change((old) => ({ ...old, base_prompt }))}
          onBlur={saveOnBlur}
        />
        <p className="help">{t('ws.story.baseHelp')}</p>
        <SaveState state={draft.state} />
        <EpisodeDraftGuard returnId="workshop-story-summary" save={draft} read={draft.read} />
        {draft.state === 'error' ? (
          <button type="button" className="btn small" onClick={commit}>
            {t('common.save')}
          </button>
        ) : null}
      </div>
    </details>
  );
}

/** 分镜工坊: the frames editor. Per-panel detail work happens in the assembly script tab. */
export function StoryBody() {
  const { rename, position } = useOutletContext<StoryContext>();
  return <StoryboardEditor onRename={rename} position={position} />;
}

/**
 * Old links (`/workshop/:id/script`, `/episodes/:id/board`, …): storyboards open in 分镜工坊,
 * an album's pages open in its reader (排版 / 导出) or its queue task (候选).
 */
export function LegacyRedirect() {
  const { episodeId } = useParams();
  const segments = useLocation().pathname.split('/');
  const rest = segments[3] ?? 'script';
  const ws = useWorkshop();
  const episode = useEpisode(episodeId);
  const source = useSeries(episode.data?.series_id);
  if (episode.error) return <Navigate to="/workshop" replace />;
  if (source.error) return <QueryError error={source.error} onRetry={source.refetch} />;
  if (!ws.data || !episode.data || !source.data) return <Loading />;
  const ep = episode.data;
  if (source.data?.kind === 'kit')
    return <Navigate to={workshopHref(`/workshop/story/${ep.id}`, ep.series_id)} replace />;
  if (ep.series_id === ws.data.id) return <Navigate to={`/workshop/story/${ep.id}`} replace />;
  const reader = `/gallery/${ep.series_id}`;
  const to =
    rest === 'canvas'
      ? `${reader}/layout?ep=${ep.id}`
      : rest === 'export'
        ? `${reader}/export?ep=${ep.id}`
        : rest === 'read'
          ? `${reader}?ep=${ep.id}`
          : rest === 'script' || rest === 'presets'
            ? `/workshop/assembly/${ep.id}/script`
            : `/workshop/assembly/${ep.id}/board`;
  return <Navigate to={to} replace />;
}

/** A queued album's pages: candidates to pick from (and, if needed, the panel prompts). */
export function TaskDetail() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { episodeId } = useParams();
  const { pathname } = useLocation();
  const episode = useEpisode(episodeId);
  const series = useSeries(episode.data?.series_id);
  if (episode.error) return <QueryError error={episode.error} onRetry={() => episode.refetch()} />;
  if (!episode.data || !series.data)
    return (
      <div className="assembly-workshop">
        <Loading />
      </div>
    );
  if (series.data.kind === 'kit')
    return (
      <Navigate to={workshopHref(`/workshop/story/${episode.data.id}`, series.data.id)} replace />
    );
  const script = pathname.endsWith('/script');
  const board = pathname.endsWith('/board');
  const base = `/workshop/assembly/${episodeId}/board`;
  const reader = chapterReaderPath(series.data.id, episode.data.id);
  return (
    <WorkshopFrame
      tab="assembly"
      actions={
        <>
          <button type="button" className="btn" onClick={() => navigate('/workshop/assembly')}>
            <Icon name="arrow" className="is-back" />
            {t('ws.task.back')}
          </button>
          <button type="button" className="btn" onClick={() => navigate(reader)}>
            <Icon name="book" />
            {t('ws.queue.read')}
          </button>
        </>
      }
    >
      <div className="workshop-asset-head is-task">
        <label>
          {t('ws.task.album')}
          <strong title={series.data.title}>{series.data.title}</strong>
        </label>
        <div className="workshop-task-views">
          <div className="segmented" role="group" aria-label={t('ws.task.views')}>
            <button
              type="button"
              className={board ? 'active' : ''}
              aria-pressed={board}
              onClick={() => navigate(base)}
            >
              {t('ws.task.candidates')}
            </button>
            <button
              type="button"
              className={script ? 'active' : ''}
              aria-pressed={script}
              onClick={() => navigate(`/workshop/assembly/${episodeId}/script`)}
            >
              {t('ws.task.script')}
            </button>
          </div>
          <EpisodeExtensionMenu episodeId={episode.data.id} />
        </div>
      </div>
      <RenderReceipts
        episodeId={episode.data.id}
        titles={new Map([[episode.data.id, episode.data.title || series.data.title]])}
      />
      <div className="workspace-body workshop-body">
        <Outlet
          key={`task-editor:${episode.data.id}`}
          context={{ episode: episode.data, series: series.data } satisfies EpisodeContext}
        />
      </div>
    </WorkshopFrame>
  );
}
