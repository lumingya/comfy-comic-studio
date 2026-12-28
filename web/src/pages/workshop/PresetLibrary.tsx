import { useLayoutEffect, useRef, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { localId, type Preset } from '../../api/workshop';
import { Icon } from '../../app/icons';
import { SaveState } from '../../components/SaveState';
import { toast, toastError } from '../../components/toast';
import { ActionMenu } from '../../components/ui';
import { downloadJson, presetToFile } from './files';
import { ExportPicker } from './ExportPicker';
import { WorkshopName } from './WorkshopName';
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
  const {
    current,
    presets,
    draft,
    choose,
    commit,
    renaming,
    beginRename,
    saveRename,
    cancelRename,
  } = library;
  const focusInputOnClose = useRef(false);
  const returnToMenu = useRef(false);
  const renameButton = useRef<HTMLButtonElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const isRenaming = Boolean(renaming);
  useLayoutEffect(() => {
    if (isRenaming) renameInput.current?.focus({ preventScroll: true });
    else if (returnToMenu.current) {
      returnToMenu.current = false;
      if (document.activeElement?.closest('.workshop-name'))
        renameButton.current?.focus({ preventScroll: true });
    }
  }, [isRenaming]);
  if (!current) return null;
  return (
    <div className="workshop-asset-head" ref={headRef}>
      <WorkshopName
        label={t('ws.presets.current')}
        inputLabel={t('ws.presets.name')}
        inputRef={renameInput}
        editing={isRenaming}
        name={renaming?.title ?? current.title}
        failed={draft.state === 'error'}
        onStart={beginRename}
        onCommit={(title) => saveRename(title, true)}
        onSave={saveRename}
        onCancel={cancelRename}
        menu={
          <ActionMenu
            triggerRef={renameButton}
            label={t('ws.presets.presetMore')}
            onCloseAutoFocus={(e) => {
              if (focusInputOnClose.current) {
                e.preventDefault();
                focusInputOnClose.current = false;
                returnToMenu.current = true;
                beginRename();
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
                  commit((previous) => [...previous, copy], true);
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
                onSelect: () => void library.removePreset(),
              },
            ]}
          />
        }
      >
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
      </WorkshopName>
      {draft.state !== 'idle' ? (
        <div className="preset-save">
          <SaveState state={draft.state} />
          {draft.state === 'error' ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => void draft.flushAll().catch(toastError)}
            >
              {t('common.save')}
            </button>
          ) : null}
        </div>
      ) : null}
      <div>
        <button
          type="button"
          className="btn primary"
          title={t('ws.presets.previewDesc')}
          onClick={onPreview}
        >
          <Icon name="brush" />
          {t('ws.presets.preview')}
        </button>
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
      <ActionMenu
        label={t('ws.presets.menu.libraryGroup')}
        title={t('ws.presets.libraryMore')}
        triggerIcon={<Icon name="folder" sm />}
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
      <button type="button" className="btn" onClick={() => void addPreset()}>
        <Icon name="plus" />
        {t('ws.presets.new')}
      </button>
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
