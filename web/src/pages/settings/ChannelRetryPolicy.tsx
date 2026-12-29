import { Plus, RotateCcw, X } from 'lucide-react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RetryPolicy } from '../../api/types';
import { Field, Select, Switch, TextInput } from '../../components/ui';
import { Advanced } from './ConfigurationParts';
import './ChannelRetryPolicy.css';

const TRANSIENT = [
  'timeout',
  'network_error',
  'rate_limited',
  'server_error',
  'stream_ended',
  'empty_response',
];
const ERRORS = [
  ...TRANSIENT,
  'invalid_tool_arguments',
  'invalid_response',
  'quota_exhausted',
  'invalid_request',
  'auth_error',
  'content_filter',
];
export const DEFAULTS: RetryPolicy = {
  mode: 'transient',
  max_retries: 2,
  codes: [
    'network_error',
    'stream_ended',
    'empty_response',
    '408',
    '425',
    '429',
    '502',
    '503',
    '504',
    '529',
  ],
  initial_delay_ms: 1000,
  max_delay_ms: 30000,
  backoff_multiplier: 2,
  retry_keywords: [],
  stop_keywords: [],
  jitter: 0.1,
  retry_uncertain: false,
};

const DELAY = { min: 100, max: 300000, step: 1 } as const;
const NUMBERS = {
  max_retries: { label: 'attempts', min: 1, max: 10, step: 1 },
  initial_delay_ms: { label: 'initialDelay', ...DELAY },
  backoff_multiplier: { label: 'multiplier', min: 1, max: 10, step: 'any' },
  max_delay_ms: { label: 'maxDelay', ...DELAY },
  jitter: { label: 'jitter', min: 0, max: 1, step: 'any' },
} as const;
type RetryNumber = keyof typeof NUMBERS;
export type RetryIssue = {
  field: RetryNumber | 'codes';
  message:
    | 'invalidCount'
    | 'noCodes'
    | 'invalidMultiplier'
    | 'invalidDelay'
    | 'delayOrder'
    | 'invalidJitter';
};

const retryNumber = (value: RetryPolicy, key: RetryNumber) =>
  key === 'backoff_multiplier' ? (value.backoff_multiplier ?? 2) : value[key];

export function retryIssue(value?: RetryPolicy | null): RetryIssue | null {
  if (!value || value.mode === 'off') return null;
  const valid = (key: RetryNumber) => {
    const n = retryNumber(value, key);
    const { min, max, step } = NUMBERS[key];
    return (step === 'any' ? Number.isFinite(n) : Number.isInteger(n)) && n >= min && n <= max;
  };
  if (!valid('max_retries')) return { field: 'max_retries', message: 'invalidCount' };
  if (value.mode === 'custom' && !value.codes.length && !value.retry_keywords?.length)
    return { field: 'codes', message: 'noCodes' };
  if (!valid('backoff_multiplier'))
    return { field: 'backoff_multiplier', message: 'invalidMultiplier' };
  if (!valid('initial_delay_ms')) return { field: 'initial_delay_ms', message: 'invalidDelay' };
  if (!valid('max_delay_ms')) return { field: 'max_delay_ms', message: 'invalidDelay' };
  if (value.initial_delay_ms > value.max_delay_ms)
    return { field: 'max_delay_ms', message: 'delayOrder' };
  if (!valid('jitter')) return { field: 'jitter', message: 'invalidJitter' };
  return null;
}

export function retryProblem(value?: RetryPolicy | null) {
  return retryIssue(value)?.message;
}

function invalidField(errorId?: string) {
  return errorId
    ? { 'aria-invalid': true, 'aria-describedby': errorId, 'data-retry-error': '' }
    : undefined;
}

type Props = {
  value?: RetryPolicy | null;
  sharedRetries: number;
  sharedPolicy?: RetryPolicy | null;
  onChange: (value: RetryPolicy | null) => void;
};

export function sharedRule(policy: RetryPolicy | null | undefined, count: number): RetryPolicy {
  return (
    policy ?? {
      ...DEFAULTS,
      mode: count ? 'transient' : 'off',
      max_retries: count || DEFAULTS.max_retries,
    }
  );
}

export function ChannelRetryPolicy(props: Props & { problem: RetryIssue | null }) {
  const { value, sharedRetries, sharedPolicy, problem } = props;
  const { t } = useTranslation();
  const actual = value ?? sharedRule(sharedPolicy, sharedRetries);
  const count = actual.mode === 'off' ? 0 : actual.max_retries;
  const summary = problem
    ? t('config.retry.invalid')
    : [
        !value && t('config.retry.inherit'),
        t(`config.retry.${actual.mode}`),
        count > 0 && t('config.retry.limit', { times: count }),
        count > 0 && actual.retry_uncertain && t('config.retry.uncertain'),
      ]
        .filter(Boolean)
        .join(' · ');
  return (
    <Advanced title={t('config.retry.title')} hint={summary}>
      <RetryFields {...props} />
    </Advanced>
  );
}

export function RetryFields({
  value,
  sharedRetries,
  sharedPolicy,
  onChange,
  global = false,
  expanded = false,
  problem = retryIssue(value),
}: Props & { global?: boolean; expanded?: boolean; problem?: RetryIssue | null }) {
  const { t } = useTranslation();
  const errorId = useId();
  const mode = value?.mode ?? 'inherit';
  const active = value && mode !== 'off';
  const inherited = sharedRule(sharedPolicy, sharedRetries);
  const base = value ?? inherited;
  const set = (change: Partial<RetryPolicy>) => onChange({ ...base, ...change });
  const modes = ['off', 'transient', 'custom', 'all'] as const;
  const notice = problem ? (
    <p
      id={errorId}
      className={problem.field === 'codes' ? 'notice error' : 'small danger'}
      role="alert"
    >
      {t(`config.retry.${problem.message}`)}
    </p>
  ) : null;
  const numberField = (key: RetryNumber) => {
    const { label, ...limits } = NUMBERS[key];
    const n = retryNumber(base, key);
    return (
      <div className="retry-number">
        <Field
          label={t(`config.retry.${label}`)}
          hint={key === 'max_retries' ? t('config.retry.attemptsHint') : undefined}
        >
          <input
            className="input"
            type="number"
            {...limits}
            {...invalidField(problem?.field === key ? errorId : undefined)}
            value={Number.isFinite(n) ? n : ''}
            onChange={(e) => set({ [key]: e.target.valueAsNumber })}
          />
        </Field>
        {problem?.field === key && notice}
      </div>
    );
  };
  const backoffProblem = problem && problem.field !== 'max_retries' && problem.field !== 'codes';
  const backoff = active ? (
    <>
      <div className="retry-delays">
        {numberField('initial_delay_ms')}
        {numberField('backoff_multiplier')}
        {numberField('max_delay_ms')}
        {numberField('jitter')}
      </div>
      <p className="small muted">{t('config.retry.backoffHint')}</p>
    </>
  ) : null;
  return (
    <div className="retry-fields">
      <div className="retry-mode">
        <Field label={t('config.retry.mode')}>
          <Select
            value={mode}
            options={(global ? modes : ['inherit' as const, ...modes]).map((option) => ({
              value: option,
              label: t(`config.retry.${option}`),
            }))}
            onChange={(next) => {
              if (next === 'inherit') onChange(null);
              else if (next === 'off')
                onChange({ ...(problem ? DEFAULTS : base), mode: next, retry_uncertain: false });
              else if (next === 'custom' && !base.codes.length && !base.retry_keywords?.length)
                set({ mode: next, codes: DEFAULTS.codes });
              else set({ mode: next });
            }}
          />
        </Field>
        {active ? numberField('max_retries') : null}
      </div>
      {active ? (
        <>
          {problem?.field === 'codes' && notice}
          {mode === 'custom' ? (
            <>
              <RetryCodes
                codes={value.codes}
                errorId={problem?.field === 'codes' ? errorId : undefined}
                onChange={(codes) => set({ codes })}
              />
              <Keywords
                kind="retry_keywords"
                value={value.retry_keywords ?? []}
                onChange={(retry_keywords) => set({ retry_keywords })}
              />
              <Keywords
                kind="stop_keywords"
                value={value.stop_keywords ?? []}
                onChange={(stop_keywords) => set({ stop_keywords })}
              />
            </>
          ) : (
            <p className="small muted">
              {t(mode === 'all' ? 'config.retry.allHint' : 'config.retry.transientHint')}
            </p>
          )}
          <div className="retry-uncertain">
            <Switch
              label={t('config.retry.uncertain')}
              checked={value.retry_uncertain}
              onChange={(retry_uncertain) => set({ retry_uncertain })}
            />
            <p className={`small ${value.retry_uncertain ? 'warn-text' : 'muted'}`}>
              {t('config.retry.risk')}
            </p>
          </div>
          {expanded ? (
            backoff
          ) : (
            <Advanced
              title={t('config.retry.backoff')}
              hint={
                backoffProblem
                  ? t('config.retry.invalid')
                  : t('config.retry.interval', {
                      start: value.initial_delay_ms,
                      max: value.max_delay_ms,
                      percent: Number((value.jitter * 100).toFixed(4)),
                    })
              }
            >
              {backoff}
            </Advanced>
          )}
        </>
      ) : null}
    </div>
  );
}

function RetryCodes({
  codes,
  errorId,
  onChange,
}: {
  codes: string[];
  errorId?: string;
  onChange: (codes: string[]) => void;
}) {
  const { t } = useTranslation();
  const extra = codes.filter((current) => !ERRORS.includes(current));
  return (
    <section className="retry-match">
      <div className="retry-match-title">
        <strong>{t('config.retry.conditions')}</strong>
        <button type="button" className="btn ghost sm" onClick={() => onChange(DEFAULTS.codes)}>
          <RotateCcw size={13} /> {t('config.retry.reset')}
        </button>
      </div>
      <p className="small muted">{t('config.retry.excluded')}</p>
      <div className="retry-options">
        {ERRORS.map((item, index) => (
          <label key={item}>
            <input
              type="checkbox"
              {...invalidField(index === 0 ? errorId : undefined)}
              checked={codes.includes(item)}
              disabled={codes.length >= 32 && !codes.includes(item)}
              onChange={(e) =>
                onChange(e.target.checked ? [...codes, item] : codes.filter((v) => v !== item))
              }
            />
            {t(`config.retry.codes.${item}`)}
          </label>
        ))}
      </div>
      <RulesList
        codes
        label={t('config.retry.additional')}
        values={extra}
        total={codes.length}
        onRemove={(code) => onChange(codes.filter((v) => v !== code))}
        onAdd={(code) => onChange([...codes, code])}
      />
    </section>
  );
}

const SUGGESTIONS = {
  retry_keywords: [
    '稍后',
    '繁忙',
    '限流',
    'rate limit',
    'too many requests',
    'overloaded',
    'try again',
    'timeout',
  ],
  stop_keywords: [
    '余额不足',
    '额度',
    '欠费',
    '未实名',
    'insufficient',
    'quota',
    'invalid api key',
    'unauthorized',
    'permission',
  ],
};

function Keywords({
  kind,
  value,
  onChange,
}: {
  kind: keyof typeof SUGGESTIONS;
  value: string[];
  onChange: (words: string[]) => void;
}) {
  const { t } = useTranslation();
  const label = t(`config.retry.${kind}`);
  return (
    <section className="retry-match">
      <div className="retry-match-title">
        <strong>{label}</strong>
        <button
          type="button"
          className="btn ghost sm"
          disabled={value.length >= 32}
          onClick={() => {
            const chosen = new Set(value.map((word) => word.toLowerCase()));
            onChange(
              [...value, ...SUGGESTIONS[kind].filter((word) => !chosen.has(word))].slice(0, 32),
            );
          }}
        >
          {t('config.retry.suggest')}
        </button>
      </div>
      <RulesList
        label={label}
        values={value}
        total={value.length}
        onRemove={(word) => onChange(value.filter((v) => v !== word))}
        onAdd={(word) => onChange([...value, word])}
      />
    </section>
  );
}

function RulesList({
  codes = false,
  label,
  values,
  total,
  onAdd,
  onRemove,
}: {
  codes?: boolean;
  label: string;
  values: string[];
  total: number;
  onAdd: (value: string) => void;
  onRemove: (value: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const item = codes ? draft.trim().toLowerCase() : draft.trim();
  const error = !item
    ? ''
    : total >= 32
      ? t('config.retry.full')
      : codes && !/^[a-z0-9_.-]{1,64}$/.test(item)
        ? t('config.retry.badCode')
        : [...item].length > 64
          ? t('config.retry.badWord')
          : (codes && ERRORS.includes(item)) ||
              values.some((v) => v.toLowerCase() === item.toLowerCase())
            ? t('config.retry.duplicate')
            : '';
  const add = () => {
    if (!item || error) return;
    onAdd(item);
    setDraft('');
  };
  return (
    <div className="retry-list" role="group" aria-label={label}>
      {values.length ? (
        <div className="retry-extra">
          {values.map((value) => (
            <span key={value} className="chip">
              <span>{value}</span>
              <button
                type="button"
                onClick={() => onRemove(value)}
                aria-label={t('config.retry.remove', { code: value })}
              >
                <X size={13} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      <div className="retry-add">
        <TextInput
          value={draft}
          aria-label={label}
          placeholder={t(codes ? 'config.retry.example' : 'config.retry.wordHint')}
          aria-invalid={!!error}
          autoComplete="off"
          onChange={setDraft}
          onEnter={add}
          onBlur={add}
        />
        <button type="button" className="btn" disabled={!item || !!error} onClick={add}>
          <Plus size={15} />
          {t('config.retry.add')}
        </button>
      </div>
      {error ? (
        <p className="small danger" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
