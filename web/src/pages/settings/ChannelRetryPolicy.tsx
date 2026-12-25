import { Plus, RotateCcw, X } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { RetryPolicy } from '../../api/types';
import { Field, NumberInput, Select, Switch, TextInput } from '../../components/ui';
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

const validDelay = (ms: number) => Number.isInteger(ms) && ms >= 100 && ms <= 300000;

export function retryProblem(value?: RetryPolicy | null) {
  if (!value || value.mode === 'off') return;
  const { max_retries, initial_delay_ms, max_delay_ms, jitter } = value;
  if (!Number.isInteger(max_retries) || max_retries < 1 || max_retries > 10) return 'invalidCount';
  if (value.mode === 'custom' && !value.codes.length && !value.retry_keywords?.length)
    return 'noCodes';
  const multiplier = value.backoff_multiplier ?? 2;
  if (!Number.isFinite(multiplier) || multiplier < 1 || multiplier > 10) return 'invalidMultiplier';
  if (!validDelay(initial_delay_ms) || !validDelay(max_delay_ms) || initial_delay_ms > max_delay_ms)
    return 'invalidDelay';
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) return 'invalidJitter';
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

export function ChannelRetryPolicy(props: Props) {
  const { value, sharedRetries, sharedPolicy } = props;
  const { t } = useTranslation();
  const actual = value ?? sharedRule(sharedPolicy, sharedRetries);
  const count = actual.mode === 'off' ? 0 : actual.max_retries;
  const problem = retryProblem(value);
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
}: Props & { global?: boolean; expanded?: boolean }) {
  const { t } = useTranslation();
  const mode = value?.mode ?? 'inherit';
  const active = value && mode !== 'off';
  const problem = retryProblem(value);
  const inherited = sharedRule(sharedPolicy, sharedRetries);
  const base = value ?? inherited;
  const set = (change: Partial<RetryPolicy>) => onChange({ ...base, ...change });
  const modes = ['off', 'transient', 'custom', 'all'] as const;
  const backoff = active ? (
    <>
      <div className="retry-delays">
        {(['initial_delay_ms', 'backoff_multiplier', 'max_delay_ms', 'jitter'] as const).map(
          (key) => {
            const multiplier = key === 'backoff_multiplier';
            const jitter = key === 'jitter';
            const n = value[key] ?? 2;
            return (
              <Field
                key={key}
                label={t(
                  `config.retry.${({ initial_delay_ms: 'initialDelay', max_delay_ms: 'maxDelay', jitter: 'jitter', backoff_multiplier: 'multiplier' } as const)[key]}`,
                )}
              >
                <input
                  className="input"
                  type="number"
                  min={multiplier ? 1 : jitter ? 0 : 100}
                  max={multiplier ? 10 : jitter ? 1 : 300000}
                  step={multiplier || jitter ? 'any' : 1}
                  value={Number.isFinite(n) ? n : ''}
                  onChange={(e) => set({ [key]: e.target.valueAsNumber })}
                />
              </Field>
            );
          },
        )}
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
        {active ? (
          <Field label={t('config.retry.attempts')} hint={t('config.retry.attemptsHint')}>
            <NumberInput
              value={Number.isFinite(value.max_retries) ? value.max_retries : null}
              min={1}
              max={10}
              step={1}
              onChange={(n) => set({ max_retries: n ?? NaN })}
            />
          </Field>
        ) : null}
      </div>
      {active ? (
        <>
          {mode === 'custom' ? (
            <>
              <RetryCodes codes={value.codes} onChange={(codes) => set({ codes })} />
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
                problem === 'invalidDelay' || problem === 'invalidJitter'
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
          {problem ? (
            <p className="notice error" role="alert">
              {t(`config.retry.${problem}`)}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function RetryCodes({ codes, onChange }: { codes: string[]; onChange: (codes: string[]) => void }) {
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
        {ERRORS.map((item) => (
          <label key={item}>
            <input
              type="checkbox"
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
