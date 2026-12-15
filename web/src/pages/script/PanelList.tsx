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
  arrayMove,
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { GripVertical, Lock } from 'lucide-react';
import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { assetUrl } from '../../api/client';
import type { Panel, Series } from '../../api/types';
import type { Modifiers } from '../../app/selection';

function Row(props: {
  panel: Panel;
  index: number;
  active: boolean;
  checked: boolean;
  context?: boolean;
  names: Record<string, string>;
  cover?: string;
  referencesChanged?: boolean;
  onSelect: (mods: Modifiers) => void;
  onContextMenu?: (e: MouseEvent) => void;
}) {
  const { t } = useTranslation();
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: props.panel.id!,
  });
  const p = props.panel;
  const cast = p.characters.map((c) => props.names[c.character_id] ?? c.character_id).join('、');
  const firstLine = p.dialogues[0]?.text;
  const prompt = (p.overrides.raw_prompt ?? p.overrides.append_prompt ?? '').trim();
  const text = firstLine
    ? `「${firstLine}」`
    : p.description || prompt.slice(0, 60) || t('classic.editor.untitled');
  return (
    <li
      ref={setNodeRef}
      style={{
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.6 : 1,
      }}
      className={`panel-row ${props.active ? 'active' : ''} ${props.checked ? 'checked' : ''} ${props.context ? 'is-context' : ''}`}
      data-selection-id={p.id}
      tabIndex={0}
      aria-selected={props.checked || undefined}
      onContextMenu={props.onContextMenu}
    >
      <button
        className="drag-handle"
        aria-label={t('script.dragToReorder')}
        {...attributes}
        {...listeners}
      >
        <GripVertical size={14} />
      </button>
      <button
        className="panel-row-body"
        data-selection-open
        aria-current={props.active ? 'true' : undefined}
        onClick={(e) =>
          props.onSelect({ ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey })
        }
      >
        <span className="panel-no mono">{String(props.index + 1).padStart(2, '0')}</span>
        {props.cover ? (
          <img className="panel-thumb" src={assetUrl(props.cover, 96)} alt="" loading="lazy" />
        ) : null}
        <span className="grow">
          <span className="row wrap small" style={{ gap: 6 }}>
            {p.shot ? <span className="chip">{t(`script.shots.${p.shot}`)}</span> : null}
            {p.locked ? <Lock size={12} className="muted" /> : null}
            {props.referencesChanged ? (
              <span className="chip warn">{t('lettering.referenceChip')}</span>
            ) : null}
            <span className="muted ellipsis" title={cast}>
              {cast}
            </span>
          </span>
          <span className={`panel-row-text ${firstLine || p.description ? '' : 'mono muted'}`}>
            {text}
          </span>
        </span>
      </button>
    </li>
  );
}

/**
 * Drag to reorder (mouse or keyboard); the parent persists the new order.  Clicks carry their
 * modifier keys so the parent can run a multi-selection; right-click reports the row.
 */
export function PanelList(props: {
  panels: Panel[];
  series: Series;
  /** The panel open in the editor. */
  selected: string | null;
  /** Multi-selection (may be empty). */
  checked?: ReadonlySet<string>;
  onSelect: (id: string, mods: Modifiers) => void;
  onContextMenu?: (id: string, e: MouseEvent) => void;
  onReorder: (ids: string[]) => void;
  /** panel id → adopted image, shown as a thumbnail. */
  covers?: Record<string, string>;
  referenceChanges?: ReadonlyMap<string, number[]>;
  contextId?: string;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const ids = props.panels.map((p) => p.id!);
  const names = Object.fromEntries(props.series.bible.characters.map((c) => [c.id, c.name]));

  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    const from = ids.indexOf(String(e.active.id));
    const to = ids.indexOf(String(e.over.id));
    if (from >= 0 && to >= 0) props.onReorder(arrayMove(ids, from, to));
  };

  return (
    <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        <ol className="panel-list">
          {props.panels.map((p, i) => (
            <Row
              key={p.id}
              panel={p}
              index={i}
              names={names}
              cover={props.covers?.[p.id!]}
              referencesChanged={props.referenceChanges?.has(p.id)}
              active={p.id === props.selected}
              checked={props.checked?.has(p.id!) ?? false}
              context={props.contextId === p.id}
              onSelect={(mods) => props.onSelect(p.id!, mods)}
              onContextMenu={
                props.onContextMenu ? (e) => props.onContextMenu!(p.id!, e) : undefined
              }
            />
          ))}
        </ol>
      </SortableContext>
    </DndContext>
  );
}
