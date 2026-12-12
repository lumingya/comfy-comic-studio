import { useTranslation } from 'react-i18next';
import { useProfiles, useSettings, useWorkflows } from '../api/system';
import type { AppSettings, RenderProfile, WorkflowSummary } from '../api/types';
import { resolveCloud, useRenderRoute } from './renderRoute';

/** A saved source is enough for onboarding; it never changes the next task's selection. */
export function setupSource(
  profiles: readonly RenderProfile[],
  workflows: readonly WorkflowSummary[],
  settings: AppSettings | undefined,
  defaultProfile?: string | null,
) {
  const selected = profiles.find((profile) => profile.id === (defaultProfile || 'profile_default'));
  if ((defaultProfile && defaultProfile !== 'profile_default') || selected?.cloud_shape) {
    return { profile: selected };
  }
  const channels = settings?.image_channels ?? [];
  const channel = settings
    ? [channels.find((item) => item.id === settings.image_channel), ...channels].find(
        (item) => item && resolveCloud({ cloud_channel: item.id }, settings).configured,
      )
    : undefined;
  if (channel) return { channel };
  if (workflows.length) return { workflow: workflows[0] };
  return { profile: selected };
}

/** Check the daily direct sources as well as explicitly selected advanced profiles. */
export function useSetupRoute(defaultProfile?: string | null, waiting = false) {
  const { t } = useTranslation();
  const profiles = useProfiles();
  const workflows = useWorkflows();
  const settings = useSettings();
  const source = setupSource(
    profiles.data ?? [],
    workflows.data ?? [],
    settings.data,
    defaultProfile,
  );
  const direct = source.channel || source.workflow;
  const route = useRenderRoute(
    undefined,
    defaultProfile,
    waiting || profiles.isPending || workflows.isPending || settings.isPending,
    true,
    direct
      ? {
          id: `setup:${source.channel ? 'channel' : 'workflow'}:${direct.id}`,
          name: source.channel ? source.channel.label || source.channel.id : source.workflow!.name,
          cloud_shape: !!source.channel,
          cloud_refine: false,
          cloud_channel: source.channel?.id ?? '',
          instances: [],
          candidates: 1,
        }
      : undefined,
  );
  const empty =
    !source.profile && !direct && (!defaultProfile || defaultProfile === 'profile_default');
  return {
    ...route,
    ...(empty && route.state !== 'checking'
      ? {
          summary: t('route.chooseSource'),
          detail: t('route.missingSource'),
          to: '/engine?tab=workflows',
        }
      : {}),
    source,
    profiles,
    workflows,
  };
}
