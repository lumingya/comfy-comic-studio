import { useTranslation } from 'react-i18next';
import { usePatchSettings, useSettings } from '../../api/system';
import type { AppSettings } from '../../api/types';
import { QueryError } from '../../app/errors';
import { toast, toastError } from '../../components/toast';
import { Field, Loading, NumberInput, TagInput, TextInput } from '../../components/ui';
import {
  Advanced,
  ConfigurationGuard,
  ConfigurationSaveBar,
  SecretInput,
  validHttpUrl,
} from './ConfigurationParts';
import { ModelCatalog } from './ModelCatalog';
import { settingsIntentBody, useSettingsDraft } from './settingsDraft';

export function GeneralSection() {
  const { t } = useTranslation();
  const settings = useSettings();
  const patch = usePatchSettings();
  const draft = useSettingsDraft(settings.data, patch.isPending);
  if (settings.isError) return <QueryError error={settings.error} onRetry={settings.refetch} />;
  if (!settings.data) return <Loading />;
  const d = draft.view!;
  const llm = (change: Partial<AppSettings['llm']>) =>
    Object.entries(change).forEach(([key, value]) => draft.change(['llm', key], value));
  const dirty = draft.dirty;
  const invalidUrl = !validHttpUrl(d.llm.base_url);
  const retryCount = d.retry_count ?? 2;
  const invalidCount = !Number.isInteger(retryCount) || retryCount < 0 || retryCount > 10;
  const invalid = invalidUrl || invalidCount;
  const modelRequest = { kind: 'openai', base_url: d.llm.base_url, api_key: d.llm.api_key };
  return (
    <form
      className="config-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (invalid || patch.isPending) return;
        const submitted = draft.intent;
        patch.mutate(settingsIntentBody(submitted), {
          onSuccess: (saved) => {
            draft.saved(submitted, saved);
            toast(t('common.saved'));
          },
          onError: toastError,
        });
      }}
    >
      <ConfigurationGuard dirty={dirty} />
      <fieldset>
        <div className="config-section-head">
          <div>
            <h2>{t('settings.imageModels')}</h2>
          </div>
        </div>
        <div className="grid-2">
          <Field label={t('settings.baseUrl')} hint={t('config.general.addressHint')}>
            <TextInput
              mono
              type="url"
              value={d.llm.base_url}
              onChange={(base_url) => llm({ base_url })}
              placeholder="https://…/v1"
            />
          </Field>
          <Field
            label={t('settings.apiKey')}
            hint={d.llm.api_key === '••••••' ? undefined : t('config.cloud.keyHint')}
          >
            <SecretInput value={d.llm.api_key} onChange={(api_key) => llm({ api_key })} />
          </Field>
        </div>
        <div className="config-model-field">
          <Field label={t('settings.imageModels')} hint={t('config.general.imageHint')}>
            <TagInput
              value={d.llm.image_models}
              onChange={(image_models) => llm({ image_models })}
            />
          </Field>
          <ModelCatalog
            request={modelRequest}
            disabled={invalid}
            selected={d.llm.image_models}
            onSelect={(id) => llm({ image_models: [...new Set([...d.llm.image_models, id])] })}
          />
        </div>
        <Advanced title={t('config.general.request')} hint={t('config.general.requestHint')}>
          <div className="grid-2">
            <Field label={t('settings.timeout')}>
              <NumberInput
                value={d.llm.timeout}
                min={5}
                max={1800}
                onChange={(value) => llm({ timeout: value ?? 240 })}
              />
            </Field>
            <Field label={t('settings.pace')}>
              <NumberInput
                value={d.llm.pace}
                min={0}
                max={60}
                step={0.5}
                onChange={(value) => llm({ pace: value ?? 0 })}
              />
            </Field>
          </div>
          <Field
            label={t(d.image_retry_policy ? 'config.retry.localCount' : 'settings.retryCount')}
            hint={t(d.image_retry_policy ? 'config.retry.localHint' : 'settings.retryCountHint')}
          >
            <NumberInput
              value={Number.isFinite(retryCount) ? retryCount : null}
              min={0}
              max={10}
              step={1}
              onChange={(value) => draft.change(['retry_count'], value ?? NaN)}
            />
          </Field>
          {invalidCount ? (
            <p className="notice error" role="alert">
              {t('settings.retryCountError')}
            </p>
          ) : null}
        </Advanced>
        <Advanced title={t('settings.safety')}>
          <Field label={t('settings.guardTerms')} hint={t('settings.guardHint')}>
            <TagInput
              value={d.guard_terms}
              onChange={(guard_terms) => draft.change(['guard_terms'], guard_terms)}
            />
          </Field>
          <Field label={t('settings.trashDays')}>
            <NumberInput
              value={d.trash_days}
              min={1}
              max={3650}
              onChange={(value) => draft.change(['trash_days'], value ?? 30)}
            />
          </Field>
        </Advanced>
        {invalidUrl ? (
          <p className="notice error" role="alert">
            {t('config.invalidUrl')}
          </p>
        ) : null}
      </fieldset>
      <ConfigurationSaveBar
        dirty={dirty}
        pending={patch.isPending}
        invalid={invalid}
        onCancel={draft.reset}
      />
    </form>
  );
}
