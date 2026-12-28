import * as Menu from '@radix-ui/react-dropdown-menu';
import { useQuery } from '@tanstack/react-query';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { ApiError } from '../../api/client';
import {
  inspectCreationKit,
  kitBase64,
  MAX_KIT_BYTES,
  useImportCreationKit,
  type ProfileDestination,
} from '../../api/creationKits';
import { useInstances, useSettings } from '../../api/system';
import { QueryError } from '../../app/errors';
import { compactTitle } from '../../app/format';
import { Icon } from '../../app/icons';
import { toast, toastError } from '../../components/toast';
import { ActionMenu, Field, Loading, Modal, Select, type MenuAction } from '../../components/ui';
import { Advanced } from '../settings/ConfigurationParts';
import { AssemblyIntents } from './assemblyIntent';
import './creation-kits.css';

/** The existing import button offers its original format and portable kits. */
export function CreationKitImport({
  label,
  legacyLabel,
  legacyAccept,
  onLegacy,
  onLegacyFile,
  extraItems,
  libraryExport,
  disabled,
}: {
  label: string;
  legacyLabel: string;
  legacyAccept?: string;
  onLegacy?: () => void;
  onLegacyFile?: (file: File) => void;
  extraItems?: { label: string; onSelect: () => void }[];
  libraryExport?: MenuAction;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const kitInput = useRef<HTMLInputElement>(null);
  const legacyInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const imports: MenuAction[] = [
    {
      label: legacyLabel,
      icon: <Icon name="upload" sm />,
      onSelect: () => (onLegacy ? onLegacy() : legacyInput.current?.click()),
    },
    ...(extraItems ?? []).map((item) => ({ ...item, icon: <Icon name="upload" sm /> })),
    {
      label: t('kits.import'),
      icon: <Icon name="box" sm />,
      onSelect: () => kitInput.current?.click(),
    },
  ];
  return (
    <>
      {libraryExport ? (
        <ActionMenu
          label={label}
          triggerIcon={<Icon name="folder" sm />}
          actions={[...imports, libraryExport]}
        />
      ) : (
        <Menu.Root>
          <Menu.Trigger asChild>
            <button type="button" className="btn" disabled={disabled}>
              <Icon name="upload" />
              {label}
            </button>
          </Menu.Trigger>
          <Menu.Portal>
            <Menu.Content className="menu" align="end" sideOffset={4}>
              {imports.map((item, index) => (
                <Menu.Item key={index} className="menu-item" onSelect={item.onSelect}>
                  {item.icon}
                  {item.label}
                </Menu.Item>
              ))}
            </Menu.Content>
          </Menu.Portal>
        </Menu.Root>
      )}
      <input
        ref={legacyInput}
        hidden
        type="file"
        accept={legacyAccept}
        aria-label={legacyLabel}
        onChange={(event) => {
          const value = event.target.files?.[0];
          if (value) onLegacyFile?.(value);
          event.target.value = '';
        }}
      />
      <input
        ref={kitInput}
        hidden
        type="file"
        accept=".zip"
        aria-label={t('kits.chooseFile')}
        onChange={(event) => {
          const value = event.target.files?.[0];
          event.target.value = '';
          if (!value) return;
          if (value.size > MAX_KIT_BYTES) return toastError(new Error(t('kits.tooLarge')));
          setFile(value);
        }}
      />
      {file ? <CreationKitImportPreview file={file} onClose={() => setFile(null)} /> : null}
    </>
  );
}

type ServiceChoice = { id: string; name: string };
type Binding = {
  mode: '' | 'bind' | 'unbound';
  instances: ServiceChoice[];
  channel: ServiceChoice | null;
};
const emptyBinding = (): Binding => ({ mode: '', instances: [], channel: null });

export function CreationKitImportPreview({ file, onClose }: { file: File; onClose: () => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const id = useId();
  const inspection = useQuery({
    queryKey: ['creation-kit-inspection', id],
    queryFn: ({ signal }) => inspectCreationKit(file, signal),
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
  });
  const importing = useImportCreationKit();
  const [bindings, setBindings] = useState<Record<string, Binding>>({});
  const [reading, setReading] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const archive = useRef<Promise<string> | null>(null);
  const intents = useRef(new AssemblyIntents());
  const report = inspection.data;
  const bindingNow = report?.external.filter((r) => bindings[r.profile_id]?.mode === 'bind') ?? [];
  const needLocal = bindingNow.some((r) => r.local);
  const needCloud = bindingNow.some((r) => r.cloud);
  const instances = useInstances(needLocal);
  const settings = useSettings(needCloud);
  const name = report?.title || file.name;
  const shortName = compactTitle(name, 'summary');
  const local = (instances.data?.instances ?? []).filter((instance) => instance.enabled);
  const channels = settings.data?.image_channels ?? [];
  const localIds = new Set(local.map((instance) => instance.id));
  const cloudIds = new Set(channels.map((channel) => channel.id));
  const destinations: Record<string, ProfileDestination> = {};
  const rechecking =
    !!error && ((needLocal && instances.isFetching) || (needCloud && settings.isFetching));
  let ready = !!report && !rechecking;
  for (const requirement of report?.external ?? []) {
    const binding = bindings[requirement.profile_id] ?? emptyBinding();
    if (binding.mode === 'unbound') destinations[requirement.profile_id] = { unbound: true };
    else if (binding.mode === 'bind') {
      const validLocal =
        instances.isSuccess &&
        binding.instances.length > 0 &&
        binding.instances.every(({ id }) => localIds.has(id));
      const validCloud =
        settings.isSuccess && !!binding.channel && cloudIds.has(binding.channel.id);
      ready &&= (!requirement.local || validLocal) && (!requirement.cloud || validCloud);
      destinations[requirement.profile_id] = {
        ...(requirement.local ? { instances: binding.instances.map(({ id }) => id) } : {}),
        ...(requirement.cloud ? { cloud_channel: binding.channel?.id } : {}),
      };
    } else ready = false;
  }
  const key = intents.current.keyFor('import', { sha256: report?.sha256, profiles: destinations });
  const busy = reading || importing.isPending;
  const change = (id: string, patch: Partial<Binding>) => {
    setBindings((current) => ({
      ...current,
      [id]: { ...(current[id] ?? emptyBinding()), ...patch },
    }));
    setError(null);
  };
  const submit = async () => {
    if (!ready || busy) return;
    setReading(true);
    setError(null);
    try {
      archive.current ??= kitBase64(file).catch((failure) => {
        archive.current = null;
        throw failure;
      });
      const archive_base64 = await archive.current;
      const result = await importing.mutateAsync({
        archive_base64,
        profiles: destinations,
        idempotency_key: key,
      });
      toast(t(result.unbound_profile_ids.length ? 'kits.importedUnbound' : 'kits.imported'));
      onClose();
      navigate(`/workshop/assembly?new=1&kit=${encodeURIComponent(result.series_id)}`);
    } catch (failure) {
      setError(failure);
      // A service may have been disabled or removed in a different window.
      if (failure instanceof ApiError && [400, 404, 422].includes(failure.status)) {
        if (needLocal) void instances.refetch();
        if (needCloud) void settings.refetch();
      }
    } finally {
      setReading(false);
    }
  };
  return (
    <Modal
      open
      size="lg"
      title={t('kits.import')}
      description={t('kits.inspectHint')}
      closeDisabled={busy}
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
      footer={
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            type="button"
            className="btn primary"
            disabled={!ready || busy}
            onClick={() => void submit()}
          >
            {busy ? t('config.saving') : rechecking ? t('common.loading') : t('kits.confirm')}
          </button>
        </>
      }
    >
      <div className="creation-kit-form">
        <div className="creation-kit-summary">
          <strong title={name}>
            <span aria-hidden="true">{shortName}</span>
            <span className="sr-only">{name}</span>
          </strong>
          {report ? (
            <span className="small muted">
              {[
                t('kits.storyboardCount', { count: report.episodes.length }),
                t('kits.presetCount', { count: report.presets.length }),
                t('kits.assetCount', { count: report.asset_count }),
              ].join(' · ')}
            </span>
          ) : null}
        </div>
        {inspection.isPending ? (
          <Loading />
        ) : inspection.isError ? (
          <QueryError error={inspection.error} onRetry={inspection.refetch} />
        ) : report ? (
          <>
            <Advanced title={t('kits.contents')}>
              <div className="creation-kit-details">
                {shortName !== name ? <strong>{name}</strong> : null}
                {report.episodes.length ? (
                  <>
                    <strong>{t('kits.episodes')}</strong>
                    <ul>
                      {report.episodes.map((episode) => (
                        <li key={episode.id}>
                          {episode.title} · {t('kits.frames', { count: episode.panels })}
                        </li>
                      ))}
                    </ul>
                  </>
                ) : null}
                {report.presets.length ? (
                  <>
                    <strong>{t('kits.presets')}</strong>
                    <ul>
                      {report.presets.map((preset) => (
                        <li key={preset.id}>{preset.title}</li>
                      ))}
                    </ul>
                  </>
                ) : null}
                {report.workflows.length ? (
                  <>
                    <strong>{t('kits.workflows')}</strong>
                    <ul>
                      {report.workflows.map((workflow) => (
                        <li key={workflow.id}>{workflow.name}</li>
                      ))}
                    </ul>
                  </>
                ) : null}
                {report.warnings.map((warning, i) => (
                  <p className="small muted" key={i}>
                    {warning === 'independent_copy'
                      ? t('kits.independentCopy')
                      : warning === 'service_binding'
                        ? t('kits.serviceBinding')
                        : warning}
                  </p>
                ))}
              </div>
            </Advanced>
            <fieldset
              disabled={busy}
              className="creation-kit-bindings"
              hidden={!report.external.length}
            >
              <legend>{t('kits.binding')}</legend>
              {report.external.map((requirement) => {
                const binding = bindings[requirement.profile_id] ?? emptyBinding();
                const missingLocal = binding.instances.filter(({ id }) => !localIds.has(id));
                const missingCloud = binding.channel && !cloudIds.has(binding.channel.id);
                const uncheck = (id: string) =>
                  change(requirement.profile_id, {
                    instances: binding.instances.filter((selected) => selected.id !== id),
                  });
                const bindLabel = requirement.cloud
                  ? requirement.local
                    ? t('kits.bindBoth')
                    : t('kits.bindCloud')
                  : t('kits.bindLocal');
                const name =
                  report.profiles.find((profile) => profile.id === requirement.profile_id)?.name ??
                  requirement.profile_id;
                return (
                  <section key={requirement.profile_id} className="creation-kit-profile">
                    <Field label={name}>
                      <Select
                        value={binding.mode}
                        onChange={(mode) =>
                          change(requirement.profile_id, {
                            mode: mode as Binding['mode'],
                            instances: [],
                            channel: null,
                          })
                        }
                        options={[
                          { value: '', label: t('kits.chooseBinding') },
                          { value: 'unbound', label: t('kits.unbound') },
                          { value: 'bind', label: bindLabel },
                        ]}
                      />
                    </Field>
                    {binding.mode === 'unbound' ? (
                      <p className="small muted">{t('kits.unboundHint')}</p>
                    ) : null}
                    {binding.mode === 'bind' && requirement.local ? (
                      <fieldset>
                        <legend>{t('kits.local')}</legend>
                        {instances.isSuccess &&
                          missingLocal.map(({ id, name }) => (
                            <label className="creation-kit-check is-missing" key={id}>
                              <input type="checkbox" checked onChange={() => uncheck(id)} />
                              <span role="status">{t('kits.missingLocal', { name })}</span>
                            </label>
                          ))}
                        {instances.isPending ? (
                          <p className="small muted" role="status">
                            {t('common.loading')}
                          </p>
                        ) : instances.isError ? (
                          <QueryError error={instances.error} onRetry={instances.refetch} />
                        ) : local.length ? (
                          local.map((instance) => (
                            <label className="creation-kit-check" key={instance.id}>
                              <input
                                type="checkbox"
                                checked={binding.instances.some(({ id }) => id === instance.id)}
                                onChange={(event) => {
                                  if (!event.target.checked) return uncheck(instance.id);
                                  change(requirement.profile_id, {
                                    instances: [
                                      ...binding.instances,
                                      { id: instance.id, name: instance.name },
                                    ],
                                  });
                                }}
                              />
                              {instance.name}
                            </label>
                          ))
                        ) : (
                          <p className="small muted">{t('kits.noLocal')}</p>
                        )}
                      </fieldset>
                    ) : null}
                    {binding.mode === 'bind' && requirement.cloud ? (
                      <fieldset>
                        <legend>{t('kits.cloud')}</legend>
                        {settings.isSuccess && missingCloud && channels.length > 0 ? (
                          <p className="small creation-kit-missing" role="status">
                            {t('kits.missingCloud', { name: binding.channel?.name })}
                          </p>
                        ) : null}
                        {settings.isPending ? (
                          <p className="small muted" role="status">
                            {t('common.loading')}
                          </p>
                        ) : settings.isError ? (
                          <QueryError error={settings.error} onRetry={settings.refetch} />
                        ) : channels.length ? (
                          <Select
                            aria-label={t('kits.cloud')}
                            value={missingCloud ? '' : (binding.channel?.id ?? '')}
                            onChange={(id) => {
                              const selected = channels.find((channel) => channel.id === id);
                              change(requirement.profile_id, {
                                channel: selected ? { id, name: selected.label || id } : null,
                              });
                            }}
                            options={[
                              { value: '', label: t('kits.chooseCloud') },
                              ...channels.map((channel) => ({
                                value: channel.id,
                                label: channel.label || channel.id,
                              })),
                            ]}
                          />
                        ) : (
                          <p className="small muted">{t('kits.noCloud')}</p>
                        )}
                      </fieldset>
                    ) : null}
                  </section>
                );
              })}
            </fieldset>
          </>
        ) : null}
        {error ? <QueryError error={error} /> : null}
      </div>
    </Modal>
  );
}
