import { ResizableSplit } from '../../components/ResizableSplit';
import { CircleAlert, Cloud, Plus, Trash2 } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import {
  useImageAdapters,
  usePatchSettings,
  useProfiles,
  useRegistry,
  useSettings,
} from '../../api/system';
import type { ImageChannel } from '../../api/types';
import { QueryError } from '../../app/errors';
import { confirm } from '../../components/confirm';
import { toast, toastError } from '../../components/toast';
import { Empty, Field, Loading, Select } from '../../components/ui';
import { ConfigurationGuard, ConfigurationSaveBar, validHttpUrl } from './ConfigurationParts';
import { BUILTIN_KINDS, ChannelFields } from './ChannelFields';
import { retryIssue } from './ChannelRetryPolicy';
import { settingsIntentBody, useSettingsDraft } from './settingsDraft';

export type { ImageChannel } from '../../api/types';

export function newChannel(taken: string[]): ImageChannel {
  // Frozen requests and remembered generation defaults outlive the channel list.
  // getRandomValues also works when the studio is opened over HTTP on a LAN.
  let id: string;
  do {
    id =
      'ch_' +
      Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
  } while (taken.includes(id));
  return {
    id,
    label: '',
    kind: 'openai_images',
    base_url: '',
    api_key: '',
    model: '',
    negative: '',
    width: 832,
    height: 1216,
    size: '',
    quality: '',
    steps: 28,
    scale: 5,
    sampler: 'k_euler_ancestral',
    ref_strength: 0.6,
    extra_options: {},
  };
}

export function ChannelsSection() {
  const { t } = useTranslation();
  const [params] = useSearchParams();
  const settings = useSettings();
  const registry = useRegistry();
  const adapters = useImageAdapters();
  const profiles = useProfiles();
  const patch = usePatchSettings();
  const draft = useSettingsDraft(settings.data, patch.isPending);
  const [selected, setSelected] = useState('');
  const [invalidOptions, setInvalidOptions] = useState(false);
  const [editorRevision, setEditorRevision] = useState(0);
  const editor = useRef<HTMLElement>(null);
  const requestedIssue = useRef<'url' | 'retry' | null>(null);
  const list = draft.view?.image_channels ?? [];
  const channelName = (channel: ImageChannel) =>
    channel.label || `${t('config.cloud.unnamed')} ${list.indexOf(channel) + 1}`;
  const current = draft.view?.image_channel ?? '';
  const dirty = invalidOptions || draft.dirty;
  const kinds = Array.from(
    new Set([
      ...BUILTIN_KINDS,
      ...(registry.data?.cloud_adapter ?? []).map((a) => a.id),
      ...list.map((c) => c.kind),
    ]),
  );
  const duplicate = new Set(list.map((c) => c.id)).size !== list.length;
  const channels = list.map((channel) => ({
    channel,
    invalidUrl: !validHttpUrl(channel.base_url, true),
    retry: retryIssue(channel.retry_policy),
  }));
  const currentEntry = channels.find(({ channel }) => channel.id === selected) ?? channels[0];
  const active = currentEntry?.channel;
  const otherInvalidUrls = channels.filter(
    ({ channel, invalidUrl }) => invalidUrl && channel !== active,
  );
  const users = (profiles.data ?? []).filter((p) => p.cloud_channel === active?.id);
  const used = active && (active.id === current || users.length > 0);
  const invalidDefault = !!current && !list.some((c) => c.id === current);
  const problem = channels.find(({ invalidUrl, retry }) => invalidUrl || retry);
  const invalid = duplicate || invalidDefault || invalidOptions || !!problem;
  const revealIssue = () => {
    const field = requestedIssue.current;
    requestedIssue.current = null;
    if (!field || !editor.current) return;
    const target = editor.current.querySelector<HTMLInputElement>(
      field === 'url' ? 'input[type=url]' : '[data-retry-error]',
    );
    if (!target) return;
    let parent = target.parentElement;
    while (parent && parent !== editor.current) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      parent = parent.parentElement;
    }
    target.focus({ preventScroll: true });
    // Leave room for the explanation below the field when jumping from the fixed save bar.
    target.scrollIntoView?.({ block: 'center', behavior: 'instant' });
  };
  useLayoutEffect(revealIssue, [active?.id]);
  const issue = problem
    ? {
        label: t(problem.invalidUrl ? 'config.cloud.checkUrl' : 'config.cloud.checkRetry', {
          name: channelName(problem.channel),
        }),
        onClick: () => {
          requestedIssue.current = problem.invalidUrl ? 'url' : 'retry';
          if (problem.channel === active) revealIssue();
          else setSelected(problem.channel.id);
        },
      }
    : undefined;

  if (settings.isError) return <QueryError error={settings.error} onRetry={settings.refetch} />;
  if (!settings.data) return <Loading />;

  const save = () => {
    if (invalid || patch.isPending) return;
    const submitted = draft.intent;
    patch.mutate(settingsIntentBody(submitted), {
      onSuccess: (saved) => {
        draft.saved(submitted, saved);
        toast(t('common.saved'));
      },
      onError: toastError,
    });
  };
  const remove = async () => {
    if (
      !active ||
      used ||
      !(await confirm({
        title: t('config.cloud.deleteTitle', { name: channelName(active) }),
        description: t('config.cloud.deleteHint'),
        confirmLabel: t('common.delete'),
        danger: true,
      }))
    )
      return;
    draft.change(['image_channels', active.id], null);
  };

  return (
    <form
      className="config-form"
      onSubmit={(event) => {
        event.preventDefault();
        save();
      }}
    >
      <ConfigurationGuard dirty={dirty} />
      <fieldset>
        <div className="config-section-head">
          <div>
            <h2>{t('config.cloud.title')}</h2>
            <p>{t('config.cloud.intro')}</p>
          </div>
          <button
            type="button"
            className="btn"
            onClick={() => {
              const channel = newChannel([
                ...list.map((c) => c.id),
                ...(settings.data?.image_channels ?? []).map((c) => c.id),
              ]);
              const names = new Set(list.map(channelName));
              const base = t('config.cloud.unnamed');
              let n = 1;
              while (names.has(`${base} ${n}`)) n++;
              channel.label = `${base} ${n}`;
              const kind = params.get('kind');
              if (kind && kinds.includes(kind)) channel.kind = kind;
              draft.change(['image_channels', channel.id], channel);
              setSelected(channel.id);
            }}
          >
            <Plus size={15} />
            {t('settings.channels.add')}
          </button>
        </div>
        <div className="config-default">
          <Field label={t('settings.channels.default')} hint={t('config.cloud.defaultHint')}>
            <Select
              value={current}
              onChange={(value) => draft.change(['image_channel'], value)}
              options={[
                { value: '', label: t('config.cloud.sharedDefault') },
                ...list.map((c) => ({ value: c.id, label: channelName(c) })),
                ...(invalidDefault
                  ? [{ value: current, label: t('config.missing', { id: current }) }]
                  : []),
              ]}
            />
          </Field>
          <Link className="btn ghost sm" to="/settings?tab=general">
            {t('config.cloud.sharedSettings')}
          </Link>
        </div>
        {!list.length ? (
          <Empty icon={<Cloud size={24} />} title={t('settings.channels.none')}>
            {t('config.cloud.emptyHint')}
          </Empty>
        ) : (
          <ResizableSplit
            className="config-split"
            storageKey="channels"
            label={t('config.cloud.list')}
          >
            <nav className="config-rail config-channels" aria-label={t('config.cloud.list')}>
              {channels.map(({ channel: c, invalidUrl, retry }) => (
                <button
                  type="button"
                  key={c.id}
                  aria-pressed={active?.id === c.id}
                  className={`config-rail-item ${active?.id === c.id ? 'active' : ''}`}
                  onClick={() => setSelected(c.id)}
                >
                  <strong className="config-channel-name">
                    {channelName(c)}
                    <ChannelWarning invalidUrl={invalidUrl} invalidRetry={!!retry} />
                  </strong>
                  <small>
                    {t(`settings.channels.kinds.${c.kind}`, { defaultValue: c.kind })}
                    {c.id === current ? ` · ${t('config.cloud.defaultBadge')}` : ''}
                  </small>
                </button>
              ))}
            </nav>
            {active ? (
              <section
                className="config-editor"
                ref={editor}
                key={`${active.id}:${editorRevision}`}
                aria-label={t('config.cloud.editor')}
              >
                <div className="config-section-head">
                  <div>
                    <h3>{channelName(active)}</h3>
                    <p>{t('config.cloud.notTested')}</p>
                  </div>
                  <button
                    type="button"
                    className="btn ghost icon danger"
                    aria-label={t('config.cloud.delete')}
                    title={used ? t('config.cloud.inUse') : t('config.cloud.delete')}
                    disabled={!!used || profiles.isLoading || profiles.isError}
                    onClick={() => void remove()}
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
                <ChannelFields
                  channel={active}
                  retryError={currentEntry.retry}
                  sharedRetries={draft.view?.retry_count ?? 2}
                  sharedPolicy={draft.view?.image_retry_policy}
                  kinds={kinds}
                  adapter={adapters.data?.find((item) => item.id === active.kind)}
                  onChange={(next) => {
                    for (const key of Object.keys(next) as (keyof ImageChannel)[]) {
                      if (JSON.stringify(next[key]) !== JSON.stringify(active[key]))
                        draft.change(['image_channels', active.id, key], next[key]);
                    }
                  }}
                  onInvalidChange={setInvalidOptions}
                />
                {used ? (
                  <p className="small muted">
                    {t('config.cloud.inUse')}
                    {users.length ? ` ${users.map((p) => p.name).join('、')}` : ''}
                  </p>
                ) : null}
              </section>
            ) : null}
          </ResizableSplit>
        )}
        {duplicate ? (
          <p className="notice error" role="alert">
            {t('settings.channels.duplicate')}
          </p>
        ) : null}
        {otherInvalidUrls.length ? (
          <p className="notice error" role="alert">
            {t('config.cloud.invalidAddresses', {
              names: otherInvalidUrls.map(({ channel }) => channelName(channel)).join('、'),
            })}
          </p>
        ) : null}
        {invalidDefault ? (
          <p className="notice error" role="alert">
            {t('config.cloud.missingDefault')}
          </p>
        ) : null}
      </fieldset>
      <ConfigurationSaveBar
        dirty={dirty}
        pending={patch.isPending}
        invalid={invalid}
        issue={issue}
        onCancel={() => {
          draft.reset();
          setInvalidOptions(false);
          setEditorRevision((revision) => revision + 1);
        }}
      />
    </form>
  );
}

function ChannelWarning({
  invalidUrl,
  invalidRetry,
}: {
  invalidUrl: boolean;
  invalidRetry: boolean;
}) {
  const { t } = useTranslation();
  if (!invalidUrl && !invalidRetry) return null;
  const warning = [
    invalidUrl && t('config.cloud.invalidAddress'),
    invalidRetry && t('config.retry.invalid'),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <span className="config-channel-alert" title={warning}>
      <CircleAlert size={15} aria-hidden />
      <span className="sr-only">{warning}</span>
    </span>
  );
}
