import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical } from 'lucide-react';
import { useId, useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Icon } from '../../app/icons';
import type { Selection } from '../../app/selection';
import type { useDesktopSelection } from '../../app/useDesktopSelection';
import { MAX_FRAMES } from './frameBatch';
import type { FrameFilter, useFrameFilter } from './useFrameFilter';
import './storyboard-frames.css';

function FrameRow({
  id,
  title,
  index,
  active,
  selected,
  context,
  showHandle,
  reordering,
}: {
  id: string;
  title: string;
  index: number;
  active: boolean;
  selected: boolean;
  context: boolean;
  showHandle: boolean;
  reordering: boolean;
}) {
  const { t } = useTranslation();
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id, disabled: !showHandle || reordering });
  return (
    <div
      ref={setNodeRef}
      className="workshop-frame-row"
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
        zIndex: isDragging ? 1 : undefined,
      }}
    >
      {showHandle ? (
        <button
          type="button"
          className="btn ghost workshop-reorder-handle"
          ref={setActivatorNodeRef}
          data-reorder-handle
          title={t('ws.story.dragFrame', { n: index + 1 })}
          {...attributes}
          {...listeners}
          aria-label={t('ws.story.dragFrame', { n: index + 1 })}
        >
          <GripVertical size={16} aria-hidden="true" />
        </button>
      ) : null}
      <button
        type="button"
        className={`${active ? 'active' : ''} ${selected ? 'checked' : ''} ${context ? 'is-context' : ''}`}
        data-selection-id={id}
        data-selection-open
        aria-selected={selected || undefined}
        aria-current={active ? 'true' : undefined}
        data-direct-reorder={showHandle && !reordering ? true : undefined}
        onPointerDown={(event) => {
          if (
            event.pointerType === 'mouse' &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.shiftKey &&
            !event.altKey
          )
            listeners?.onPointerDown?.(event);
        }}
        title={title}
      >
        <small>{String(index + 1).padStart(2, '0')}</small>
        <span>{title}</span>
      </button>
    </div>
  );
}

export function StoryboardFramesList({
  filter,
  panelIds,
  activeId,
  selection,
  desktop,
  contextId,
  adding,
  importing,
  reordering,
  onDragStart,
  onReorder,
  onAdd,
  onBatch,
}: {
  filter: ReturnType<typeof useFrameFilter>;
  panelIds: string[];
  activeId?: string;
  selection: Selection;
  desktop: ReturnType<typeof useDesktopSelection>;
  contextId?: string;
  adding: boolean;
  importing: boolean;
  reordering: boolean;
  onDragStart: () => void;
  onReorder: (id: string, over: string) => Promise<void>;
  onAdd: () => void;
  onBatch: () => void;
}) {
  const { t } = useTranslation();
  const { visible, filled, filtered, frameQuery, setFrameQuery, frameFilter, setFrameFilter } =
    filter;
  const showHandle = !filtered && panelIds.length > 1;
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const dndId = useId();
  const dragOrder = useRef<string[] | null>(null);
  const endDrag = ({ active, over }: DragEndEvent) => {
    const order = dragOrder.current;
    dragOrder.current = null;
    if (
      !showHandle ||
      !over ||
      active.id === over.id ||
      !order ||
      panelIds.length !== order.length ||
      panelIds.some((id, i) => id !== order[i])
    )
      return;
    void onReorder(String(active.id), String(over.id));
  };
  const selectedCount = (desktop.snapshot ?? selection.ids).length;
  const activeRow = visible.findIndex(({ panel }) => panel.id === activeId);
  useLayoutEffect(() => {
    if (activeRow < 0) return;
    const list = desktop.ref.current;
    const row = list?.querySelector<HTMLElement>('[data-selection-id][aria-current=true]');
    if (!row || !list) return;
    // Only scroll the chapter rail. Moving the outer page would interrupt text editing.
    const reveal = () => {
      if (list.scrollHeight <= list.clientHeight) return;
      const box = list.getBoundingClientRect();
      const item = row.getBoundingClientRect();
      if (item.top < box.top) list.scrollTop += item.top - box.top;
      else if (item.bottom > box.bottom) list.scrollTop += item.bottom - box.bottom;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [desktop.ref, activeId, activeRow]);

  return (
    <nav className="workshop-frames" aria-label={t('ws.story.framesLabel')}>
      <div className="workshop-frame-filters">
        <input
          type="search"
          aria-label={t('ws.story.searchFrames')}
          placeholder={t('ws.story.searchFrames')}
          value={frameQuery}
          onChange={(event) => setFrameQuery(event.target.value)}
        />
        <select
          aria-label={t('ws.story.filterFrames')}
          value={frameFilter}
          onChange={(event) => setFrameFilter(event.target.value as FrameFilter)}
        >
          <option value="all">{t('ws.story.frameFilter.all')}</option>
          <option value="empty">{t('ws.story.frameFilter.empty')}</option>
          <option value="variables">{t('ws.story.frameFilter.variables')}</option>
        </select>
        <p className="help workshop-frame-summary">
          {t('ws.story.frameSummary', { filled, total: panelIds.length })}
          {filtered ? <> · {t('ws.story.frameMatches', { count: visible.length })}</> : null}
        </p>
      </div>
      <DndContext
        id={dndId}
        sensors={sensors}
        collisionDetection={(args) => {
          const bounds = desktop.ref.current?.getBoundingClientRect();
          const point = args.pointerCoordinates;
          if (
            bounds &&
            point &&
            (point.x < bounds.left ||
              point.x > bounds.right ||
              point.y < bounds.top ||
              point.y > bounds.bottom)
          )
            return [];
          return closestCenter(args);
        }}
        accessibility={{
          screenReaderInstructions: { draggable: t('ws.story.dragInstructions') },
          announcements: {
            onDragStart: () => t('ws.story.dragPickedUp'),
            onDragOver: ({ over }) =>
              over
                ? t('ws.story.dragPosition', { n: panelIds.indexOf(String(over.id)) + 1 })
                : undefined,
            onDragEnd: () => t('ws.story.dragReleased'),
            onDragCancel: () => t('ws.story.dragCanceled'),
          },
        }}
        onDragStart={() => {
          dragOrder.current = panelIds;
          onDragStart();
        }}
        onDragEnd={endDrag}
        onDragCancel={() => {
          dragOrder.current = null;
        }}
      >
        <SortableContext items={panelIds} strategy={verticalListSortingStrategy}>
          <div
            className="workshop-frames-list desktop-list"
            ref={desktop.ref}
            tabIndex={0}
            onClickCapture={desktop.onClickCapture}
            onContextMenu={desktop.onContextMenu}
            onPointerDown={desktop.onPointerDown}
            onDragStartCapture={desktop.onDragStartCapture}
          >
            {selectedCount ? (
              <div className="selection-bar" role="status">
                <span>{t('interaction.selected', { count: selectedCount })}</span>
                <button type="button" className="btn ghost small" onClick={selection.clear}>
                  {t('common.cancel')}
                </button>
              </div>
            ) : null}
            {visible.length === 0 ? (
              <div>
                <p className="help" role="status">
                  {t('ws.story.noFrameMatches')}
                </p>
                {filtered && panelIds.length > 0 ? (
                  <button
                    className="btn small"
                    type="button"
                    onClick={() => {
                      setFrameQuery('');
                      setFrameFilter('all');
                      desktop.ref.current?.focus({ preventScroll: true });
                    }}
                  >
                    {t('ws.story.clearFilters')}
                  </button>
                ) : null}
              </div>
            ) : null}
            {visible.map(({ panel, index }) => (
              <FrameRow
                key={panel.id}
                id={panel.id!}
                title={panel.description || t('ws.story.frameN', { n: index + 1 })}
                index={index}
                active={panel.id === activeId}
                selected={selection.has(panel.id!)}
                context={contextId === panel.id}
                showHandle={showHandle}
                reordering={reordering}
              />
            ))}
          </div>
        </SortableContext>
      </DndContext>
      <div className="workshop-frames-actions">
        <button
          type="button"
          className="btn small"
          disabled={adding || panelIds.length >= MAX_FRAMES}
          onClick={onAdd}
        >
          <Icon name="plus" sm />
          {t('ws.story.addFrame')}
        </button>
        <button
          type="button"
          className="btn small"
          disabled={importing || panelIds.length >= MAX_FRAMES}
          aria-haspopup="dialog"
          onClick={onBatch}
        >
          <Icon name="list" sm />
          {t('ws.story.addFrames')}
        </button>
      </div>
    </nav>
  );
}
