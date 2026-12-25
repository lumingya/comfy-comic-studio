import { X } from 'lucide-react';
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
];
const DEFAULTS: RetryPolicy = {
  mode: 'transient',
  max_retries: 2,
  codes: TRANSIENT,
  initial_delay_ms: 1000,
  max_delay_ms: 30000,
  jitter: 0.1,
  retry_uncertain: false,
};

const validDelay = (ms: number) => Number.isInteger(ms) && ms >= 100 && ms <= 300000;

export function retryProblem(value?: RetryPolicy | null) {
  if (!value || value.mode === 'off') return;
  const { max_retries, initial_delay_ms, max_delay_ms, jitter } = value;
  if (!Number.isInteger(max_retries) || max_retries < 1 || max_retries > 10) return 'invalidCount';
  if (value.mode === 'custom' && !value.codes.length) return 'noCodes';
  if (!validDelay(initial_delay_ms) || !validDelay(max_delay_ms) || initial_delay_ms > max_delay_ms)
    return 'invalidDelay';
  if (!Number.isFinite(jitter) || jitter < 0 || jitter > 1) return 'invalidJitter';
}

type Props = {
  value?: RetryPolicy | null;
  sharedRetries: number;
  onChange: (value: RetryPolicy | null) => void;
};

export function ChannelRetryPolicy({ value, sharedRetries, onChange }: Props) {
  const { t } = useTranslation();
  const mode = value?.mode ?? 'inherit';
  const active = value && mode !== 'off';
  const count = value ? (active ? value.max_retries : 0) : sharedRetries;
  const problem = retryProblem(value);
  const summary = problem
    ? t('config.retry.invalid')
    : [
        !value && t('config.retry.inherit'),
        count ? t(`config.retry.${value?.mode ?? 'transient'}`) : t('config.retry.off'),
        count > 0 && t('config.retry.limit', { times: count }),
        active && value.retry_uncertain && t('config.retry.uncertain'),
      ]
        .filter(Boolean)
        .join(' · ');
  const set = (change: Partial<RetryPolicy>) => onChange({ ...(value ?? DEFAULTS), ...change });

  return (
    <Advanced title={t('config.retry.title')} hint={summary}>
      <div className="grid-2">
        <Field label={t('config.retry.mode')}>
          <Select
            value={mode}
            options={(['inherit', 'off', 'transient', 'custom'] as const).map((option) => ({
              value: option,
              label: t(`config.retry.${option}`),
            }))}
            onChange={(next) => {
              if (next === 'inherit') onChange(null);
              else if (next === 'off') onChange({ ...DEFAULTS, mode: next });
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
            <RetryCodes codes={value.codes} onChange={(codes) => set({ codes })} />
          ) : (
            <p className="small muted">
              {TRANSIENT.map((code) => t(`config.retry.codes.${code}`)).join(' · ')}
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
            <div className="retry-delays">
              {(['initial_delay_ms', 'max_delay_ms'] as const).map((key) => (
                <Field
                  key={key}
                  label={
                    key === 'initial_delay_ms'
                      ? t('config.retry.initialDelay')
                      : t('config.retry.maxDelay')
                  }
                >
                  <NumberInput
                    min={100}
                    max={300000}
                    step={1}
                    value={Number.isFinite(value[key]) ? value[key] : null}
                    onChange={(n) => set({ [key]: n ?? NaN })}
                  />
                </Field>
              ))}
              <Field label={t('config.retry.jitter')}>
                <input
                  type="number"
                  className="input"
                  min={0}
                  max={1}
                  step="any"
                  value={Number.isFinite(value.jitter) ? value.jitter : ''}
                  onChange={(e) => set({ jitter: e.target.valueAsNumber })}
                />
              </Field>
            </div>
            <p className="small muted">{t('config.retry.backoffHint')}</p>
          </Advanced>
          {problem ? (
            <p className="notice error" role="alert">
              {t(`config.retry.${problem}`)}
            </p>
          ) : null}
        </>
      ) : null}
    </Advanced>
  );
}

function RetryCodes({ codes, onChange }: { codes: string[]; onChange: (codes: string[]) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const code = draft.trim().toLowerCase();
  const extra = codes.filter((current) => !ERRORS.includes(current));
  const full = codes.length >= 32;
  const error = full
    ? t('config.retry.full')
    : !code
      ? ''
      : !/^[a-z0-9_.-]{1,64}$/.test(code)
        ? t('config.retry.badCode')
        : codes.includes(code)
          ? t('config.retry.duplicate')
          : '';
  const add = () => {
    if (!code || error) return;
    onChange([...codes, code]);
    setDraft('');
  };
  const remove = (target: string) => onChange(codes.filter((item) => item !== target));
  return (
    <fieldset className="retry-codes">
      <legend>{t('config.retry.conditions')}</legend>
      <p className="small muted">{t('config.retry.excluded')}</p>
      <div className="retry-options">
        {ERRORS.map((item) => (
          <label key={item}>
            <input
              type="checkbox"
              checked={codes.includes(item)}
              disabled={full && !codes.includes(item)}
              onChange={(e) => (e.target.checked ? onChange([...codes, item]) : remove(item))}
            />
            {t(`config.retry.codes.${item}`)}
          </label>
        ))}
      </div>
      <div className="retry-add">
        <TextInput
          value={draft}
          aria-label={t('config.retry.additional')}
          placeholder={t('config.retry.example')}
          aria-invalid={!!error}
          autoComplete="off"
          onChange={setDraft}
          onEnter={add}
        />
        <button type="button" className="btn" disabled={!code || !!error} onClick={add}>
          {t('config.retry.add')}
        </button>
      </div>
      {error ? (
        <p className="small danger" role="alert">
          {error}
        </p>
      ) : null}
      {extra.length ? (
        <div className="retry-extra">
          {extra.map((item) => (
            <span key={item} className="chip">
              <span>{item}</span>
              <button
                type="button"
                onClick={() => remove(item)}
                aria-label={t('config.retry.remove', { code: item })}
              >
                <X size={13} aria-hidden />
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </fieldset>
  );
}
