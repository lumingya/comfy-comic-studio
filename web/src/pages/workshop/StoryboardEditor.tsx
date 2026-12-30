import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { shortcutBlocked } from '../../app/shortcuts';
import { useDesktopSelection, type DesktopContext } from '../../app/useDesktopSelection';
import { useContextMenu } from '../../components/ContextMenu';
import { ResizableSplit } from '../../components/ResizableSplit';
import { toast } from '../../components/toast';
import { useEpisodeContext } from '../episode/EpisodePage';
import { TransferDialog } from '../longform/TransferDialog';
import { BatchFramesDialog } from './BatchFramesDialog';
import { FramePage } from './FramePage';
import { FrameNavigation, type Step } from './FrameNavigation';
import { StoryboardFramesList } from './StoryboardFramesList';
import { StoryboardMenus } from './StoryboardMenus';
import { variableUsage } from './PromptSurface';
import { frameTexts, promptOf, useKnownVariables, usePromptSources } from './storyboardPrompts';
import { useStoryboardFrames, type FramePositionRef } from './useStoryboardFrames';

export { useKnownVariables, usePromptSources } from './storyboardPrompts';

function revealNeeded(page: HTMLElement | null | undefined, created = false) {
  const header = page?.querySelector('.workshop-page-title')?.getBoundingClientRect();
  if (!page || !header) return false;
  // After a rotation the title may sit under the sticky bar. When switching
  // existing frames, keep the scroll position if working lower in the form.
  if (!created && header.top < 0) return false;
  if (header.top < parseFloat(getComputedStyle(page).scrollMarginTop)) return true;
  if (!created) return false;
  const prompt = page.querySelector('#workshop-frame-prompt')?.getBoundingClientRect();
  return !!prompt && prompt.bottom > window.innerHeight;
}

// The list reveals the selected row inside its own scroller. Keep the search
// field and the row together between the fixed bars when returning to it.
function focusFrameList(list: HTMLElement | null) {
  if (!list) return;
  const current = list.querySelector<HTMLElement>('[data-selection-id][aria-current=true]');
  current?.scrollIntoView?.({ block: 'nearest' });
  list.closest('nav')?.scrollIntoView?.({ block: 'start' });
  (current ?? list).focus({ preventScroll: true });
}

export default function StoryboardEditor({
  onRename,
  position,
}: {
  onRename?: () => void;
  position?: FramePositionRef;
}) {
  const { t } = useTranslation();
  const { episode, series } = useEpisodeContext();
  const known = useKnownVariables(series);
  const sources = usePromptSources(series);
  const [params] = useSearchParams();
  // A saved in-page position wins when the draft guard remounts this editor.
  const [linkedFrame] = useState(() => {
    const id = position && position.current?.episodeId !== episode.id && params.get('frame');
    return id ? { id, found: episode.panels.some((panel) => panel.id === id) } : null;
  });
  const missingLink = useRef(linkedFrame && !linkedFrame.found);
  useEffect(() => {
    if (!missingLink.current) return;
    missingLink.current = false;
    toast(t('ws.story.frameMissing'));
  }, [t]);
  const pendingFocus = useRef<{
    id: string;
    target: 'reveal' | 'prompt' | 'row' | 'list' | Step;
  } | null>(linkedFrame?.found ? { id: linkedFrame.id, target: 'reveal' } : null);
  const frames = useStoryboardFrames(
    episode,
    position,
    (id) => {
      pendingFocus.current = { id, target: 'reveal' };
    },
    linkedFrame?.found ? linkedFrame.id : undefined,
  );
  const {
    active,
    panels,
    panelIds,
    choose,
    removeSelected,
    busy,
    copySelected,
    registerSave,
    selection,
    basePrompt,
    addFrame,
    openBatch,
    dropFrame,
    moveFrame,
    batch,
    setBatch,
    addBatch,
    transfer,
    setTransfer,
  } = frames;
  const menu = useContextMenu<DesktopContext>();
  const { revealCreated, ids: visibleIds } = frames.filter;
  const editorRef = useRef<HTMLDivElement>(null);
  const scrollToFrame = useRef<string | null>(null);
  const index = panels.indexOf(active);
  // The current frame can fall out of the results when a blank frame is filled.
  // Continue from its original position, even after an autosave.
  const previous = frames.filter.visible.findLast((row) => row.index < index);
  const next = frames.filter.visible.find((row) => row.index > index);
  const openFrame = (id: string, step?: Step) => {
    const editor = editorRef.current;
    const page = editor?.querySelector<HTMLElement>('.workshop-page');
    const stacked = editor?.matches('.resizable-split[data-stacked]');
    if (stacked || revealNeeded(page)) {
      if (active?.id === id) {
        page?.scrollIntoView?.({ block: 'start' });
        if (stacked)
          page?.querySelector<HTMLElement>('[data-step="list"]')?.focus({ preventScroll: true });
        return;
      }
      scrollToFrame.current = id;
    }
    if (stacked || step) pendingFocus.current = { id, target: step ?? 'list' };
    void choose(id).then((changed) => {
      if (changed) return;
      if (scrollToFrame.current === id) scrollToFrame.current = null;
      if (pendingFocus.current?.id === id) pendingFocus.current = null;
    });
  };
  const advance = (step: Step) => {
    const row = step === 'previous' ? previous : next;
    if (!row || busy || pendingFocus.current) return;
    selection.clear();
    openFrame(row.panel.id, step);
  };
  const used = useMemo(() => variableUsage(panels.flatMap(frameTexts)), [panels]);
  const desktop = useDesktopSelection({
    itemAttribute: 'data-selection-id',
    selection,
    enabled: !busy,
    pinned: false,
    marqueeFromBlankOnly: true,
    escapeFromFields: true,
    contextOpen: !!menu.state,
    onExit: selection.clear,
    onOpen: (id) => openFrame(id),
    onDelete: (ids) => {
      void removeSelected(ids);
    },
    onContext: menu.openAt,
    onCloseContext: menu.close,
  });
  const returnToList = () => focusFrameList(desktop.ref.current);
  const clearFilters = () => {
    frames.filter.setFrameQuery('');
    frames.filter.setFrameFilter('all');
  };
  const showCurrentFrame = () => {
    if (!active || pendingFocus.current) return;
    // Restore the row before focusing it, without reopening the editor or flushing its draft.
    pendingFocus.current = { id: active.id, target: 'row' };
    clearFilters();
  };
  useEffect(() => {
    if (active?.id && !selection.ids.length) selection.anchorAt(active.id);
  }, [active?.id, selection.ids.length, selection.anchorAt]);
  useLayoutEffect(() => {
    if (scrollToFrame.current && scrollToFrame.current === active?.id) {
      scrollToFrame.current = null;
      editorRef.current?.querySelector('.workshop-page')?.scrollIntoView?.({ block: 'start' });
    }
    const focus = pendingFocus.current;
    if (!focus || focus.id !== active?.id) return;
    const reveal = focus.target === 'reveal';
    if (reveal) {
      if (busy || batch) return;
      if (!visibleIds.includes(focus.id)) {
        revealCreated(active);
        return;
      }
      const editor = editorRef.current;
      const stacked = editor?.matches('.resizable-split[data-stacked]');
      const page = editor?.querySelector<HTMLElement>('.workshop-page');
      if (stacked || revealNeeded(page, true)) page?.scrollIntoView?.({ block: 'start' });
      // Keep the mobile keyboard closed until the creator taps a field.
      focus.target = stacked ? 'list' : 'prompt';
    }
    pendingFocus.current = null;
    if (focus.target === 'row') {
      focusFrameList(desktop.ref.current);
      return;
    }
    if (focus.target !== 'prompt') {
      const group = editorRef.current?.querySelector('.workshop-frame-navigation');
      const button =
        group?.querySelector<HTMLButtonElement>(`[data-step="${focus.target}"]:enabled`) ??
        group?.querySelector<HTMLButtonElement>('[data-step="list"]');
      button?.focus({ preventScroll: true });
      return;
    }
    editorRef.current
      ?.querySelector<HTMLElement>('#workshop-frame-prompt')
      ?.focus({ preventScroll: reveal });
  }, [active, desktop.ref, busy, batch, revealCreated, visibleIds]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const site = editorRef.current;
      const target = event.target instanceof Element ? event.target : null;
      const inEditor = !!target?.closest('[data-editor-key]');
      const inList = !!target?.closest('.workshop-frames-list');
      if (
        busy ||
        !site?.contains(target) ||
        (!inEditor && !inList) ||
        !active?.id ||
        !(event.metaKey || event.ctrlKey) ||
        event.altKey ||
        event.keyCode === 229 ||
        shortcutBlocked(event, site, true) ||
        !['ArrowUp', 'ArrowDown', 'Enter'].includes(event.key)
      )
        return;
      event.preventDefault();
      if (event.repeat || pendingFocus.current) return;
      const targetId = (event.key === 'ArrowUp' ? previous : next)?.panel.id;
      if (!targetId) {
        if (event.key === 'Enter' && inEditor) void choose(active.id);
        return;
      }
      if (event.key === 'Enter' || inList)
        pendingFocus.current = { id: targetId, target: event.key === 'Enter' ? 'prompt' : 'row' };
      void choose(targetId).then((ok) => {
        if (!ok && pendingFocus.current?.id === targetId) pendingFocus.current = null;
      });
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  });
  return (
    <>
      <ResizableSplit
        className="workshop-editor"
        ref={editorRef}
        storageKey="storyboard"
        label={t('ws.story.framesLabel')}
        defaultWidth={240}
        minPrimary={158}
        minSecondary={330}
      >
        <StoryboardFramesList
          filter={frames.filter}
          onClearFilters={clearFilters}
          panelIds={panelIds}
          activeId={active?.id}
          selection={selection}
          desktop={desktop}
          contextId={menu.state?.payload.focusId}
          adding={busy}
          importing={busy}
          reordering={busy}
          onDragStart={menu.close}
          onReorder={dropFrame}
          onAdd={() => addFrame()}
          onBatch={openBatch}
        />
        {active ? (
          <FramePage
            key={active.id}
            panel={active}
            captionQuery={frames.filter.frameQuery}
            index={index}
            count={panels.length}
            filter={
              frames.filter.filtered
                ? {
                    position: visibleIds.indexOf(active.id) + 1,
                    count: visibleIds.length,
                    clear: showCurrentFrame,
                  }
                : undefined
            }
            navigation={
              <FrameNavigation
                index={index}
                count={panels.length}
                previous={previous?.index}
                next={next?.index}
                filtered={frames.filter.filtered}
                busy={busy}
                advance={advance}
                returnToList={returnToList}
              />
            }
            applyNegative={frames.applyNegative}
            known={known}
            sources={sources}
            used={used}
            base={basePrompt()}
            onDuplicate={() => void copySelected([active.id], true)}
            onDelete={() => void removeSelected([active.id])}
            busy={busy}
            registerSave={registerSave}
            moveFrame={moveFrame}
          />
        ) : (
          <section className="workshop-page is-empty">
            <p className="help">{t('ws.story.noFrames')}</p>
          </section>
        )}
      </ResizableSplit>
      {batch ? (
        <BatchFramesDialog
          existing={panels.length}
          prompts={panels.map(promptOf)}
          remembered={basePrompt()}
          known={known}
          sources={sources}
          busy={busy}
          onClose={() => setBatch(false)}
          onSubmit={(result) => void addBatch(result)}
        />
      ) : null}
      <StoryboardMenus
        onRename={onRename}
        episode={episode}
        series={series}
        editorRef={editorRef}
        menu={menu}
        frames={frames}
      />
      {transfer ? (
        <TransferDialog
          episode={transfer.episode}
          panelIds={transfer.ids}
          onClose={() => setTransfer(null)}
          onDone={selection.clear}
        />
      ) : null}
    </>
  );
}
