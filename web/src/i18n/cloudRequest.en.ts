export const cloudRequestEn = {
  title: 'Cloud generation parameters',
  explanation:
    'Records creative intent and request parameters at generation time. Dimensions above come from the output image. Prompt adherence depends on the model.',
  generationHint:
    'Cloud seed, dimensions and references depend on channel support. View the request record in candidate details.',
  parameter: 'Parameter',
  requested: 'Creative intent',
  effective: 'Request record',
  size: 'Dimensions',
  negative: 'Negative prompt',
  references: 'References',
  prompts: 'Prompt details',
  referenceAssets: 'Reference assets',
  seed: {
    unsupported: 'Not applied (unsupported)',
    unknown: 'Application unknown (extension has not declared support)',
  },
  mode: {
    native: 'Dedicated parameter',
    prompt: 'Included in the prompt; exact adherence is not guaranteed',
    unsupported: 'Not applied',
    unknown: 'Support not declared by the extension',
  },
  requestRefs: { auto: 'Automatic', manual: 'Manual', off: 'Off' },
  effectiveRefs: {
    none: 'Not sent',
    images: 'Sent individually',
    lineup: 'Combined reference (source assets shown)',
    vibe: 'Vibe reference',
    unknown: 'Handling not declared by the extension',
  },
  options: {
    quality: 'Quality',
    steps: 'Steps',
    scale: 'Prompt guidance',
    sampler: 'Sampler',
    ref_strength: 'Reference strength',
  },
  adjustments: {
    seed_modulo_32bit: 'Seed converted to the supported 32-bit range.',
    width_aligned_64: 'Width aligned to a multiple of 64 pixels.',
    height_aligned_64: 'Height aligned to a multiple of 64 pixels.',
    multi_reference_lineup: 'Multiple source references were combined into one image.',
    adapter_capabilities_unknown:
      'The extension has not declared its capabilities; applied parameters cannot be confirmed.',
    novelai_reference_tokens_removed: 'Reference placeholders unused by NovelAI were removed.',
  },
  otherAdjustment: 'Adapter adjustment: {{code}}',
};
