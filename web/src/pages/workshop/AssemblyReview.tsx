import * as Tabs from '@radix-ui/react-tabs';
import {
  Component,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import {
  useAssemblyPreview,
  type AssembleVars,
  type AssemblyPreview,
  type AssemblyVariable,
} from '../../api/workshop';
import { Icon } from '../../app/icons';
import { workshopHref } from './workshopSource';
import './assembly-review.css';

type Scene = AssemblyPreview['panels'][number];
type VariableLocation = { scene: Scene; index: number; variable: AssemblyVariable };

// An empty built-in is a fallback. A blank preset or temporary value is an author's choice.
function reviewStatus({ status, source }: AssemblyVariable) {
  return status === 'empty' && source === 'builtin' ? 'unassigned' : status;
}

function needsReview(variable: AssemblyVariable) {
  const status = reviewStatus(variable);
  return status !== 'resolved' && status !== 'empty';
}

function indexScenes(report: AssemblyPreview | undefined) {
  return (report?.panels ?? []).map((scene) => ({
    scene,
    blank: !scene.positive.trim(),
    problems: scene.variables.flatMap((variable, index): VariableLocation[] =>
      needsReview(variable) ? [{ scene, index, variable }] : [],
    ),
  }));
}

function locateVariable(scene: Scene | undefined, location: VariableLocation | undefined) {
  if (!scene || !location || scene.panel_id !== location.scene.panel_id) return -1;
  const matches = (item: AssemblyVariable | undefined) =>
    item?.key === location.variable.key && item.field === location.variable.field;
  return matches(scene.variables[location.index])
    ? location.index
    : scene.variables.findIndex(matches);
}

type DetailProps = {
  panelId: string;
  details: RefObject<HTMLDivElement | null>;
  children: ReactNode;
};
type EditorPosition = { control: HTMLElement; top: number };

// Read the live position immediately before React changes the problem list. The user
// may have scrolled, moved to another field or changed scenes since starting the request.
class ReviewDetail extends Component<DetailProps, unknown, EditorPosition | null> {
  getSnapshotBeforeUpdate(previous: DetailProps) {
    const control = document.activeElement;
    if (
      previous.panelId !== this.props.panelId ||
      !(control instanceof HTMLElement) ||
      !this.props.details.current?.contains(control) ||
      !control.closest('.assembly-review-input')
    ) {
      return null;
    }
    return { control, top: control.getBoundingClientRect().top };
  }

  componentDidUpdate(_previous: DetailProps, _state: unknown, position?: EditorPosition | null) {
    const scroll = this.props.details.current;
    if (!scroll || !position || position.control !== document.activeElement) return;
    const bounds = scroll.getBoundingClientRect();
    const rect = position.control.getBoundingClientRect();
    if (!bounds.height || !rect.height) return;
    const top = Math.max(bounds.top + 4, Math.min(position.top, bounds.bottom - rect.height - 4));
    scroll.scrollTop += rect.top - top;
  }

  render() {
    const { details, panelId, children } = this.props;
    return (
      <Tabs.Content ref={details} className="assembly-review-detail" value={panelId}>
        {children}
      </Tabs.Content>
    );
  }
}

export function AssemblyReview({
  body,
  variables,
  onVariables,
  kitId,
}: {
  body: AssembleVars;
  variables: Record<string, string>;
  onVariables: (next: Record<string, string>) => void;
  kitId?: string;
}) {
  const { t } = useTranslation();
  const preview = useAssemblyPreview(body, true, kitId);
  const [onlyProblems, setOnlyProblems] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [editing, setEditing] = useState<string>();
  const [location, setLocation] = useState<VariableLocation>();
  const [snapshot, setSnapshot] = useState<{ kitId?: string; report: AssemblyPreview }>();
  const details = useRef<HTMLDivElement>(null);
  const summary = useRef<HTMLDivElement>(null);
  const findings = useRef<HTMLDivElement>(null);
  const result = useRef<HTMLElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const focusSelectedTab = useRef(false);
  const target = useRef<HTMLLIElement>(null);
  const loading = preview.isFetching || preview.isPending;
  const report = !loading && !preview.isError ? preview.data : undefined;
  if (report && (snapshot?.report !== report || snapshot?.kitId !== kitId)) {
    setSnapshot({ kitId, report });
  }
  // Preserve the active editor during refetch, while hiding all earlier findings and prompts.
  const layout =
    report ??
    (snapshot?.kitId === kitId && snapshot?.report.storyboard_id === body.storyboard_id
      ? snapshot.report
      : undefined);
  const scenes = useMemo(() => indexScenes(layout), [layout]);
  const problems = useMemo(() => scenes.flatMap((item) => item.problems), [scenes]);
  const blankCount = scenes.filter((item) => item.blank).length;
  const someBlank = blankCount > 0 && blankCount < scenes.length;
  // With a uniformly blank board only variable issues can narrow the list.
  const hasIssues = someBlank || problems.length > 0;
  const filterActive = onlyProblems && (!blankCount || hasIssues);
  // Use the same snapshot as the tabs so undo also keeps the row during refetch.
  const showFilter =
    hasIssues ||
    filterActive ||
    (!blankCount && layout?.panels.some((p) => p.variables.some((v) => v.source === 'request')));
  // Keep the final edit through blur. Collapsing it between pointer down and click
  // moves the filter under the pointer, and also takes away the undo action.
  const visible = filterActive
    ? scenes.filter(
        ({ scene, problems, blank }) =>
          problems.length ||
          (someBlank && blank) ||
          (scene.panel_id === selectedId && (editing !== undefined || !hasIssues)),
      )
    : scenes;
  const preferred = visible.findIndex(({ scene }) => scene.panel_id === selectedId);
  const firstProblem = visible.findIndex((item) => item.problems.length > 0);
  const fallback = firstProblem >= 0 ? firstProblem : visible.findIndex((item) => item.blank);
  const index = preferred >= 0 ? preferred : Math.max(0, fallback);
  const current = visible[index];
  const scene = current?.scene;
  // Undo drops the override before the server tells us whether the key still needs input.
  // Keep the active row until focus leaves, even if a preset supplies the new value.
  const keys = [
    ...new Set(
      scene?.variables
        .filter(
          (v) =>
            needsReview(v) ||
            Object.hasOwn(variables, v.key) ||
            (scene.panel_id === selectedId && editing === v.key) ||
            (!report && v.source === 'request'),
        )
        .map((v) => v.key),
    ),
  ];
  const highlightedIndex = locateVariable(scene, location);

  // Reserve just the measured space while checking. No previous prompts, issues or
  // links stay in the DOM, and the inner scroll range doesn't collapse around the editor.
  useLayoutEffect(() => {
    if (!report) return;
    for (const slot of [summary.current, findings.current, result.current]) {
      if (slot)
        slot.style.setProperty('--review-height', `${slot.getBoundingClientRect().height}px`);
    }
  }, [report, scene?.panel_id]);

  useLayoutEffect(() => {
    if (details.current) details.current.scrollTop = 0;
  }, [scene?.panel_id]);

  // A refresh or an observer's initial notification must not undo a manual scroll.
  useLayoutEffect(() => {
    const list = tabList.current;
    const tab = list?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!list || !tab) return;
    if (focusSelectedTab.current) {
      focusSelectedTab.current = false;
      tab.focus({ preventScroll: true });
    }
    let width: number | undefined;
    const reveal = () => {
      const track = list.getBoundingClientRect();
      if (track.width === width) return;
      width = track.width;
      const chip = tab.getBoundingClientRect();
      if (chip.left < track.left) list.scrollLeft += chip.left - track.left - 4;
      else if (chip.right > track.right) list.scrollLeft += chip.right - track.right + 4;
    };
    reveal();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(reveal);
    observer.observe(list);
    return () => observer.disconnect();
  }, [scene?.panel_id, index, visible.length, filterActive]);

  useLayoutEffect(() => {
    const scroll = details.current;
    const row = target.current;
    if (!scroll || !row) return;
    row.focus({ preventScroll: true });
    scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 8;
  }, [location]);

  const filterLabel = t(
    someBlank ? 'ws.assemble.review.onlyReview' : 'ws.assemble.review.onlyProblems',
  );
  const selectScene = (panelId: string) => {
    setEditing(undefined);
    setSelectedId(panelId);
    setLocation(undefined);
  };
  const stepScene = (next: number) => {
    // A button that becomes disabled cannot retain keyboard focus.
    focusSelectedTab.current = next === 0 || next === visible.length - 1;
    selectScene(visible[next].scene.panel_id);
  };
  const locate = (item: VariableLocation) => {
    setEditing(undefined);
    setSelectedId(item.scene.panel_id);
    setLocation({ ...item });
  };
  const fieldName = (field: string) =>
    field.startsWith('dialogues.')
      ? t('ws.assemble.review.dialogue', { n: Number(field.split('.')[1]) + 1 })
      : t(`ws.assemble.review.fields.${field.split('.').at(-1)}`);
  const variableDescription = (variable: AssemblyVariable) =>
    [
      fieldName(variable.field),
      variable.source !== 'missing' && t(`ws.assemble.review.sources.${variable.source}`),
      variable.source_title,
      t(`ws.assemble.review.status.${reviewStatus(variable)}`),
    ]
      .filter(Boolean)
      .join(' · ');
  const describe = ({ scene, variable }: VariableLocation) =>
    [
      t('ws.assemble.review.scene', { n: scene.order + 1 }),
      fieldName(variable.field),
      `{${variable.key}}`,
      t(`ws.assemble.review.status.${reviewStatus(variable)}`),
    ].join(' · ');

  return (
    <section
      className="designer-card assembly-review"
      aria-label={t('ws.assemble.review.title')}
      data-checking={!report || undefined}
    >
      <header className="designer-card-head">
        <h4>{t('ws.assemble.review.title')}</h4>
      </header>
      <div ref={summary} className="assembly-review-summary">
        {preview.isError ? (
          <div role="alert">
            <p>{t('ws.assemble.review.failed', { message: preview.error.message })}</p>
            <button type="button" className="btn" onClick={() => void preview.refetch()}>
              {t('ws.assemble.review.retry')}
            </button>
          </div>
        ) : (
          <p role="status">
            {!report
              ? t('ws.assemble.review.loading')
              : problems.length
                ? t('ws.assemble.review.summary', { scenes: scenes.length, count: problems.length })
                : !blankCount && t('ws.assemble.review.checked', { count: scenes.length })}
            {report && blankCount > 0 ? (
              <span className="assembly-review-blank">
                {t('ws.assemble.review.blankSummary', { blank: blankCount, total: scenes.length })}
              </span>
            ) : null}
          </p>
        )}
        {layout && showFilter ? (
          <label>
            <input
              type="checkbox"
              checked={onlyProblems}
              disabled={!hasIssues && !filterActive}
              onChange={(event) => {
                focusSelectedTab.current = !hasIssues && !event.target.checked;
                setOnlyProblems(event.target.checked);
                setLocation(undefined);
              }}
            />
            <span data-width-label={filterLabel}>
              {filterActive && !hasIssues ? t('ws.assemble.review.onlyCurrent') : filterLabel}
            </span>
          </label>
        ) : null}
      </div>
      {scene ? (
        <Tabs.Root
          value={scene.panel_id}
          onValueChange={selectScene}
          className="assembly-review-scenes"
        >
          <div className="assembly-review-navigation">
            <Tabs.List ref={tabList} aria-label={t('ws.assemble.review.scenes')}>
              {visible.map(({ scene, problems, blank }) => (
                <Tabs.Trigger key={scene.panel_id} value={scene.panel_id}>
                  {String(scene.order + 1).padStart(2, '0')}
                  <span className="assembly-review-scene-title" title={scene.title}>
                    {scene.title}
                  </span>
                  {report && someBlank && blank ? (
                    <span className="assembly-review-empty-tag">
                      <span aria-hidden="true">{t('ws.assemble.review.blankTag')}</span>
                      <span className="sr-only">{t('ws.assemble.review.blankPositive')}</span>
                    </span>
                  ) : null}
                  {report && problems.length ? (
                    <>
                      <span className="assembly-review-count" aria-hidden="true">
                        {problems.length}
                      </span>
                      <span className="sr-only">
                        {t('ws.assemble.review.problemCount', { count: problems.length })}
                      </span>
                    </>
                  ) : null}
                </Tabs.Trigger>
              ))}
            </Tabs.List>
            <div className="assembly-review-arrows">
              <button
                type="button"
                className="ibtn"
                disabled={index === 0}
                aria-label={t('ws.assemble.review.prevScene')}
                title={t('ws.assemble.review.prevScene')}
                onClick={() => stepScene(index - 1)}
              >
                <Icon name="arrow" className="is-back" sm />
              </button>
              <button
                type="button"
                className="ibtn"
                disabled={index + 1 >= visible.length}
                aria-label={t('ws.assemble.review.nextScene')}
                title={t('ws.assemble.review.nextScene')}
                onClick={() => stepScene(index + 1)}
              >
                <Icon name="arrow" sm />
              </button>
            </div>
          </div>
          <ReviewDetail details={details} panelId={scene.panel_id}>
            <div key={scene.panel_id} ref={findings} className="assembly-review-findings">
              {report && problems.length > (current?.problems.length ?? 0) ? (
                <select
                  className="input assembly-review-jump"
                  aria-label={t('ws.assemble.review.jumpToProblem')}
                  value=""
                  onChange={(event) => {
                    const item = problems[Number(event.target.value)];
                    if (item && event.target.value) locate(item);
                  }}
                >
                  <option value="">{t('ws.assemble.review.jumpToProblem')}</option>
                  {problems.map((item, i) => (
                    <option key={i} value={i}>
                      {describe(item)}
                    </option>
                  ))}
                </select>
              ) : null}
              {report && current?.problems.length ? (
                <ul className="assembly-review-problems">
                  {current.problems.map((item) => (
                    <li key={item.index}>
                      <button type="button" className="btn ghost" onClick={() => locate(item)}>
                        {describe(item)}
                      </button>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
            {keys.length ? (
              <fieldset
                className="assembly-review-variables"
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) setEditing(undefined);
                }}
              >
                <legend>{t('ws.assemble.review.temporary')}</legend>
                <p className="help">{t('ws.assemble.review.temporaryHelp')}</p>
                {keys.map((key) => (
                  <div
                    key={key}
                    className="assembly-review-input"
                    onFocus={() => {
                      setEditing(key);
                      setSelectedId(scene.panel_id);
                    }}
                  >
                    <label>
                      <span>{`{${key}}`}</span>
                      <input
                        className="input"
                        aria-label={t('ws.assemble.review.variable', { name: key })}
                        value={variables[key] ?? ''}
                        placeholder={t('ws.assemble.review.variableHint')}
                        onChange={(e) => onVariables({ ...variables, [key]: e.target.value })}
                      />
                    </label>
                    {Object.hasOwn(variables, key) ? (
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={(event) => {
                          event.currentTarget.parentElement
                            ?.querySelector('input')
                            ?.focus({ preventScroll: true });
                          onVariables(
                            Object.fromEntries(
                              Object.entries(variables).filter(([k]) => k !== key),
                            ),
                          );
                        }}
                      >
                        {t('ws.assemble.review.remove')}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn ghost"
                        onClick={() => onVariables({ ...variables, [key]: '' })}
                      >
                        {t('ws.assemble.review.useEmpty')}
                      </button>
                    )}
                  </div>
                ))}
              </fieldset>
            ) : null}
            <article
              key={`result-${scene.panel_id}`}
              ref={result}
              className="assembly-review-result"
              aria-hidden={!report || undefined}
              aria-label={
                report ? t('ws.assemble.review.scene', { n: scene.order + 1 }) : undefined
              }
            >
              {report ? (
                <>
                  <div className="assembly-review-heading">
                    <h5>{scene.title}</h5>
                    <Link
                      to={workshopHref(`/workshop/story/${body.storyboard_id}`, kitId, {
                        frame: scene.panel_id,
                      })}
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t('ws.assemble.review.editFrameLabel', { n: scene.order + 1 })}
                      title={t('ws.assemble.review.editFrameLabel', { n: scene.order + 1 })}
                    >
                      {t('ws.assemble.review.editFrame')} <span aria-hidden="true">↗</span>
                    </Link>
                  </div>
                  <dl className="assembly-review-text">
                    <dt>{t('ws.assemble.review.positive')}</dt>
                    <dd>{current.blank ? t('ws.assemble.review.empty') : scene.positive}</dd>
                    <dt>{t('ws.assemble.review.negative')}</dt>
                    <dd>
                      {scene.negative.trim() ? scene.negative : t('ws.assemble.review.empty')}
                    </dd>
                    {scene.dialogues.map((line, i) => (
                      <div key={i}>
                        <dt>
                          {t('ws.assemble.review.dialogue', { n: i + 1 })} ·{' '}
                          {t(`lettering.${scene.lettering_mode}`)}
                        </dt>
                        <dd>{line || t('ws.assemble.review.empty')}</dd>
                      </div>
                    ))}
                  </dl>
                  {scene.variables.length ? (
                    <ul className="assembly-review-values">
                      {scene.variables.map((variable, i) => {
                        const highlighted = highlightedIndex === i;
                        return (
                          <li
                            key={`${variable.field}-${variable.key}-${i}`}
                            tabIndex={-1}
                            ref={highlighted ? target : undefined}
                            data-highlighted={highlighted || undefined}
                            data-problem={needsReview(variable) || undefined}
                            aria-label={`${fieldName(variable.field)} · {${variable.key}}`}
                          >
                            <code>{`{${variable.key}}`}</code>
                            <span>{variableDescription(variable)}</span>
                            {variable.value ? <q>{variable.value}</q> : null}
                            {variable.chain.length > 1 ? (
                              <small>{variable.chain.join(' → ')}</small>
                            ) : null}
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                </>
              ) : null}
            </article>
          </ReviewDetail>
        </Tabs.Root>
      ) : onlyProblems && report ? (
        <p className="assembly-review-detail assembly-review-no-problems">
          {t('ws.assemble.review.noProblemScenes')}
        </p>
      ) : null}
    </section>
  );
}
