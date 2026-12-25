import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Layers, RefreshCw, RotateCcw, Settings2 } from 'lucide-react';
import { usePatchSettings, useSettings } from '../../api/system';
import { useQueue, useQueueAction } from '../../api/workshop';
import type { QueueStatus } from '../../api/types';
import { QueryError } from '../../app/errors';
import { toast, toastError } from '../../components/toast';
import { Loading, Modal, NumberInput, Select } from '../../components/ui';
import { DEFAULTS, RetryFields, retryProblem, sharedRule } from '../settings/ChannelRetryPolicy';
import { settingsIntentBody, useSettingsDraft } from '../settings/settingsDraft';
import './QueueSettings.css';

export function QueueSettings({ queue }: { queue?: QueueStatus }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button
        ref={trigger}
        className="btn generation-settings-trigger"
        type="button"
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Settings2 size={16} />
        {t('config.retry.settings')}
      </button>
      {open && (
        <GenerationDialog
          queue={queue}
          close={() => setOpen(false)}
          restoreFocus={() => trigger.current?.focus()}
        />
      )}
    </>
  );
}

function GenerationDialog({
  queue: providedQueue,
  close,
  restoreFocus,
}: {
  queue?: QueueStatus;
  close: () => void;
  restoreFocus: () => void;
}) {
  const { t } = useTranslation();
  const settings = useSettings();
  const liveQueue = useQueue(!providedQueue);
  const queue = providedQueue ?? liveQueue.data;
  const patch = usePatchSettings();
  const queueAction = useQueueAction();
  const [saving, setSaving] = useState(false);
  const draft = useSettingsDraft(settings.data, saving);
  const [scope, setScope] = useState('');
  const [concurrency, setConcurrency] = useState<number | null | undefined>();
  const [partial, setPartial] = useState(false);
  const value = concurrency === undefined ? (queue?.concurrency ?? null) : concurrency;
  const changed = concurrency !== undefined && value !== (queue?.concurrency ?? null);
  const badConcurrency = value !== null && (!Number.isInteger(value) || value < 1 || value > 128);
  const view = draft.view;
  const local = view?.retry_count ?? 2;
  const badLocal = !Number.isInteger(local) || local < 0 || local > 10;
  const failureLimit = view?.generation_failure_limit ?? 3;
  const badLimit = !Number.isInteger(failureLimit) || failureLimit < 0 || failureLimit > 100;
  const channels = view?.image_channels ?? [];
  const selected = channels.find((c) => c.id === scope);
  const overrides = channels.filter((c) => c.retry_policy);
  const shared = sharedRule(view?.image_retry_policy, local);
  const invalid =
    badLimit || retryProblem(shared) || channels.some((c) => retryProblem(c.retry_policy));
  const dirty = draft.dirty || changed;
  const canSave =
    dirty && view && !saving && !badConcurrency && !badLocal && !invalid && (!changed || !!queue);
  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    let savedRules = false;
    try {
      if (draft.dirty) {
        const submitted = draft.intent;
        const saved = await patch.mutateAsync(settingsIntentBody(submitted));
        draft.saved(submitted, saved);
        savedRules = true;
      }
      if (changed) await queueAction.mutateAsync({ action: 'concurrency', value });
      toast(t('common.saved'));
      close();
    } catch (e) {
      if (savedRules) setPartial(true);
      toastError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal
      id="generation-settings"
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        restoreFocus();
      }}
      closeDisabled={saving}
      title={t('config.retry.settings')}
      footer={
        <>
          {partial ? (
            <span className="small warn-text" role="alert">
              {t('config.retry.partial')}
            </span>
          ) : invalid || badLocal || badConcurrency ? (
            <span className="small danger">{t('config.retry.check')}</span>
          ) : null}
          <button type="button" className="btn ghost" onClick={close} disabled={saving}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            onClick={() => void save()}
            disabled={!canSave}
          >
            {t(saving ? 'config.saving' : 'common.save')}
          </button>
        </>
      }
    >
      {settings.isError && <QueryError error={settings.error} onRetry={settings.refetch} />}
      {!providedQueue && liveQueue.isError && (
        <QueryError error={liveQueue.error} onRetry={liveQueue.refetch} />
      )}
      {!view && !settings.isError && <Loading />}
      {view && (
        <fieldset disabled={saving} className="generation-form">
          <section className="generation-section">
            <h3>
              <Layers size={16} />
              {t('config.retry.dispatch')}
            </h3>
            <label className="generation-pair">
              <span>
                {t('ws.queue.defaultConcurrency')}
                <small>
                  {t('config.retry.concurrencyHint', { n: queue?.auto_concurrency ?? 1 })}
                </small>
              </span>
              <input
                type="number"
                min={1}
                max={128}
                step={1}
                className="input"
                disabled={!queue}
                value={value ?? ''}
                aria-label={t('ws.queue.defaultConcurrencyLabel')}
                aria-invalid={badConcurrency}
                placeholder={queue ? t('ws.queue.auto', { n: queue.auto_concurrency }) : '—'}
                onChange={(event) =>
                  setConcurrency(event.target.value === '' ? null : event.target.valueAsNumber)
                }
              />
            </label>
            <label className="generation-pair">
              <span>
                {t('config.retry.localCount')}
                <small>{t('config.retry.localHint')}</small>
              </span>
              <NumberInput
                min={0}
                max={10}
                step={1}
                value={Number.isFinite(local) ? local : null}
                onChange={(n) => {
                  if (!view.image_retry_policy) draft.change(['image_retry_policy'], shared);
                  draft.change(['retry_count'], n ?? NaN);
                }}
              />
            </label>
            <label className="generation-pair">
              <span>
                {t('config.retry.failureLimit')}
                <small>{t('config.retry.failureHint')}</small>
              </span>
              <NumberInput
                min={0}
                max={100}
                step={1}
                value={Number.isFinite(failureLimit) ? failureLimit : null}
                onChange={(n) => draft.change(['generation_failure_limit'], n ?? NaN)}
              />
            </label>
            {badLimit && (
              <p role="alert" className="small danger">
                {t('config.retry.failureError')}
              </p>
            )}
            {badConcurrency && (
              <p role="alert" className="small danger">
                {t('ws.queue.concurrencyInvalid', { max: 128 })}
              </p>
            )}
            {badLocal && (
              <p role="alert" className="small danger">
                {t('settings.retryCountError')}
              </p>
            )}
          </section>
          <section className="generation-section">
            <div className="generation-heading">
              <h3>
                <RefreshCw size={16} />
                {t('config.retry.cloud')}
              </h3>
              <button
                type="button"
                className="btn ghost sm"
                onClick={() =>
                  selected
                    ? draft.change(['image_channels', selected.id, 'retry_policy'], null)
                    : draft.change(['image_retry_policy'], DEFAULTS)
                }
              >
                <RotateCcw size={13} />
                {t(selected ? 'config.retry.inherit' : 'config.retry.reset')}
              </button>
            </div>
            <p className="small muted">{t('config.retry.scopeHint')}</p>
            {channels.length > 0 && (
              <>
                <label className="generation-scope">
                  <span>{t('config.retry.scope')}</span>
                  <Select
                    value={selected?.id ?? ''}
                    onChange={setScope}
                    options={[
                      { value: '', label: t('config.retry.defaultScope') },
                      ...channels.map((c) => ({
                        value: c.id,
                        label:
                          (c.label || c.id) +
                          ' · ' +
                          t(
                            c.retry_policy
                              ? `config.retry.${c.retry_policy.mode}`
                              : 'config.retry.inherit',
                          ) +
                          (retryProblem(c.retry_policy) ? ' ⚠' : ''),
                      })),
                    ]}
                  />
                </label>
                {selected && !selected.retry_policy ? (
                  <p className="small muted">
                    {t('config.retry.inherit')} · {t(`config.retry.${shared.mode}`)}
                    {shared.mode !== 'off' &&
                      ' · ' + t('config.retry.limit', { times: shared.max_retries })}
                  </p>
                ) : !selected && overrides.length ? (
                  <div className="generation-exceptions">
                    <span>{t('config.retry.exceptions', { count: overrides.length })}</span>
                    <button
                      type="button"
                      className="btn ghost sm"
                      onClick={() =>
                        overrides.forEach((c) =>
                          draft.change(['image_channels', c.id, 'retry_policy'], null),
                        )
                      }
                    >
                      {t('config.retry.followAll')}
                    </button>
                  </div>
                ) : null}
              </>
            )}
            <RetryFields
              key={selected?.id ?? ''}
              expanded
              global={!selected}
              sharedPolicy={shared}
              value={selected ? selected.retry_policy : shared}
              sharedRetries={local}
              onChange={(rule) =>
                draft.change(
                  selected
                    ? ['image_channels', selected.id, 'retry_policy']
                    : ['image_retry_policy'],
                  rule,
                )
              }
            />
          </section>
        </fieldset>
      )}
    </Modal>
  );
}
