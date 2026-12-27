import { useEffect, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { useProfiles, useSettings, useWorkflows } from '../../api/system';
import type { GenerationOptions } from '../../api/workshop';
import type { Series } from '../../api/types';
import type { LoraSlotOverrides } from '../../api/workflowLoras';
import { WorkflowLoraOverrides } from './WorkflowLoraOverrides';
import './assemble-dialog.css';

export function generationKey(value: GenerationOptions | undefined) {
  if (value?.workflow_id) return `workflow:${value.workflow_id}`;
  if (value?.cloud_channel_id) return `channel:${value.cloud_channel_id}`;
  if (value?.profile_id) return `profile:${value.profile_id}`;
  return '';
}

export function generationValid(value: GenerationOptions | undefined) {
  const count = value?.candidates ?? 1;
  return (
    !!generationKey(value) &&
    Number.isInteger(count) &&
    count >= 1 &&
    count <= 16 &&
    [value?.width, value?.height].every(
      (size) => size == null || (Number.isInteger(size) && size >= 64 && size <= 8192),
    )
  );
}

/** Keep the selected service live while the wizard is on presets or review. */
export function useGenerationServices(value: GenerationOptions | undefined) {
  const workflows = useWorkflows();
  const profiles = useProfiles();
  const settings = useSettings();
  const channels = settings.data?.image_channels ?? [];
  const workflow = value?.workflow_id
    ? workflows.data?.find((item) => item.id === value.workflow_id)
    : undefined;
  const channel = value?.cloud_channel_id
    ? channels.find((item) => item.id === value.cloud_channel_id)
    : undefined;
  const profile = value?.profile_id
    ? profiles.data?.find((item) => item.id === value.profile_id)
    : undefined;
  const exists = !!(workflow || channel || profile);
  const name = workflow?.name || channel?.label || profile?.name;
  const loading = settings.isPending || workflows.isPending || profiles.isPending;
  const pendingBinding = !!profile?.binding_required;
  const valid = generationValid(value);
  return {
    value,
    workflows,
    profiles,
    settings,
    channels,
    exists,
    name,
    loading,
    pendingBinding,
    valid,
    ready: exists && valid && !pendingBinding && !loading,
  };
}

type GenerationServices = ReturnType<typeof useGenerationServices>;

export function GenerationSummary({
  services: { value, name },
  slotOverrides,
}: {
  services: GenerationServices;
  slotOverrides?: LoraSlotOverrides;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="designer-summary-row">
        <dt>{t('ws.generation.route')}</dt>
        <dd>{name || generationKey(value)}</dd>
      </div>
      <div className="designer-summary-row">
        <dt>{t('ws.generation.count')}</dt>
        <dd>{value?.candidates ?? 1}</dd>
      </div>
      <div className="designer-summary-row">
        <dt>{t('ws.generation.size')}</dt>
        <dd>
          {value?.width || value?.height
            ? `${value?.width ?? '—'} × ${value?.height ?? '—'}`
            : t('ws.generation.originalSize')}
        </dd>
      </div>
      {slotOverrides?.groups.length ? (
        <div className="designer-summary-row">
          <dt>{t('ws.generation.loraTask')}</dt>
          <dd>{slotOverrides.groups.reduce((count, group) => count + group.loras.length, 0)}</dd>
        </div>
      ) : null}
    </>
  );
}

/** Shared task controls. Preferences seed new tasks; the submitted values are a snapshot. */
export function GenerationSettings({
  services,
  onChange,
  defaultProfile,
  sourceDefaults,
  disabled,
  waiting = false,
  routeRef,
  onConfigure,
  id = 'generation',
  lora,
}: {
  services: GenerationServices;
  onChange: (value: GenerationOptions) => void;
  defaultProfile?: string | null;
  sourceDefaults?: Series['generation_defaults'];
  disabled?: boolean;
  waiting?: boolean;
  routeRef?: Ref<HTMLSelectElement>;
  onConfigure?: () => void;
  id?: string;
  lora?: {
    value?: LoraSlotOverrides;
    onChange: (value: LoraSlotOverrides | undefined) => void;
  };
}) {
  const { t } = useTranslation();
  const { value, workflows, profiles, settings, channels, exists, loading, pendingBinding, valid } =
    services;
  const selected = generationKey(value);
  const defaults = settings.data?.generation_defaults ?? {};
  const pick = (key: string) => {
    const separator = key.indexOf(':');
    const kind = key.slice(0, separator);
    const routeId = key.slice(separator + 1);
    const previous = sourceDefaults ?? defaults[key];
    onChange({
      ...(kind === 'workflow'
        ? { workflow_id: routeId }
        : kind === 'channel'
          ? { cloud_channel_id: routeId }
          : { profile_id: routeId }),
      candidates: previous?.candidates ?? 1,
      width: previous?.width ?? null,
      height: previous?.height ?? null,
    });
  };
  const initial =
    defaultProfile && profiles.data?.some((p) => p.id === defaultProfile)
      ? `profile:${defaultProfile}`
      : '';
  useEffect(() => {
    if (!waiting && !selected && initial && !loading) {
      pick(initial);
    }
  });
  const sized = value?.width != null || value?.height != null;
  const [showLora, setShowLora] = useState(false);
  return (
    <div className="generation-settings">
      <div className="field">
        <label className="label" htmlFor={`${id}-route`}>
          {t('ws.generation.route')}
        </label>
        <select
          ref={routeRef}
          className="input"
          id={`${id}-route`}
          value={selected}
          disabled={disabled || loading}
          onChange={(event) => pick(event.target.value)}
        >
          {!selected || !exists ? (
            <option value={selected}>
              {t(loading ? 'common.loading' : 'ws.generation.choose')}
            </option>
          ) : null}
          {workflows.data?.length ? (
            <optgroup label={t('ws.generation.workflows')}>
              {workflows.data.map((w) => (
                <option key={w.id} value={`workflow:${w.id}`}>
                  {w.name}
                </option>
              ))}
            </optgroup>
          ) : null}
          {channels.length ? (
            <optgroup label={t('ws.generation.channels')}>
              {channels.map((channel) => (
                <option key={channel.id} value={`channel:${channel.id}`}>
                  {channel.label || channel.id}
                </option>
              ))}
            </optgroup>
          ) : null}
          {profiles.data?.length ? (
            <optgroup label={t('ws.generation.profiles')}>
              {profiles.data.map((p) => (
                <option key={p.id} value={`profile:${p.id}`}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          ) : null}
        </select>
        {pendingBinding ? (
          <p className="help" role="status">
            {t('ws.generation.pendingBinding')}
          </p>
        ) : null}
        {!loading && !exists ? (
          <Link className="designer-configure" to="/engine?tab=workflows" onClick={onConfigure}>
            {t('ws.generation.configure')}
          </Link>
        ) : null}
      </div>
      <div className="generation-settings-row">
        <div className="field">
          <label className="label" htmlFor={`${id}-count`}>
            {t('ws.generation.count')}
          </label>
          <input
            className="input"
            id={`${id}-count`}
            type="number"
            min={1}
            max={16}
            step={1}
            value={value?.candidates === 0 ? '' : (value?.candidates ?? 1)}
            disabled={disabled || !exists}
            onChange={(event) =>
              onChange({
                ...value,
                candidates: Number(event.target.value),
              })
            }
            onBlur={() =>
              onChange({
                ...value,
                candidates: Math.max(1, Math.min(16, Math.floor(value?.candidates || 1))),
              })
            }
          />
        </div>
        <div className="field">
          <label className="label" htmlFor={`${id}-size`}>
            {t('ws.generation.size')}
          </label>
          <select
            className="input"
            id={`${id}-size`}
            value={sized ? 'custom' : 'original'}
            disabled={disabled || !exists}
            onChange={(event) =>
              onChange({
                ...value,
                width: event.target.value === 'custom' ? 832 : null,
                height: event.target.value === 'custom' ? 1216 : null,
              })
            }
          >
            <option value="original">{t('ws.generation.originalSize')}</option>
            <option value="custom">{t('ws.generation.customSize')}</option>
          </select>
        </div>
      </div>
      {sized ? (
        <div className="generation-settings-row">
          {(['width', 'height'] as const).map((key) => (
            <div className="field" key={key}>
              <label className="label" htmlFor={`${id}-${key}`}>
                {t(`ws.generation.${key}`)}
              </label>
              <input
                className="input"
                id={`${id}-${key}`}
                type="number"
                min={64}
                max={8192}
                step={1}
                value={value?.[key] ?? ''}
                disabled={disabled}
                onChange={(event) =>
                  onChange({
                    ...value,
                    [key]: event.target.value ? Number(event.target.value) : null,
                  })
                }
              />
            </div>
          ))}
        </div>
      ) : null}
      {selected && !valid ? (
        <p className="help" role="alert">
          {t('ws.generation.invalid')}
        </p>
      ) : null}
      {lora && exists && value?.workflow_id ? (
        <details
          className="disclosure"
          open={showLora}
          onToggle={(event) => setShowLora(event.currentTarget.open)}
        >
          <summary>{t('ws.generation.loraTask')}</summary>
          {showLora ? (
            <WorkflowLoraOverrides
              workflowId={value.workflow_id}
              title={t('ws.generation.loraTask')}
              value={lora.value?.groups ?? []}
              onChange={(groups) => lora.onChange(groups.length ? { groups } : undefined)}
              disabled={disabled}
            />
          ) : null}
        </details>
      ) : null}
    </div>
  );
}
