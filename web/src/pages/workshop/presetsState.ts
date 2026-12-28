import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { localId, useSavePresets, type Preset, type PresetEntry } from '../../api/workshop';
import type { Series } from '../../api/types';
import { useAutoDraft } from '../../app/useAutoDraft';
import { confirm, promptText } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { pickJsonFiles, presetFromFile } from './files';

const pickKey = (seriesId: string) => `mio.workshop.preset.${seriesId}`;
function readPick(seriesId: string): string {
  try {
    return localStorage.getItem(pickKey(seriesId)) ?? '';
  } catch {
    return '';
  }
}

function rememberPick(seriesId: string, id: string) {
  try {
    localStorage.setItem(pickKey(seriesId), id);
  } catch {
    // Only the selection is a browser preference; presets still save to the workspace.
  }
}

function blankPreset(title: string): Preset {
  const people = { id: localId('group'), title: '主角与服装' };
  const visual = { id: localId('group'), title: '画风与场景' };
  const e = (key: string, label: string, group: string): PresetEntry => ({
    id: localId('var'),
    key,
    label,
    value: '',
    hint: '',
    group_id: group,
  });
  return {
    id: localId('preset'),
    title,
    groups: [people, visual],
    entries: [
      e('character_display_name', '角色展示名 / 旁白', people.id),
      e('character', '角色名 / 提示词', people.id),
      e('outfit', '服装', people.id),
      e('style', '画风', visual.id),
      e('scene', '场景与环境', visual.id),
    ],
    bindings: [],
  };
}

export function usePresetLibrary(workshop: Series) {
  const { t } = useTranslation();
  const save = useSavePresets(workshop.id);
  const baseline = useRef(workshop.presets);
  const draft = useAutoDraft(
    workshop.presets,
    async (next) => {
      const saved = await save.mutateAsync({ presets: next, expected_presets: baseline.current });
      baseline.current = saved.presets;
    },
    700,
  );
  useEffect(() => {
    // A refreshed query must not authorize overwriting changes a dirty editor never saw.
    if (!draft.busy()) baseline.current = workshop.presets;
  }, [workshop.presets, draft.busy]);
  const kitId = workshop.kind === 'kit' ? workshop.id : undefined;
  const presets = draft.value;
  const [pick, setPick] = useState(() => readPick(workshop.id));
  // ?new=1 (help drawer / 开箱检查 「新建预设」): add a blank preset once and select it.
  const [params, setParams] = useSearchParams();
  const newHandled = useRef(false);
  useEffect(() => {
    if (!params.has('new')) {
      newHandled.current = false;
      return;
    }
    if (!presets || newHandled.current) return;
    newHandled.current = true;
    setParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete('new');
        return next;
      },
      { replace: true },
    );
    const p = blankPreset(t('ws.presets.untitled', { n: draft.read().length + 1 }));
    draft.change((previous) => [...previous, p]);
    void draft.flushAll().catch(toastError);
    setPick(p.id!);
    rememberPick(workshop.id, p.id!);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presets, params]);
  const commit = (next: Preset[] | ((previous: Preset[]) => Preset[]), now = false) => {
    draft.change(next);
    if (now) void draft.flushAll().catch(toastError);
  };
  const current = presets.find((p) => p.id === pick) ?? presets[0];
  const choose = (id: string) => {
    setPick(id);
    rememberPick(workshop.id, id);
  };
  const update = (fn: (p: Preset) => Preset, now = false) =>
    commit((previous) => previous.map((p) => (p.id === current?.id ? fn(p) : p)), now);

  // Keep the name and identity that the author saw when opening the inline editor.
  const [renaming, setRenaming] = useState<Pick<Preset, 'id' | 'title'> | null>(null);
  const beginRename = () => {
    if (current) setRenaming({ id: current.id, title: current.title });
  };
  useEffect(() => {
    if (renaming && renaming.id !== current?.id) {
      setRenaming(null);
      toast(t('ws.presets.renameTargetChanged'));
    }
  }, [current?.id, renaming, t]);
  const cancelRename = () => setRenaming(null);
  const saveRename = async (title: string, close = false) => {
    if (!renaming) return;
    const finish = () => {
      if (close) setRenaming((active) => (active?.id === renaming.id ? null : active));
    };
    const latest = draft.read().find((p) => p.id === renaming.id);
    if (!latest || current?.id !== renaming.id) {
      finish();
      toast(t('ws.presets.renameTargetChanged'));
      return;
    }
    if (title !== latest.title && latest.title !== renaming.title) {
      finish();
      toast(t('ws.presets.renameChanged', { title: latest.title, draft: title }));
      return;
    }
    if (title !== latest.title) {
      update((p) => ({ ...p, title }));
      setRenaming({ ...renaming, title });
    }
    await draft.flushAll();
    finish();
  };

  // Legacy workshop-new: the name is asked first (blank names are refused).
  const addPreset = async () => {
    const title = await promptText({
      title: t('ws.presets.new'),
      label: t('ws.assetName'),
      value: t('ws.presets.untitled', { n: presets.length + 1 }),
      confirmLabel: t('common.create'),
      required: true,
    });
    if (title === null) return;
    const p = blankPreset(title);
    commit((previous) => [...previous, p], true);
    choose(p.id!);
  };
  const removePreset = async () => {
    if (!current || presets.length < 2) return;
    const ok = await confirm({
      title: t('ws.presets.removeConfirm', { title: current.title }),
      description: t('ws.presets.removeHelp'),
      danger: true,
    });
    if (!ok) return;
    // A clean editor can refresh while the confirmation is open.
    const latest = draft.read();
    const target = latest.find((p) => p.id === current.id);
    if (latest.length < 2 || !target || JSON.stringify(target) !== JSON.stringify(current)) {
      toast(t('ws.presets.removeChanged'));
      return;
    }
    const rest = latest.filter((p) => p.id !== current.id);
    commit(rest, true);
    choose(rest[0].id!);
  };
  const importPresets = async () => {
    try {
      const added = (await pickJsonFiles()).map(presetFromFile);
      if (!added.length) return;
      commit((previous) => [...previous, ...added], true);
      choose(added[added.length - 1].id!);
      toast(t('ws.imported', { count: added.length }));
    } catch (e) {
      toastError(e);
    }
  };

  const [addedEntry, markAdded] = useState<string>();
  useEffect(() => {
    if (addedEntry) markAdded(undefined);
  }, [addedEntry]);
  const addEntry = (group_id: string | null) => {
    if (!current) return;
    const used = new Set(current.entries.map((e) => e.key));
    let n = current.entries.length + 1;
    while (used.has(`var${n}`)) n += 1;
    const id = localId('var');
    markAdded(id);
    update(
      (p) => ({
        ...p,
        entries: [...p.entries, { id, key: `var${n}`, label: '', value: '', hint: '', group_id }],
      }),
      true,
    );
  };
  return {
    draft,
    kitId,
    presets,
    current,
    choose,
    commit,
    update,
    renaming,
    beginRename,
    saveRename,
    cancelRename,
    addPreset,
    removePreset,
    importPresets,
    addEntry,
    addedEntry,
  };
}

export type PresetLibrary = ReturnType<typeof usePresetLibrary>;
