import {
  Copy,
  History,
  Lock,
  PanelRightClose,
  PanelRightOpen,
  SlidersHorizontal,
  Trash2,
  Unlock,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useQueryClient } from '@tanstack/react-query';
import { keys } from '../../api/keys';
import { useRender } from '../../api/production';
import { useDuplicatePanel, usePatchPanel } from '../../api/series';
import {
  ANGLES,
  SHOTS,
  TIMES,
  type Episode,
  type Panel,
  type RenderProfile,
  type Series,
} from '../../api/types';
import { AutoSaveGuard, flushDraft } from '../../app/useAutoDraft';
import { shortcutBlocked } from '../../app/shortcuts';
import { useAutosave } from '../../app/autosave';
import { useUI } from '../../app/ui-store';
import { insertVariable, scanVariables } from '../../components/PromptField';
import { SaveState } from '../../components/SaveState';
import { toast, toastError } from '../../components/toast';
import { Field, NumberInput, Select, TagInput, TextArea } from '../../components/ui';
import { CastPicker } from './CastPicker';
import { CompositionEditor } from './CompositionEditor';
import { GenerateStage } from './GenerateStage';
import { HistoryDialog, RenderValuesFields, VariableOverrides } from './PanelExtras';
import { CastEditor, DialogueEditor, PromptPreview } from './parts';
import { RATIOS, WIDTHS } from './options';
import { StripFields } from './StripFields';
import { suggestedVariables, variableTable } from './variables';
import { biblePromptSources } from './biblePrompts';
import { PanelVariableFix } from './PanelVariableFix';
import { ReferencePreview } from './ReferencePreview';
import { DrawingChanges, LetteringControls } from './LetteringControls';
import { PromptSurface } from '../workshop/PromptSurface';

function parseOverrides(text: string): Record<string, unknown> | null {
  if (!text.trim()) return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const nodeJson = (panel: Panel) =>
  Object.keys(panel.overrides.node_overrides ?? {}).length
    ? JSON.stringify(panel.overrides.node_overrides, null, 2)
    : '';

/** The draft as it would be stored (node overrides parsed; invalid JSON keeps the saved ones). */
export function panelSnapshot(draft: Panel, nodeText: string): Panel {
  const node = parseOverrides(nodeText);
  return node === null
    ? draft
    : { ...draft, overrides: { ...draft.overrides, node_overrides: node } };
}

/** A collapsible inspector group with a one-line summary of what is set. */
function Group(props: { title: string; summary?: string; open?: boolean; children: ReactNode }) {
  return (
    <details className="inspector-group" open={props.open}>
      <summary>
        <span className="grow">{props.title}</span>
        {props.summary ? <span className="inspector-summary">{props.summary}</span> : null}
      </summary>
      <div className="inspector-body">{props.children}</div>
    </details>
  );
}

/**
 * Edits one panel: prompt with `{变量}`, characters, lines, generate & pick, plus the professional
 * toolkit in a collapsible inspector drawer.
 * Changes autosave shortly after typing stops (and when switching panels); Ctrl+S saves at once,
 * Ctrl+Enter generates.  Deleting is delegated to the parent so it can offer "Undo".
 */
export function PanelEditor(props: {
  episode: Episode;
  series: Series;
  panel: Panel;
  index: number;
  onDelete: (snapshot: Panel) => Promise<boolean>;
}) {
  const { t } = useTranslation();
  const { episode, series } = props;
  const queryClient = useQueryClient();
  const inspectorOpen = useUI((s) => s.inspectorOpen);
  const setInspectorOpen = useUI((s) => s.setInspectorOpen);
  const patch = usePatchPanel(episode.id!);
  const duplicate = useDuplicatePanel(episode.id!);
  const render = useRender(episode.id!);
  const [history, setHistory] = useState(false);
  const [draft, setDraft] = useState<Panel>(props.panel);
  const draftRevision = useRef(episode.revision);
  const [nodeText, setNodeText] = useState(() => nodeJson(props.panel));
  const nodeOverrides = parseOverrides(nodeText);
  const promptRef = useRef<HTMLDivElement>(null);
  const [repairName, setRepairName] = useState<string | null>(null);
  const deleting = useRef<Promise<boolean> | null>(null);
  const modeSave = useRef<Promise<void> | null>(null);

  const panelSave = useAutosave(async () => {
    if (modeSave.current) await modeSave.current;
    // A successful DELETE can unmount this editor before its promise continuation runs.
    // Gate timer/manual/unmount saves on the outcome so they never PATCH a deleted panel.
    if (deleting.current && (await deleting.current)) return;
    // List/context/batch deletions remove the panel from the cache before unmounting us.
    const cached = queryClient.getQueryData<Episode>(keys.episode(episode.id!));
    if (cached && !cached.panels.some((panel) => panel.id === draft.id)) return;
    if (parseOverrides(nodeText) === null) throw new Error(t('common.invalidJson'));
    const { id, order: _order, ...changes } = panelSnapshot(draft, nodeText);
    const saved = await patch.mutateAsync({
      panelId: id!,
      changes,
      revision: draftRevision.current,
    });
    draftRevision.current = saved.revision;
  });

  // A change to episode lettering shares the draft's revision. Wait for it before
  // generating, taking a snapshot, navigating or saving another edit.
  const autosave = {
    ...panelSave,
    busy: () => !!modeSave.current || panelSave.busy(),
    flush: async () => {
      if (modeSave.current) await modeSave.current;
      await panelSave.flush();
    },
  };

  const deletePanel = async () => {
    if (deleting.current) return;
    const snapshot = panelSnapshot(draft, nodeText);
    const pending = Promise.resolve().then(() => props.onDelete(snapshot));
    deleting.current = pending;
    try {
      if (await pending) autosave.discard();
    } catch (error) {
      toastError(error);
    } finally {
      if (deleting.current === pending) deleting.current = null;
    }
  };

  // Server-side changes (undo, another tab) replace the draft unless edits are pending.
  useEffect(() => {
    if (autosave.busy()) return;
    draftRevision.current = episode.revision;
    setDraft(props.panel);
    setNodeText(nodeJson(props.panel));
  }, [props.panel, episode.revision]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (changes: Partial<Panel>) => {
    setDraft((d) => ({ ...d, ...changes }));
    autosave.touch();
  };
  const setOv = (changes: Partial<Panel['overrides']>) =>
    set({ overrides: { ...draft.overrides, ...changes } });

  // The one prompt box: a legacy / "full prompt" panel edits raw_prompt (sent as written),
  // otherwise the words are appended after the automatic tags (characters, style, quality).
  const rawMode = draft.overrides.raw_prompt !== null && draft.overrides.raw_prompt !== undefined;
  const promptValue = rawMode ? (draft.overrides.raw_prompt ?? '') : draft.overrides.append_prompt;
  const setPrompt = (v: string) =>
    rawMode ? setOv({ raw_prompt: v }) : setOv({ append_prompt: v });
  const setRawMode = (raw: boolean) => {
    if (raw === rawMode) return;
    setOv(
      raw
        ? { raw_prompt: draft.overrides.append_prompt, append_prompt: '' }
        : { append_prompt: draft.overrides.raw_prompt ?? '', raw_prompt: null },
    );
  };
  const known = useMemo(() => variableTable(series, draft), [series, draft]);
  const completionKnown = useMemo(
    () => new Map(Object.entries(known).map(([key, value]) => [key, !!value.trim()])),
    [known],
  );
  const completionSources = useMemo(
    () =>
      biblePromptSources(series, draft, {
        bible: (name) => t('bibleAssist.bibleSource', { name }),
        series: t('bibleAssist.seriesSource'),
        panel: t('render.variables'),
      }),
    [series, draft, t],
  );
  const uses = scanVariables(promptValue, known);
  const empty = uses.filter((u) => u.state === 'empty').map((u) => u.name);
  const missing = uses.filter((u) => u.state === 'missing').map((u) => u.name);
  const insert = (name: string) => {
    const el = promptRef.current?.querySelector('textarea') ?? null;
    const { text, caret } = insertVariable(el, promptValue, name);
    setPrompt(text);
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(caret, caret);
    });
  };

  const locations = [
    { value: '', label: t('common.none') },
    ...series.bible.locations.map((l) => ({ value: l.id!, label: l.name })),
  ];
  const cameraUsed =
    !!draft.shot || !!draft.angle || !!draft.location_id || !!draft.time || !!draft.tags?.length;
  const values = (draft.overrides.values ?? {}) as Record<string, unknown>;
  const renderKeys = ['steps', 'cfg', 'denoise', 'sampler'];
  const valuesUsed =
    Object.keys(values).some((k) => renderKeys.includes(k) || k.startsWith('$')) ||
    !!draft.overrides.width ||
    !!draft.overrides.height ||
    !!draft.overrides.profile_id;

  // Save first, then queue `count` candidates of this panel on the job engine.
  const generating = useRef(false);
  const generate = async () => {
    if (generating.current || render.isPending || nodeOverrides === null) return;
    generating.current = true;
    try {
      await flushDraft(autosave);
      await render.mutateAsync({ panel_ids: [draft.id!], variant_ids: [null], adopt_first: true });
      toast(t('board.queued'));
    } catch (error) {
      toastError(error);
    } finally {
      generating.current = false;
    }
  };

  const cameraSummary = [
    draft.shot ? t(`script.shots.${draft.shot}`) : '',
    draft.angle ? t(`script.angles.${draft.angle}`) : '',
    draft.time ? t(`script.times.${draft.time}`) : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const inspector = (
    <aside className="inspector" aria-label={t('classic.inspector.title')}>
      <header className="inspector-head">
        <SlidersHorizontal size={14} />
        <span className="grow">
          <strong>{t('classic.inspector.title')}</strong>
        </span>
        <button
          className="btn ghost icon sm"
          title={t('classic.inspector.hide')}
          aria-label={t('classic.inspector.hide')}
          onClick={() => setInspectorOpen(false)}
        >
          <PanelRightClose size={15} />
        </button>
      </header>

      <Group title={t('script.groupCamera')} summary={cameraSummary} open={cameraUsed}>
        <div className="grid-2">
          <Field label={t('script.shot')}>
            <Select
              value={draft.shot || 'unset'}
              onChange={(v) => set({ shot: (v === 'unset' ? '' : v) as Panel['shot'] })}
              options={SHOTS.map((x) => ({
                value: x || 'unset',
                label: t(`script.shots.${x || 'unset'}`),
              }))}
            />
          </Field>
          <Field label={t('script.angle')}>
            <Select
              value={draft.angle || 'unset'}
              onChange={(v) => set({ angle: (v === 'unset' ? '' : v) as Panel['angle'] })}
              options={ANGLES.map((x) => ({
                value: x || 'unset',
                label: t(`script.angles.${x || 'unset'}`),
              }))}
            />
          </Field>
          <Field label={t('script.location')}>
            <Select
              value={draft.location_id ?? ''}
              onChange={(v) => set({ location_id: v || null })}
              options={locations}
            />
          </Field>
          <Field label={t('bible.time')}>
            <Select
              value={draft.time || 'unset'}
              onChange={(v) => set({ time: (v === 'unset' ? '' : v) as Panel['time'] })}
              options={TIMES.map((x) => ({
                value: x || 'unset',
                label: t(`script.times.${x || 'unset'}`),
              }))}
            />
          </Field>
        </div>
        <Field label={t('common.tags')}>
          <TagInput value={draft.tags ?? []} onChange={(tags) => set({ tags })} />
        </Field>
      </Group>

      <Group
        title={t('classic.inspector.cast')}
        summary={draft.characters.length ? String(draft.characters.length) : ''}
        open={draft.characters.some((c) => c.expression || c.action || c.outfit || c.tags?.length)}
      >
        <CastEditor
          value={draft.characters}
          series={series}
          onChange={(characters) => set({ characters })}
        />
      </Group>

      <Group
        title={t('script.groupLayout')}
        summary={`${draft.aspect_ratio} · ${t(`script.widths.${draft.width_mode}`)}`}
      >
        <div className="grid-2">
          <Field label={t('script.ratio')}>
            <Select
              value={draft.aspect_ratio}
              onChange={(aspect_ratio) => set({ aspect_ratio })}
              options={[...new Set([draft.aspect_ratio, ...RATIOS])].map((r) => ({
                value: r,
                label: r,
              }))}
            />
          </Field>
          <Field label={t('script.widthMode')}>
            <Select
              value={draft.width_mode}
              onChange={(width_mode) => set({ width_mode })}
              options={WIDTHS.map((w) => ({ value: w, label: t(`script.widths.${w}`) }))}
            />
          </Field>
        </div>
        <StripFields draft={draft} set={set} />
      </Group>

      <Group
        title={t('composition.heading')}
        open={!!draft.regional || !!draft.controls?.length}
        summary={draft.controls?.length ? String(draft.controls.length) : ''}
      >
        <CompositionEditor episode={episode} draft={draft} set={set} />
      </Group>

      <Group title={t('render.heading')} open={valuesUsed}>
        <RenderValuesFields
          overrides={draft.overrides}
          values={values}
          onChange={(v) => setOv({ values: v })}
          onOverrides={setOv}
        />
        <Field label={t('render.variables')}>
          <VariableOverrides
            values={values}
            known={Object.keys(series.variables ?? {})}
            onChange={(v) => setOv({ values: v })}
          />
        </Field>
      </Group>

      <Group
        title={t('classic.inspector.advanced')}
        open={nodeOverrides === null || !!Object.keys(draft.overrides.node_overrides ?? {}).length}
      >
        <Field label={t('script.seed')}>
          <NumberInput
            value={draft.overrides.seed}
            onChange={(seed) => setOv({ seed })}
            placeholder={t('common.auto')}
          />
        </Field>
        <Field
          label={t('script.nodeOverrides')}
          hint={nodeOverrides === null ? 'JSON ✗' : '{"/3/inputs/steps": 30}'}
        >
          <TextArea
            mono
            rows={4}
            value={nodeText}
            onChange={(v) => (setNodeText(v), autosave.touch())}
          />
        </Field>
      </Group>

      <Group title={t('script.preview')} open>
        <PromptPreview episode={episode} panelId={draft.id!} series={series} />
      </Group>
    </aside>
  );

  return (
    <div
      className={`panel-editor studio ${inspectorOpen ? 'with-inspector' : ''}`}
      onKeyDown={(e) => {
        if (shortcutBlocked(e, e.currentTarget, true) || e.repeat) return;
        const mod = e.metaKey || e.ctrlKey;
        if (mod && e.key.toLowerCase() === 's') {
          e.preventDefault();
          autosave.flush().catch(toastError);
        } else if (mod && e.key === 'Enter') {
          e.preventDefault();
          void generate();
        }
      }}
    >
      <AutoSaveGuard save={autosave} includeSearch />
      <div className="editor-main">
        <div className="save-bar editor-head">
          <span className="panel-badge mono" title={draft.id}>
            {String(props.index + 1).padStart(2, '0')}
          </span>
          <input
            className="panel-title-input"
            value={draft.description}
            placeholder={t('classic.editor.titlePlaceholder', { n: props.index + 1 })}
            aria-label={t('classic.editor.title')}
            title={t('script.descriptionHint')}
            onChange={(e) => set({ description: e.target.value })}
          />
          <span className="sr-only">{t('script.panelNo', { n: props.index + 1 })}</span>
          <SaveState state={autosave.state} invalid={nodeOverrides === null} />
          <span className="editor-actions">
            <button
              className="btn ghost icon sm"
              onClick={() =>
                void flushDraft(autosave)
                  .then(() => setHistory(true))
                  .catch(toastError)
              }
              title={t('history.hint')}
              aria-label={t('history.button')}
            >
              <History size={14} />
            </button>
            <button
              className={`btn ghost icon sm ${draft.locked ? 'active' : ''}`}
              onClick={() => set({ locked: !draft.locked })}
              title={draft.locked ? t('script.unlock') : t('script.lock')}
              aria-label={draft.locked ? t('script.unlock') : t('script.lock')}
            >
              {draft.locked ? <Lock size={14} /> : <Unlock size={14} />}
            </button>
            <button
              className="btn ghost icon sm"
              disabled={duplicate.isPending}
              title={t('script.duplicate')}
              aria-label={t('script.duplicate')}
              onClick={() =>
                flushDraft(autosave)
                  .then(() => duplicate.mutateAsync(draft.id!))
                  .catch(toastError)
              }
            >
              <Copy size={14} />
            </button>
            <button
              className="btn ghost icon sm danger"
              title={t('script.deletePanel')}
              aria-label={t('script.deletePanel')}
              onClick={() => void deletePanel()}
            >
              <Trash2 size={14} />
            </button>
            {!inspectorOpen ? (
              <button
                className="btn sm inspector-toggle"
                onClick={() => setInspectorOpen(true)}
                title={t('classic.inspector.show')}
              >
                <PanelRightOpen size={14} /> {t('classic.inspector.title')}
              </button>
            ) : null}
          </span>
        </div>

        <section className="editor-block">
          <div className="editor-label">
            <span>{t('classic.editor.prompt')}</span>
            <div
              className="segmented mini"
              role="group"
              aria-label={t('classic.editor.promptMode')}
            >
              <button
                type="button"
                className={rawMode ? '' : 'active'}
                aria-pressed={!rawMode}
                title={t('classic.editor.appendHint')}
                onClick={() => setRawMode(false)}
              >
                {t('classic.editor.modeAppend')}
              </button>
              <button
                type="button"
                className={rawMode ? 'active' : ''}
                aria-pressed={rawMode}
                title={t('classic.editor.rawHint')}
                onClick={() => setRawMode(true)}
              >
                {t('classic.editor.modeRaw')}
              </button>
            </div>
          </div>
          <div className="panel-prompt-completion" ref={promptRef}>
            <PromptSurface
              value={promptValue}
              onChange={setPrompt}
              known={completionKnown}
              sources={completionSources}
              foot={false}
              label={t('classic.editor.prompt')}
              placeholder={t('classic.editor.promptPlaceholder')}
            />
          </div>
          {uses.length ? (
            <div className="var-line">
              <span className={`dot ${missing.length ? 'amber' : ''}`} aria-hidden />
              <span>
                {t('classic.editor.varsFound', { count: uses.length })}
                {empty.length
                  ? ` · ${t('classic.editor.varsEmpty', { names: empty.join(', ') })}`
                  : ''}
                {missing.length
                  ? ` · ${t('classic.editor.varsMissing', { names: missing.join(', ') })}`
                  : ''}
              </span>
            </div>
          ) : null}
          {empty.length || missing.length ? (
            <div className="bible-variable-actions" aria-label={t('bibleAssist.fillTitle')}>
              {[...empty, ...missing].map((name) => (
                <button
                  key={name}
                  type="button"
                  className="btn small ghost"
                  onClick={() => setRepairName(name)}
                >
                  {t('bibleAssist.fill', { name: `{${name}}` })}
                </button>
              ))}
            </div>
          ) : null}
          <div className="var-chips" aria-label={t('classic.editor.insert')}>
            <span className="muted small">{t('classic.editor.insert')}</span>
            {suggestedVariables(series, draft).map((name) => (
              <button
                key={name}
                type="button"
                className={`var-chip ${known[name] ? 'is-ok' : 'is-empty'}`}
                title={known[name] || t('classic.editor.varEmptyValue')}
                onClick={() => insert(name)}
              >
                {`{${name}}`}
              </button>
            ))}
          </div>
        </section>

        <section className="editor-block">
          <div className="editor-label">
            <span>{t('classic.editor.cast')}</span>
            <ReferencePreview
              episode={episode}
              panelId={draft.id!}
              series={series}
              beforeOpen={() => flushDraft(autosave)}
            />
          </div>
          <CastPicker
            value={draft.characters}
            series={series}
            onChange={(characters) => set({ characters })}
          />
        </section>

        <section className="editor-block">
          <div className="editor-label lettering-heading">
            <span>{t('script.dialogue')}</span>
            <LetteringControls
              episode={episode}
              panel={draft}
              beforeChange={async () => {
                await flushDraft(autosave);
                return draftRevision.current;
              }}
              onSaving={(request) => {
                modeSave.current = request;
              }}
              onSaved={(revision) => {
                draftRevision.current = revision;
              }}
              onChange={(lettering_mode) => set({ lettering_mode })}
            />
          </div>
          <DrawingChanges episode={episode} panelId={draft.id} />
          <DialogueEditor
            value={draft.dialogues}
            series={series}
            known={completionKnown}
            sources={completionSources}
            onChange={(dialogues) => set({ dialogues })}
          />
        </section>

        <details className="editor-fold" open={!!draft.overrides.negative_prompt}>
          <summary>{t('classic.editor.negative')}</summary>
          <TextArea
            mono
            rows={2}
            value={draft.overrides.negative_prompt}
            onChange={(negative_prompt) => setOv({ negative_prompt })}
            placeholder="lowres, bad hands, text"
          />
        </details>

        <GenerateStage
          episode={episode}
          panelId={draft.id!}
          profileId={draft.overrides.profile_id}
          defaultProfileId={series.default_profile_id}
          candidates={series.generation?.candidates ?? undefined}
          taskProfile={
            (draft.overrides.profile_id
              ? series.generation?.profiles[draft.overrides.profile_id]
              : series.generation?.profile) as RenderProfile | undefined
          }
          onGenerate={() => void generate()}
          busy={render.isPending}
        />
      </div>

      {inspectorOpen ? inspector : null}

      {repairName !== null ? (
        <PanelVariableFix
          key={repairName}
          name={repairName}
          initialValue={known[repairName] ?? ''}
          episode={episode}
          panelId={draft.id!}
          beforeSave={() => flushDraft(autosave)}
          onClose={() => setRepairName(null)}
        />
      ) : null}

      <HistoryDialog
        episodeId={episode.id!}
        expectedRevision={episode.revision}
        panel={draft}
        open={history}
        onOpenChange={setHistory}
      />
    </div>
  );
}
