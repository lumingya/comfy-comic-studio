import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../../api/client';
import { usePatchPanel } from '../../api/series';
import type { Panel, PanelOverrides } from '../../api/types';
import { Icon } from '../../app/icons';
import { useAutoDraft, type AutosaveController } from '../../app/useAutoDraft';
import { shortcutBlocked } from '../../app/shortcuts';
import { SaveState } from '../../components/SaveState';
import { ActionMenu } from '../../components/ui';
import { toastError } from '../../components/toast';
import { useEpisodeContext } from '../episode/EpisodePage';
import { variableTable } from '../script/variables';
import { authoredPrompt } from '../script/authoredPrompt';
import { BibleAssist } from '../script/BibleAssist';
import { biblePromptSources } from '../script/biblePrompts';
import { PanelVariableFix } from '../script/PanelVariableFix';
import { DrawingChanges, LetteringControls } from '../script/LetteringControls';
import { captionIndex, captionText, replaceCaption } from './caption';
import { FrameCaptionLabel } from './FrameCaptionLabel';
import { MAX_FRAMES } from './frameBatch';
import { FrameLoraSettings } from './FrameLoraSettings';
import { FrameVariablePreview } from './FrameVariablePreview';
import {
  PromptSurface,
  type KnownVariables,
  type PromptSources,
  type PromptUsage,
} from './PromptSurface';
import { EpisodeDraftGuard, useEpisodeDrafts } from '../../app/episodeDrafts';
export function FramePage({
  panel,
  captionQuery = '',
  index,
  count,
  filter,
  navigation,
  applyNegative,
  known,
  sources,
  used,
  base,
  onDuplicate,
  onDelete,
  busy,
  registerSave,
  moveFrame,
}: {
  panel: Panel;
  captionQuery?: string;
  index: number;
  count: number;
  filter?: { position: number; count: number; clear: () => void };
  navigation?: ReactNode;
  applyNegative: (sourceId: string, value: string) => void;
  known: KnownVariables;
  sources: PromptSources;
  used: PromptUsage;
  /** The story's starting template (故事梗概 / 起手模板), '' when none. */
  base: string;
  onDuplicate: () => void;
  onDelete: () => void;
  busy: boolean;
  registerSave: (save: AutosaveController | null) => void;
  moveFrame: (id: string, dir: -1 | 1) => Promise<void>;
}) {
  const { t } = useTranslation();
  const { episode, series } = useEpisodeContext();
  const eid = episode.id!;
  const patch = usePatchPanel(eid);
  const drafts = useEpisodeDrafts();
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
    try {
      await drafts.write(episode.revision, (revision) =>
        patch.mutateAsync({ panelId: panel.id!, changes, revision }),
      );
    } catch (error) {
      if (error instanceof ApiError && error.status === 409)
        throw new ApiError(t('draftReview.title'), error.status, error.kind);
      throw error;
    }
  });
  // The navigation guard reads the registered editors during a route change.
  // Keep this flush stable so a rerender cannot unregister the frame mid-check.
  const { flush } = frameDraft;
  const flushFrame = useCallback(async () => {
    if (modeSave.current) await modeSave.current;
    await flush();
  }, [flush]);
  // Episode lettering and frame edits share a revision, including when switching frames.
  const draft = {
    ...frameDraft,
    busy: () => !!modeSave.current || frameDraft.busy(),
    flush: flushFrame,
    flushAll: async () => {
      if (modeSave.current) await modeSave.current;
      await frameDraft.flushAll();
    },
  };
  useEffect(() => {
    if (!draft.busy()) drafts.sync(episode);
  }, [episode.revision, drafts]);
  useEffect(() => {
    registerSave(draft);
    return () => registerSave(null);
  }, [registerSave, draft.flush]);
  const ov = draft.value.overrides;
  const [repairName, setRepairName] = useState<string | null>(null);
  const { variableValues, frameKnown, frameSources } = useMemo(() => {
    const current = { ...panel, ...draft.value };
    const values = new Map(Object.entries(variableTable(series, current)));
    const assigned = biblePromptSources(series, current, {
      bible: (name) => t('bibleAssist.bibleSource', { name }),
      series: t('bibleAssist.seriesSource'),
      panel: t('ws.assemble.review.sources.panel'),
    });
    const defined = new Map(known);
    for (const [key, value] of values) {
      // An assigned empty value is intentional. A preset can still supply a missing
      // built-in when this frame has no character, location or other binding.
      if (assigned.has(key) || !defined.has(key) || value.trim()) defined.set(key, !!value.trim());
    }
    return {
      variableValues: values,
      frameKnown: defined,
      frameSources: new Map([...sources, ...assigned]),
    };
  }, [series, panel, draft.value, known, sources, t]);
  const commit = () => {
    void draft.flushAll().catch(toastError);
  };
  // A blur precedes the click on Review. Retrying here would unmount its button.
  const saveOnBlur = draft.state === 'error' ? undefined : commit;
  const setOverrides = (changes: Partial<PanelOverrides>) =>
    draft.change((previous) => ({ ...previous, overrides: { ...previous.overrides, ...changes } }));
  const name = {
    value: draft.value.description,
    onChange: (description: string) => draft.change((previous) => ({ ...previous, description })),
    onBlur: saveOnBlur,
  };
  const authored = authoredPrompt(ov);
  const prompt = {
    value: authored.positive,
    onChange: (value: string) =>
      setOverrides(authored.raw ? { raw_prompt: value } : { append_prompt: value }),
    onBlur: saveOnBlur,
  };
  const negative = {
    value: authored.negative,
    onChange: (value: string) =>
      setOverrides(authored.raw ? { raw_negative: value || null } : { negative_prompt: value }),
    onBlur: saveOnBlur,
  };
  // Clearing a line removes it from the saved draft. Until blur, typing in the same
  // field still edits that line, even if an autosave has already echoed the deletion.
  const [cleared, setCleared] = useState<{
    original: Panel['dialogues'];
    remaining: Panel['dialogues'];
    value: string;
  } | null>(null);
  const editingBlank =
    cleared && JSON.stringify(cleared.remaining) === JSON.stringify(draft.value.dialogues)
      ? cleared
      : null;
  const lines = editingBlank?.original ?? draft.value.dialogues;
  // A search locates a line once. Replacing the matched words must not redirect the next keystroke.
  const [target, setTarget] = useState(() => ({
    query: captionQuery,
    index: captionIndex(lines, captionQuery),
  }));
  const at =
    target.query === captionQuery && target.index < lines.length
      ? target.index
      : captionIndex(lines, captionQuery);
  if (target.query !== captionQuery || target.index !== at) {
    setTarget({ query: captionQuery, index: at });
  }
  const text = {
    value: editingBlank?.value ?? captionText(lines, at),
    onChange: (value: string) => {
      const original = editingBlank?.original ?? draft.read().dialogues;
      const dialogues = replaceCaption(original, value, at);
      setCleared(value.trim() ? null : { original, remaining: dialogues, value });
      draft.change((previous) => ({ ...previous, dialogues }));
    },
    onBlur: () => {
      setCleared(null);
      saveOnBlur?.();
    },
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
      inert={busy}
      aria-busy={busy}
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
      <div className="workshop-page-title">
        {filter ? (
          <div className="workshop-frame-filter-context">
            <span id="workshop-frame-filter-status" role="status">
              {filter.position
                ? t('ws.story.frameMatch', {
                    n: index + 1,
                    position: filter.position,
                    total: filter.count,
                  })
                : t('ws.story.frameOutsideFilter', { n: index + 1 })}
            </span>
            <button type="button" className="btn ghost sm" onClick={filter.clear}>
              {t(filter.position ? 'ws.story.clearFilters' : 'ws.story.showCurrentFrame')}
            </button>
          </div>
        ) : null}
        {navigation}
        <input
          id="workshop-frame-name"
          value={name.value}
          placeholder={t('ws.story.frameN', { n: index + 1 })}
          aria-label={t('ws.story.frameName')}
          aria-describedby={filter ? 'workshop-frame-filter-status' : undefined}
          onChange={(e) => name.onChange(e.target.value)}
          onBlur={name.onBlur}
        />
        <div className="workshop-frame-actions">
          <SaveState
            state={draft.state}
            errorLabel={t(drafts.conflict ? 'draftReview.title' : 'ws.story.saveFailed')}
          />
          <EpisodeDraftGuard
            returnId="workshop-frame-name"
            save={draft}
            read={() => ({ panel: { id: panel.id, values: draft.read() } })}
          />
          <button
            type="button"
            className="btn sm"
            disabled={!draft.busy() || draft.state === 'saving'}
            onClick={commit}
          >
            {draft.state === 'error' && !drafts.conflict ? t('common.retry') : t('common.save')}
          </button>
          <ActionMenu
            label={`${t('ws.story.frameN', { n: index + 1 })} · ${t('common.more')}`}
            actions={[
              {
                label: t('ws.story.moveUp'),
                icon: <Icon name="up" sm />,
                disabled: index === 0 || busy,
                onSelect: () => void moveFrame(panel.id!, -1),
              },
              {
                label: t('ws.story.moveDown'),
                icon: <Icon name="down" sm />,
                disabled: index === count - 1 || busy,
                onSelect: () => void moveFrame(panel.id!, 1),
              },
              {
                label: t('ws.story.copy'),
                icon: <Icon name="copy" sm />,
                disabled: busy || count >= MAX_FRAMES,
                onSelect: onDuplicate,
              },
              {
                label: t('ws.story.remove'),
                icon: <Icon name="trash" sm />,
                danger: true,
                disabled: busy || count <= 1,
                onSelect: onDelete,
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
          disabled={busy || count < 2}
          onClick={() => applyNegative(panel.id, negative.value)}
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
      <div className="field workshop-caption-field">
        <div className="lettering-heading">
          <FrameCaptionLabel
            lines={lines}
            at={at}
            characters={series.bible.characters}
            onSelect={(index) => setTarget({ query: captionQuery, index })}
          />
          <LetteringControls
            episode={episode}
            panel={{ ...panel, ...draft.value }}
            drafts={drafts}
            beforeChange={draft.flushAll}
            onSaving={(request) => {
              modeSave.current = request;
            }}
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
                onBlur={saveOnBlur}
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
