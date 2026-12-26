import { useId } from 'react';
import { Plus, RotateCcw, X } from 'lucide-react';
import { defaultGeneration, type AssistGeneration, type AssistMessage } from './api';
import { Switch } from './ui';
import { useAssistText, type AssistText } from './strings';
import './generation.css';

function integer(n: number, min: number, max: number) {
  return Number.isInteger(n) && n >= min && n <= max;
}

export function validGeneration(g: AssistGeneration, code: string) {
  return (
    (g.history_turns === null || integer(g.history_turns, 0, 100)) &&
    integer(g.max_calls, 1, 12) &&
    integer(g.retries, 0, 5) &&
    integer(g.retry_delay_seconds, 1, 60) &&
    (!g.retries || g.max_calls >= 2) &&
    !code.trim() &&
    g.retry_statuses.length > 0
  );
}

export function sameGeneration(a: AssistGeneration, b: AssistGeneration) {
  return (
    a.history_turns === b.history_turns &&
    a.history_images === b.history_images &&
    a.max_calls === b.max_calls &&
    a.retries === b.retries &&
    a.retry_delay_seconds === b.retry_delay_seconds &&
    Array.isArray(a.retry_statuses) &&
    a.retry_statuses.length === b.retry_statuses.length &&
    a.retry_statuses.every((n, i) => n === b.retry_statuses[i])
  );
}

export function historySummary(text: AssistText, g: AssistGeneration, messages: AssistMessage[]) {
  const turns = messages.filter((m) => m.role === 'user');
  const selected =
    g.history_turns === null ? turns : g.history_turns > 0 ? turns.slice(-g.history_turns) : [];
  const photos = g.history_images
    ? selected.reduce((count, m) => count + (m.attachment_ids?.length ?? 0), 0)
    : 0;
  return selected.length
    ? text(selected.length === 1 ? 'oneTurnSummary' : 'historySummary')
        .replace('{n}', String(selected.length))
        .replace('{photos}', String(photos))
    : text('shortHistory');
}
export function retrySummary(text: AssistText, g: AssistGeneration) {
  const max = Math.min(g.max_calls - 1, g.retries);
  return max
    ? text(max === 1 ? 'oneTry' : 'tries').replace('{n}', String(max))
    : text('retriesOff');
}

function Limit({
  label,
  hint,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  hint?: string;
  value: number;
  min: number;
  max: number;
  onChange: (n: number) => void;
}) {
  const text = useAssistText();
  const id = useId();
  const invalid = !integer(value, min, max);
  return (
    <label className="assist-preference-row assist-limit">
      <span>
        {label}{' '}
        <span className="assist-range">
          {min}–{max}
        </span>
        {hint ? <small>{hint}</small> : null}
        {invalid ? (
          <small className="assist-error" id={id} role="alert">
            {text('numberRange').replace('{a}', String(min)).replace('{b}', String(max))}
          </small>
        ) : null}
      </span>
      <input
        className="input"
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        aria-label={label}
        aria-invalid={invalid}
        aria-describedby={invalid ? id : undefined}
        value={Number.isNaN(value) ? '' : value}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
    </label>
  );
}

export function GenerationSettings({
  value: g,
  onChange,
  code,
  setCode,
  messages,
}: {
  value: AssistGeneration;
  onChange: (value: AssistGeneration) => void;
  code: string;
  setCode: (v: string) => void;
  messages?: AssistMessage[];
}) {
  const text = useAssistText();
  const patch = (changes: Partial<AssistGeneration>) => onChange({ ...g, ...changes });
  const group = useId();
  const recent = g.history_turns !== null && g.history_turns !== 0;
  const enabled = g.retries !== 0;
  const number = Number(code);
  const validCode = /^[45]\d{2}$/.test(code.trim());
  const conflict = g.retry_statuses.includes(number);
  const add = () => {
    if (!validCode || conflict) return;
    patch({ retry_statuses: [...g.retry_statuses, number].sort((a, b) => a - b) });
    setCode('');
  };
  const schedule =
    integer(g.retries, 1, 5) && integer(g.retry_delay_seconds, 1, 60) && integer(g.max_calls, 2, 12)
      ? Array.from({ length: Math.min(g.max_calls - 1, g.retries) }, (_, i) =>
          Math.min(60, g.retry_delay_seconds * 2 ** i),
        ).join(' → ')
      : '';
  const codesDefault =
    g.retry_statuses.length === 2 &&
    defaultGeneration.retry_statuses.every((n) => g.retry_statuses.includes(n));
  return (
    <div className="assist-preferences assist-generation">
      <section>
        <h3>{text('historyRange')}</h3>
        <div className="assist-preference-row" role="radiogroup" aria-label={text('historyChoice')}>
          <span>{text('historyChoice')}</span>
          <div className="assist-choice">
            {(['allHistory', 'recentHistory', 'currentOnly'] as const).map((name, i) => (
              <label key={name}>
                <input
                  type="radio"
                  className="sr-only"
                  name={group}
                  checked={[g.history_turns === null, recent, g.history_turns === 0][i]}
                  onChange={() => patch({ history_turns: [null, 4, 0][i] })}
                />
                <span>{text(name)}</span>
              </label>
            ))}
          </div>
        </div>
        {recent ? (
          <Limit
            label={text('priorTurns')}
            value={g.history_turns!}
            min={1}
            max={100}
            onChange={(n) => patch({ history_turns: n === 0 ? NaN : n })}
          />
        ) : null}
        {g.history_turns !== 0 ? (
          <Switch
            label={
              <>
                {text('historyImages')}
                <small>{text('imagesHint')}</small>
              </>
            }
            checked={g.history_images}
            onChange={(history_images) => patch({ history_images })}
          />
        ) : null}
        <div className="assist-generation-preview">
          {messages && (g.history_turns === null || integer(g.history_turns, 0, 100)) ? (
            <b>
              {text('nextMessage')} · {historySummary(text, g, messages)}
            </b>
          ) : null}
          <small>{text('historyHint')}</small>
        </div>
      </section>
      <section>
        <h3>{text('modelBudget')}</h3>
        <Limit
          label={text('maxCalls')}
          hint={text('maxCallHint')}
          value={g.max_calls}
          min={1}
          max={12}
          onChange={(max_calls) => patch({ max_calls })}
        />
        <Switch
          checked={enabled}
          onChange={(checked) => {
            if (!checked) setCode('');
            patch({
              retries: checked ? 2 : 0,
              ...(!checked && !integer(g.retry_delay_seconds, 1, 60)
                ? { retry_delay_seconds: 2 }
                : {}),
              ...(!checked && !g.retry_statuses.length
                ? { retry_statuses: defaultGeneration.retry_statuses }
                : {}),
            });
          }}
          label={
            <>
              {text('retryModel')}
              <small>{text('onlyStatus')}</small>
            </>
          }
        />
        {enabled ? (
          <>
            {g.max_calls === 1 ? (
              <div role="alert" className="assist-error">
                {text('budgetConflict')}
              </div>
            ) : null}
            <div className="assist-retry-limits">
              <Limit
                label={text('retryCount')}
                value={g.retries}
                min={1}
                max={5}
                onChange={(n) => patch({ retries: n === 0 ? NaN : n })}
              />
              <Limit
                label={text('firstDelay')}
                value={g.retry_delay_seconds}
                min={1}
                max={60}
                onChange={(retry_delay_seconds) => patch({ retry_delay_seconds })}
              />
            </div>
            {schedule ? (
              <small className="assist-schedule">
                {text('schedule').replace('{values}', schedule)}
              </small>
            ) : null}
            <div className="assist-status-codes">
              <div className="assist-code-title">
                <strong>{text('retryCodes')}</strong>
                <button
                  className="btn ghost sm"
                  type="button"
                  disabled={codesDefault && !code}
                  onClick={() => {
                    patch({ retry_statuses: defaultGeneration.retry_statuses });
                    setCode('');
                  }}
                >
                  {text('resetCodes')}
                </button>
              </div>
              <div className="assist-code-items">
                {g.retry_statuses.map((status) => (
                  <button
                    type="button"
                    className="btn sm"
                    key={status}
                    aria-label={text('retryRemove') + ' ' + status}
                    onClick={() =>
                      patch({ retry_statuses: g.retry_statuses.filter((n) => n !== status) })
                    }
                  >
                    {status}
                    <X size={13} />
                  </button>
                ))}
                <div className="assist-code-add">
                  <input
                    className="input"
                    type="text"
                    inputMode="numeric"
                    aria-label={text('retryAdd')}
                    placeholder="HTTP"
                    value={code}
                    aria-invalid={!!code && (!validCode || conflict)}
                    onChange={(e) => setCode(e.currentTarget.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        add();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!validCode || conflict}
                    onClick={add}
                  >
                    <Plus size={14} />
                    {text('addCode')}
                  </button>
                </div>
              </div>
              {code.trim() ? (
                <small
                  className={!validCode || conflict ? 'assist-error' : undefined}
                  role="status"
                >
                  {text(!validCode ? 'codeRange' : conflict ? 'codeExists' : 'finishCode')}
                </small>
              ) : !g.retry_statuses.length ? (
                <small className="assist-error" role="alert">
                  {text('needCode')}
                </small>
              ) : null}
            </div>
          </>
        ) : null}
      </section>
      <div className="assist-preference-reset">
        <button
          className="btn ghost sm"
          type="button"
          disabled={sameGeneration(g, defaultGeneration) && !code}
          onClick={() => {
            onChange(defaultGeneration);
            setCode('');
          }}
        >
          <RotateCcw size={14} />
          {text('resetGeneration')}
        </button>
      </div>
    </div>
  );
}
