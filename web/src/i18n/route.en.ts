export const routeEn = {
  local: 'Local ComfyUI',
  cloud: 'Cloud only',
  hybrid: 'Cloud + local refinement',
  hybridHint:
    'This API-configured profile uses local refinement and needs ComfyUI. Choosing cloud only turns automatic refinement off while preserving its stages.',
  chatFallback: 'Image model on the text connection',
  chooseProfile: 'Choose a render profile',
  chooseSource: 'Choose a workflow or cloud channel',
  missingSource:
    'Import a ComfyUI workflow or add a cloud image channel to create a generation task.',
  checking: 'Loading render configuration…',
  missingProfile: 'Render profile is missing or unavailable: {{id}}',
  missingChannel: 'Complete the image channel configuration: {{id}}',
  noInstances: 'This profile has no eligible ComfyUI instance. Enable or select an instance.',
  offline: 'None of the ComfyUI instances allowed by this profile is reachable.',
  configuredHint: '“{{name}}” is configured; live service availability has not been verified.',
  localHint: 'Using {{name}}',
  localUnchecked: 'Local connections for this profile have not been checked.',
  checklistScope:
    'This checks saved workflows, cloud channels or the workshop default profile. Each generation uses its selected source and panel overrides.',
  configure: 'Check render configuration',
  panelOverrides:
    'Some panels select their own render profile, which takes priority when generating.',
  workflowTitle: 'Render profile & workflows',
  cloudWorkflow: 'Cloud-only rendering needs no ComfyUI workflow.',
  workflowReady: 'The workflows required by “{{name}}” are saved.',
  workflowMissing: '“{{name}}” has no enabled stages or references a missing workflow.',
  workflowChecking: 'Loading required workflows…',
  state: {
    checking: 'Checking',
    online: 'Connected',
    offline: 'Offline',
    unset: 'Setup needed',
    configured: 'Configured',
    missing: 'Setup needed',
    unchecked: 'Not checked',
  },
};
