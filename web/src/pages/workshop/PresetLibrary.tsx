import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { localId, type Preset } from '../../api/workshop';
import { Icon } from '../../app/icons';
import { SaveState } from '../../components/SaveState';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { ActionMenu } from '../../components/ui';
import { downloadJson, presetToFile } from './files';
import { ExportPicker } from './ExportPicker';
import type { PresetLibrary } from './presetsState';

export function PresetHeader({
  library,
  headRef,
  onPreview,
}: {
  library: PresetLibrary;
  headRef: RefObject<HTMLDivElement | null>;
  onPreview: () => void;
}) {
  const { t } = useTranslation();
  const { current, presets, draft, choose, commit, update } = library;
  const [renaming, setRenaming] = useState(false);
  const cancelRename = useRef(false);
  const focusInputOnClose = useRef(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (renaming) renameInput.current?.focus({ preventScroll: true });
  }, [renaming]);
  if (!current) return null;
  return (
    <div className="workshop-asset-head" ref={headRef}>
      <label>
        {t('ws.presets.current')}
        {renaming ? (
          <input
            ref={renameInput}
            autoFocus
            onFocus={() => {
              cancelRename.current = false;
            }}
            defaultValue={current.title}
            aria-label={t('ws.presets.name')}
            onBlur={(e) => {
              if (cancelRename.current) {
                cancelRename.current = false;
                setRenaming(false);
                return;
              }
              const title = e.target.value.trim();
              if (title && title !== current.title) update((p) => ({ ...p, title }), true);
              setRenaming(false);
            }}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                renameButton.current?.focus({ preventScroll: true });
              }
              if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                cancelRename.current = true;
                renameButton.current?.focus({ preventScroll: true });
              }
            }}
          />
        ) : (
          <select
            id="workshop-preset-select"
            title={current.title}
            value={current.id}
            onChange={(e) => choose(e.target.value)}
          >
            {presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.title}
              </option>
            ))}
          </select>
        )}
      </label>
      <SaveState state={draft.state} />
      {draft.state === 'error' ? (
        <button
          type="button"
          className="btn small"
          onClick={() => void draft.flushAll().catch(toastError)}
        >
          {t('common.save')}
        </button>
      ) : null}
      <div>
        {renaming ? (
          <button
            type="button"
            className="btn active"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => renameButton.current?.focus({ preventScroll: true })}
          >
            <Icon name="check" />
            {t('ws.done')}
          </button>
        ) : null}
        <button
          type="button"
          className="btn primary"
          title={t('ws.presets.previewDesc')}
          onClick={onPreview}
        >
          <Icon name="brush" />
          {t('ws.presets.preview')}
        </button>
        <ActionMenu
          triggerRef={renameButton}
          label={t('ws.presets.presetMore')}
          onCloseAutoFocus={(e) => {
            if (focusInputOnClose.current) {
              e.preventDefault();
              focusInputOnClose.current = false;
              setRenaming(true);
            }
          }}
          actions={[
            {
              label: t('ws.rename'),
              icon: <Icon name="edit" sm />,
              onSelect: () => {
                focusInputOnClose.current = true;
              },
            },
            {
              label: t('ws.presets.duplicate'),
              icon: <Icon name="copy" sm />,
              onSelect: () => {
                const copy: Preset = {
                  ...structuredClone(current),
                  id: localId('preset'),
                  title: t('ws.presets.copyOf', { title: current.title }),
                };
                commit([...presets, copy], true);
                choose(copy.id!);
              },
            },
            {
              label: t('ws.presets.menu.exportThis'),
              icon: <Icon name="download" sm />,
              onSelect: () => {
                void draft
                  .flushAll()
                  .then(() => {
                    const fresh = draft.read().find((p) => p.id === current.id) ?? current;
                    downloadJson(`${fresh.title}.json`, presetToFile(fresh));
                  })
                  .catch(toastError);
              },
            },
            {
              label: t('ws.remove'),
              icon: <Icon name="trash" sm />,
              danger: true,
              disabled: presets.length < 2,
              onSelect: () => {
                void confirm({
                  title: t('ws.presets.removeConfirm', { title: current.title }),
                  description: t('ws.presets.removeHelp'),
                  danger: true,
                }).then((ok) => {
                  if (!ok) return;
                  const rest = presets.filter((p) => p.id !== current.id);
                  commit(rest, true);
                  choose(rest[0]?.id ?? '');
                });
              },
            },
          ]}
        />
      </div>
    </div>
  );
}

export function PresetLibraryActions({
  library,
  exporting,
  onExportingChange,
}: {
  library: PresetLibrary;
  exporting: boolean;
  onExportingChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const { current, presets, draft, addPreset, importPresets } = library;
  return (
    <>
      <button type="button" className="btn" onClick={() => void addPreset()}>
        <Icon name="plus" />
        {t('ws.presets.new')}
      </button>
      <ActionMenu
        label={t('ws.presets.libraryMore')}
        actions={[
          {
            label: t('ws.presets.menu.importDots'),
            icon: <Icon name="upload" sm />,
            onSelect: () => void importPresets(),
          },
          {
            label: t('ws.exportDots'),
            icon: <Icon name="download" sm />,
            disabled: !presets.length,
            onSelect: () => onExportingChange(true),
          },
        ]}
      />
      {exporting ? (
        <ExportPicker
          title={t('ws.exportPick.presetTitle')}
          noun={t('ws.exportPick.presetNoun')}
          items={presets.map((p) => ({
            id: p.id!,
            title: p.title,
            meta: t('ws.exportPick.vars', { count: p.entries.length }),
          }))}
          current={current?.id}
          onClose={() => onExportingChange(false)}
          onExport={async (ids) => {
            await draft.flushAll();
            const chosen = draft.read().filter((p) => ids.includes(p.id!));
            if (chosen.length === 1)
              downloadJson(`${chosen[0].title}.json`, presetToFile(chosen[0]));
            else {
              downloadJson(
                `${t('ws.exportPick.presetBundle', { count: chosen.length })}.json`,
                chosen.map(presetToFile),
              );
              toast(
                t('ws.exportPick.done', {
                  count: chosen.length,
                  noun: t('ws.exportPick.presetNoun'),
                }),
              );
            }
          }}
        />
      ) : null}
    </>
  );
}
