import { ChevronRight } from 'lucide-react';
import { useState, type DragEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { PresetEntry, PresetGroup } from '../../api/workshop';
import { Icon } from '../../app/icons';
import { PresetField } from './PresetField';
import './preset-variables.css';

export interface DropZone {
  'data-drop-group': string;
  isDropTarget: boolean;
  onDragOver: (e: DragEvent) => void;
  onDragLeave: (e: DragEvent) => void;
  onDrop: (e: DragEvent) => void;
}

/** A `<div>` that accepts dragged variable cards (the loose area). */
export function DropArea({
  zone,
  className,
  children,
  ...rest
}: {
  zone: DropZone;
  className: string;
  children: ReactNode;
  'aria-label'?: string;
}) {
  const { isDropTarget, ...handlers } = zone;
  return (
    <div className={`${className}${isDropTarget ? ' is-drop-target' : ''}`} {...handlers} {...rest}>
      {children}
    </div>
  );
}

function groupSummary(entries: PresetEntry[]) {
  // Keep blanks easy to find when the line clips, without marking optional fields as errors.
  const empty: string[] = [];
  const filled: string[] = [];
  for (const { key, label, value } of entries) {
    const name = label.trim();
    const token = `{${key}}`;
    const item = !name || name === key ? token : name.includes(token) ? name : `${name} ${token}`;
    (value.trim() ? filled : empty).push(item);
  }
  return [...empty, ...filled].join(' · ');
}

export function Group({
  group,
  entries,
  usedKeys,
  addedEntry,
  groups,
  editing,
  picked,
  onPick,
  onDragStart,
  drop,
  onRename,
  onRemove,
  onAdd,
  onEntry,
  onRemoveEntry,
}: {
  group: PresetGroup;
  entries: PresetEntry[];
  usedKeys: ReadonlySet<string>;
  addedEntry?: string;
  groups: PresetGroup[];
  editing: boolean;
  picked: Set<string>;
  onPick: (id: string, on: boolean) => void;
  onDragStart: (id: string, e: DragEvent) => void;
  drop: DropZone;
  onRename: (title: string) => void;
  onRemove: () => void;
  onAdd: () => void;
  onEntry: (id: string, changes: Partial<PresetEntry>, now?: boolean) => void;
  onRemoveEntry: (id: string) => void;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const body = `group-body-${group.id}`;
  const summary = open ? '' : groupSummary(entries);
  const { isDropTarget, ...dropHandlers } = drop;
  return (
    <section
      className={`setting-group${open ? ' is-open' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
      data-group-id={group.id}
      {...dropHandlers}
    >
      <header className="setting-group-heading">
        <button
          type="button"
          className="group-toggle"
          aria-expanded={open}
          aria-controls={body}
          aria-label={
            open
              ? t('ws.presets.collapse', { title: group.title })
              : t('ws.presets.expand', { title: group.title })
          }
          onClick={() => setOpen(!open)}
        >
          <ChevronRight className="group-chevron" size={16} aria-hidden="true" />
          {!editing ? <span className="group-title">{group.title}</span> : null}
        </button>
        {editing ? (
          <PresetField
            className="group-title-input"
            value={group.title}
            aria-label={t('ws.presets.groupName')}
            validate={(value) => (!value ? t('workshopSource.titleRequired') : undefined)}
            onCommit={onRename}
          />
        ) : null}
        <span className="setting-count">{t('ws.presets.count', { count: entries.length })}</span>
        {editing ? (
          <button
            type="button"
            className="btn sm ghost danger group-add"
            title={t('ws.presets.removeGroup')}
            onClick={onRemove}
          >
            <Icon name="trash" sm />
            {t('ws.presets.removeGroup')}
          </button>
        ) : (
          <button
            type="button"
            className="btn sm ghost group-add"
            title={t('ws.presets.addToGroup')}
            onClick={() => {
              setOpen(true);
              onAdd();
            }}
          >
            <Icon name="plus" sm />
            {t('ws.presets.addToGroup')}
          </button>
        )}
        {summary ? (
          <span className="preset-group-summary" title={summary}>
            {summary}
          </span>
        ) : null}
      </header>
      <div id={body} className="group-content setting-cards" hidden={!open}>
        {entries.length ? (
          <div className="character-settings-grid">
            {entries.map((e) => (
              <EntryCard
                key={e.id}
                entry={e}
                usedKeys={usedKeys}
                newlyAdded={addedEntry === e.id}
                groups={groups}
                picked={picked.has(e.id!)}
                onPick={onPick}
                onDragStart={onDragStart}
                onChange={onEntry}
                onRemove={() => onRemoveEntry(e.id!)}
              />
            ))}
          </div>
        ) : (
          <p className="group-empty">{t('ws.presets.groupEmpty')}</p>
        )}
      </div>
    </section>
  );
}

export function EntryCard({
  entry,
  usedKeys,
  newlyAdded,
  groups,
  picked,
  onPick,
  onDragStart,
  onChange,
  onRemove,
}: {
  entry: PresetEntry;
  usedKeys: ReadonlySet<string>;
  newlyAdded?: boolean;
  groups: PresetGroup[];
  picked: boolean;
  onPick: (id: string, on: boolean) => void;
  onDragStart: (id: string, e: DragEvent) => void;
  onChange: (id: string, changes: Partial<PresetEntry>, now?: boolean) => void;
  onRemove: () => void;
}) {
  const { t } = useTranslation();
  const [meta, setMeta] = useState(Boolean(newlyAdded));
  const [dragging, setDragging] = useState(false);
  const label = entry.label || entry.key;
  const id = `setting-${entry.id}`;
  return (
    <div
      className={`character-setting${picked ? ' is-picked' : ''}${dragging ? ' is-dragging' : ''}`}
      data-setting-key={entry.key}
    >
      <div className="character-setting-head">
        <span
          className="setting-drag-handle"
          draggable
          title={t('ws.presets.dragHint')}
          aria-hidden="true"
          onDragStart={(e) => {
            onDragStart(entry.id!, e);
            setDragging(true);
          }}
          onDragEnd={() => setDragging(false)}
        >
          <Icon name="grip" />
        </span>
        <input
          type="checkbox"
          className="setting-pick"
          checked={picked}
          aria-label={t('ws.presets.pickOf', { label })}
          title={t('ws.presets.pickTitle')}
          onChange={(e) => onPick(entry.id!, e.target.checked)}
        />
        <label htmlFor={id} className="grow">
          {label}
        </label>
        <code>{`{${entry.key}}`}</code>
        <button
          type="button"
          className={`btn ghost icon sm${meta ? ' active' : ''}`}
          title={t('ws.presets.editMeta')}
          aria-label={t('ws.presets.editMeta')}
          aria-pressed={meta}
          onClick={() => setMeta(!meta)}
        >
          <Icon name="edit" />
        </button>
        <button
          type="button"
          className="btn ghost icon sm danger"
          title={t('ws.presets.removeVar')}
          aria-label={t('ws.presets.removeVarOf', { label })}
          onClick={onRemove}
        >
          <Icon name="trash" />
        </button>
      </div>
      {meta ? (
        <div className="setting-meta grid2">
          <div className="field">
            <label className="label" htmlFor={`${id}-label`}>
              {t('ws.presets.metaLabel')}
            </label>
            <PresetField
              id={`${id}-label`}
              value={entry.label}
              onCommit={(label) => onChange(entry.id!, { label }, true)}
            />
          </div>
          <div className="field">
            <label className="label" htmlFor={`${id}-key`}>
              {t('ws.presets.metaKey')}
            </label>
            <PresetField
              id={`${id}-key`}
              autoFocus={newlyAdded}
              className="mono"
              value={entry.key}
              normalize={(value) => value.replace(/[\s{}]/g, '')}
              validate={(key) => {
                if (!key || Array.from(key).length > 64) return t('ws.presets.keyLength');
                if (key !== entry.key && usedKeys.has(key))
                  return t('ws.presets.keyTaken', { key });
              }}
              onCommit={(key) => onChange(entry.id!, { key }, true)}
            />
          </div>
          <div className="field">
            <label className="label" htmlFor={`${id}-group`}>
              {t('ws.presets.metaGroup')}
            </label>
            <select
              id={`${id}-group`}
              value={entry.group_id ?? ''}
              onChange={(e) => onChange(entry.id!, { group_id: e.target.value || null }, true)}
            >
              <option value="">{t('ws.presets.noGroup')}</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.title}
                </option>
              ))}
            </select>
          </div>
        </div>
      ) : null}
      <textarea
        id={id}
        aria-label={label}
        value={entry.value}
        onChange={(e) => onChange(entry.id!, { value: e.target.value })}
      />
      {entry.hint ? <p className="help">{entry.hint}</p> : null}
    </div>
  );
}
