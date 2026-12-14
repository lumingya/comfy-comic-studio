import type { PanelOverrides } from '../../api/types';

/** Match the compiler's authored fields, including an explicitly empty full prompt. */
export function authoredPrompt(ov: PanelOverrides) {
  const raw = ov.raw_prompt != null;
  return {
    raw,
    positive: ov.raw_prompt ?? ov.append_prompt,
    negative: raw ? (ov.raw_negative ?? '') : ov.negative_prompt,
  };
}

/** Move the written pair together. Keep distinct negative drafts when both were provided. */
export function switchPromptMode(ov: PanelOverrides, raw: boolean): Partial<PanelOverrides> {
  const active = authoredPrompt(ov);
  if (raw === active.raw) return {};
  const other = raw ? ov.raw_negative : ov.negative_prompt;
  const separate = other && other !== active.negative;
  if (raw) {
    return {
      raw_prompt: active.positive,
      append_prompt: '',
      ...(separate ? {} : { raw_negative: active.negative || null, negative_prompt: '' }),
    };
  }
  return {
    append_prompt: active.positive,
    raw_prompt: null,
    ...(separate ? {} : { negative_prompt: active.negative, raw_negative: null }),
  };
}
