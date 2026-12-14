import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  useBatchPatchPanels,
  useDeletePanel,
  useDuplicatePanel,
  usePatchPanel,
} from '../../api/series';
import type { Panel, PanelOverrides } from '../../api/types';
import { Icon } from '../../app/icons';
import { useAutoDraft, type AutosaveController } from '../../app/useAutoDraft';
import { shortcutBlocked } from '../../app/shortcuts';
import { confirm } from '../../components/confirm';
import { SaveState } from '../../components/SaveState';
import { ActionMenu } from '../../components/ui';
import { toast, toastError } from '../../components/toast';
import { useEpisodeContext } from '../episode/EpisodePage';
import { variableTable } from '../script/variables';
import { BibleAssist } from '../script/BibleAssist';
import { biblePromptSources } from '../script/biblePrompts';
import { PanelVariableFix } from '../script/PanelVariableFix';
import { DrawingChanges, LetteringControls } from '../script/LetteringControls';
import { captionText, replaceCaption } from './caption';
import { FrameLoraSettings } from './FrameLoraSettings';
import { FrameVariablePreview } from './FrameVariablePreview';
import {
  PromptSurface,
  type KnownVariables,
  type PromptSources,
  type PromptUsage,
} from './PromptSurface';
import { useWorkshopRevision, WorkshopDraftGuard } from './workshopSource';
export function FramePage({
  panel,
  index,
  count,
  panels,
  known,
  sources,
  used,
  base,
  onSelect,
  registerSave,
  moveFrame,
  reordering,
}: {
  panel: Panel;
  index: number;
  count: number;
  panels: Panel[];
  known: KnownVariables;
  sources: PromptSources;
  used: PromptUsage;
  /** The story's starting template (故事梗概 / 起手模板), '' when none. */
  base: string;
  onSelect: (id: string | undefined) => void;
  registerSave: (save: AutosaveController | null) => void;
  moveFrame: (id: string, dir: -1 | 1) => Promise<void>;
  reordering: boolean;
}) {
  const { t } = useTranslation();
  const { episode, series } = useEpisodeContext();
  const eid = episode.id!;
  const patch = usePatchPanel(eid);
  const revision = useWorkshopRevision();
  const batch = useBatchPatchPanels(eid);
  const duplicate = useDuplicatePanel(eid);
  const remove = useDeletePanel(eid);
  const initial = useMemo(
    () => ({
      description: panel.description,
      overrides: panel.overrides,
      dialogues: panel.dialogues,
      lettering_mode: panel.lettering_mode,
      characters: panel.characters,
      location_id: panel.location_id,
    }),
    [panel],
  );
  const modeSave = useRef<Promise<void> | null>(null);
  const frameDraft = useAutoDraft(initial, async (changes) => {
    if (modeSave.current) await modeSave.current;
    const saved = await patch.mutateAsync({
      panelId: panel.id!,
      changes,
      revision: revision.current ?? episode.revision,
    });
    revision.publish(saved.revision);
  });
  // Episode lettering and frame edits share a revision, including when switching frames.
  const draft = {
    ...frameDraft,
    busy: () => !!modeSave.current || frameDraft.busy(),
    flush: async () => {
      if (modeSave.current) await modeSave.current;
      await frameDraft.flush();
    },
    flushAll: async () => {
      if (modeSave.current) await modeSave.current;
      await frameDraft.flushAll();
    },
  };
  useEffect(() => {
    if (!draft.busy()) revision.sync(episode.revision);
  }, [episode.revision, revision]);
  useEffect(() => {
    registerSave(draft);
    return () => registerSave(null);
  }, [registerSave, draft.flush]);
  const ov = draft.value.overrides;
  const [repairName, setRepairName] = useState<string | null>(null);
  const frameSources = useMemo(
    () =>
      new Map([
        ...biblePromptSources(
          series,
          { ...panel, ...draft.value },
          {
            bible: (name) => t('bibleAssist.bibleSource', { name }),
            series: t('bibleAssist.seriesSource'),
            panel: t('render.variables'),
          },
        ),
        ...sources,
      ]),
    [series, panel, draft.value, sources, t],
  );
  const variableValues = useMemo(
    () => new Map(Object.entries(variableTable(series, { ...panel, ...draft.value }))),
    [series, panel, draft.value],
  );
  const frameKnown = useMemo(() => {
    const merged = new Map(known);
    for (const [key, value] of variableValues) merged.set(key, merged.get(key) || !!value.trim());
    return merged;
  }, [known, variableValues]);
  const commit = () => {
    void draft.flushAll().catch(toastError);
  };
  const setOverrides = (changes: Partial<PanelOverrides>) =>
    draft.change((previous) => ({ ...previous, overrides: { ...previous.overrides, ...changes } }));
  const name = {
    value: draft.value.description,
    onChange: (description: string) => draft.change((previous) => ({ ...previous, description })),
    onBlur: commit,
  };
  const prompt = {
    value: ov.raw_prompt ?? '',
    onChange: (raw_prompt: string) => setOverrides({ raw_prompt }),
    onBlur: commit,
  };
  const negative = {
    value: ov.raw_negative ?? '',
    onChange: (raw_negative: string) => setOverrides({ raw_negative: raw_negative || null }),
    onBlur: commit,
  };
  const text = {
    value: captionText(draft.value.dialogues),
    onChange: (value: string) =>
      draft.change((previous) => ({
        ...previous,
        dialogues: replaceCaption(previous.dialogues, value),
      })),
    onBlur: commit,
  };

  const num = (v: string) => (v.trim() === '' ? null : Number(v));
  const values = (ov.values ?? {}) as Record<string, unknown>;
  const setValue = (key: string, v: string) => {
    const next = { ...values };
    if (v.trim() === '') delete next[key];
    else next[key] = Number(v);
    setOverrides({ values: next });
  };

  return (
    <section
      className="workshop-page"
      data-editor-key={panel.id}
      onKeyDown={(event) => {
        if (
          !shortcutBlocked(event, event.currentTarget, true) &&
          (event.ctrlKey || event.metaKey) &&
          event.key.toLowerCase() === 's'
        ) {
          event.preventDefault();
          commit();
        }
      }}
    >
      <WorkshopDraftGuard save={draft} />
      <div className="workshop-page-title">
        <input
          value={name.value}
          placeholder={t('ws.story.frameN', { n: index + 1 })}
          aria-label={t('ws.story.frameName')}
          onChange={(e) => name.onChange(e.target.value)}
          onBlur={name.onBlur}
        />
        <div className="workshop-frame-actions">
          <SaveState state={draft.state} />
          <button
            type="button"
            className="btn sm"
            disabled={!draft.busy() || draft.state === 'saving'}
            onClick={commit}
          >
            {t('common.save')}
          </button>
          <ActionMenu
            label={`${t('ws.story.frameN', { n: index + 1 })} · ${t('common.more')}`}
            actions={[
              {
                label: t('ws.story.moveUp'),
                icon: <Icon name="up" sm />,
                disabled: index === 0 || reordering,
                onSelect: () => void moveFrame(panel.id!, -1),
              },
              {
                label: t('ws.story.moveDown'),
                icon: <Icon name="down" sm />,
                disabled: index === count - 1 || reordering,
                onSelect: () => void moveFrame(panel.id!, 1),
              },
              {
                label: t('ws.story.copy'),
                icon: <Icon name="copy" sm />,
                disabled: duplicate.isPending,
                onSelect: async () => {
                  try {
                    await draft.flushAll();
                  } catch (error) {
                    toastError(error);
                    return;
                  }
                  duplicate.mutate(panel.id!, {
                    onSuccess: (ep) => {
                      const sorted = [...ep.panels].sort((a, b) => a.order - b.order);
                      onSelect(sorted[index + 1]?.id);
                    },
                    onError: toastError,
                  });
                },
              },
              {
                label: t('ws.story.remove'),
                icon: <Icon name="trash" sm />,
                danger: true,
                disabled: remove.isPending,
                onSelect: async () => {
                  if (!(await confirm({ title: t('ws.story.removeConfirm'), danger: true })))
                    return;
                  await draft.flushAll().catch(() => undefined);
                  remove.mutate(panel.id!, {
                    onSuccess: () => {
                      draft.discard();
                      onSelect(panels[index + 1]?.id ?? panels[index - 1]?.id);
                    },
                    onError: toastError,
                  });
                },
              },
            ]}
          />
        </div>
      </div>
      <div className="negative-heading prompt-heading">
        <label htmlFor="workshop-frame-prompt">{t('ws.story.prompt')}</label>
        {base && !prompt.value.trim() ? (
          <button
            type="button"
            className="btn small ghost"
            onClick={() => {
              prompt.onChange(base);
              document.getElementById('workshop-frame-prompt')?.focus();
            }}
          >
            <Icon name="plus" sm />
            {t('ws.story.applyBase')}
          </button>
        ) : null}
      </div>
      <PromptSurface
        id="workshop-frame-prompt"
        className="workshop-prompt"
        known={frameKnown}
        sources={frameSources}
        used={used}
        placeholder={t('ws.story.promptHint')}
        {...prompt}
      />
      <div className="negative-heading">
        <label htmlFor="workshop-frame-negative">{t('ws.story.negative')}</label>
        <button
          type="button"
          className="btn small ghost"
          disabled={batch.isPending}
          onClick={async () => {
            // Save this frame's pending edits first so the autosave cannot land after the batch.
            try {
              await draft.flushAll();
              await batch.mutateAsync({
                panelIds: panels.map((p) => p.id!),
                changes: { overrides: { raw_negative: negative.value || null } },
                revision: revision.current ?? episode.revision,
              });
              toast(t('ws.story.negativeAllDone', { n: panels.length }));
            } catch (error) {
              toastError(error);
            }
          }}
        >
          <Icon name="copy" sm />
          {t('ws.story.negativeAll')}
        </button>
      </div>
      <PromptSurface
        id="workshop-frame-negative"
        className="workshop-negative"
        known={frameKnown}
        sources={frameSources}
        used={used}
        placeholder={t('ws.story.negativeHint')}
        {...negative}
      />
      <div className="field">
        <div className="lettering-heading">
          <label className="label" htmlFor="workshop-frame-caption">
            {t('ws.story.caption')}
          </label>
          <LetteringControls
            episode={episode}
            panel={{ ...panel, ...draft.value }}
            beforeChange={async () => {
              await draft.flushAll();
              return revision.current ?? episode.revision;
            }}
            onSaving={(request) => {
              modeSave.current = request;
            }}
            onSaved={revision.publish}
            onChange={(lettering_mode) =>
              draft.change((previous) => ({ ...previous, lettering_mode }))
            }
          />
        </div>
        <DrawingChanges episode={episode} panelId={panel.id} />
        <PromptSurface
          id="workshop-frame-caption"
          className="workshop-caption"
          known={frameKnown}
          sources={frameSources}
          used={used}
          prose
          {...text}
        />
      </div>
      <FrameVariablePreview
        prompt={prompt.value}
        negative={negative.value}
        caption={text.value}
        values={variableValues}
        onResolve={setRepairName}
      />
      <BibleAssist
        episode={episode}
        series={series}
        panel={{ ...panel, ...draft.value }}
        onChange={(changes) => draft.change((previous) => ({ ...previous, ...changes }))}
        beforePreview={() => draft.flushAll()}
      />
      {repairName !== null ? (
        <PanelVariableFix
          key={repairName}
          name={repairName}
          initialValue={variableValues.get(repairName) ?? ''}
          episode={episode}
          panelId={panel.id!}
          beforeSave={() => draft.flushAll()}
          onClose={() => setRepairName(null)}
        />
      ) : null}
      <details className="quiet-advanced">
        <summary>{t('ws.story.params')}</summary>
        <p className="help workshop-parameter-notice">{t('ws.story.paramsHelp')}</p>
        <div className="grid2">
          {(
            [
              ['width', ov.width, (v: string) => setOverrides({ width: num(v) })],
              ['height', ov.height, (v: string) => setOverrides({ height: num(v) })],
              ['steps', values.steps as number | undefined, (v: string) => setValue('steps', v)],
              ['cfg', values.cfg as number | undefined, (v: string) => setValue('cfg', v)],
              ['seed', ov.seed, (v: string) => setOverrides({ seed: num(v) })],
            ] as const
          ).map(([key, value, set]) => (
            <div className="field" key={key}>
              <label className="label" htmlFor={`frame-${key}`}>
                {t(`ws.story.param.${key}`)}
              </label>
              <input
                id={`frame-${key}`}
                type="number"
                value={value ?? ''}
                placeholder={t('ws.story.paramDefault')}
                onChange={(e) => set(e.target.value)}
                onBlur={commit}
              />
            </div>
          ))}
        </div>
        <FrameLoraSettings
          overrides={ov.slot_overrides ?? {}}
          onChange={(slot_overrides) => setOverrides({ slot_overrides })}
        />
      </details>
    </section>
  );
}
