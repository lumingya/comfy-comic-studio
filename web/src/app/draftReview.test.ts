import { describe, expect, it } from 'vitest';
import { episode } from '../test/fixtures';
import { compareDraft, reviewedPatch, submittedFields } from './draftReview';

describe('reviewing concurrent drafts', () => {
  it('ignores persisted field order but preserves dialogue sequence', () => {
    const latest = structuredClone(episode);
    const [panel] = latest.panels;
    const first = { ...panel.dialogues[0], text: 'Stay.' };
    const second = { ...first, text: 'I will.' };
    const { text, ...other } = first;
    panel.dialogues = [{ text, ...other }, second];
    const local = { panel: { id: panel.id, values: { dialogues: [first, second] } } };
    expect(compareDraft(episode, local, latest).options).toEqual([]);
    panel.dialogues.reverse();
    expect(compareDraft(episode, local, latest).options).toMatchObject([
      { key: 'panel.dialogues', conflict: true },
    ]);
  });

  it('only posts local changes, retaining newer fields, candidate data and shared edits', () => {
    const latest = structuredClone(episode);
    latest.revision++;
    latest.title = 'both';
    latest.panels[0].lighting = 'updated';
    latest.panels[0].overrides.seed = 55;
    const draft = structuredClone(episode.panels[0]);
    draft.description = 'local';
    draft.overrides.negative_prompt = 'negative';
    const review = compareDraft(
      episode,
      { title: 'both', synopsis: '', panel: { id: draft.id, values: draft } },
      latest,
    );
    expect(review.options.map((item) => item.key)).toEqual([
      'synopsis',
      'panel.description',
      'overrides.negative_prompt',
    ]);
    expect(reviewedPatch(latest.revision, review.options, {})).toEqual({
      count: 3,
      body: {
        revision: 4,
        synopsis: '',
        panel_id: 'p0',
        changes: { description: 'local', overrides: { negative_prompt: 'negative' } },
      },
    });
  });

  it('requires an explicit choice for both-sided edits and sends no panel id when none are picked', () => {
    const latest = structuredClone(episode);
    latest.panels[0].description = 'remote';
    latest.synopsis = 'changed';
    const review = compareDraft(
      episode,
      { synopsis: 'new', panel: { id: 'p0', values: { description: 'mine' } } },
      latest,
    );
    expect(reviewedPatch(4, review.options, { synopsis: 'mine' })).toBeNull();
    expect(
      reviewedPatch(4, review.options, { synopsis: 'mine', 'panel.description': 'latest' }),
    ).toEqual({ count: 1, body: { revision: 4, synopsis: 'new' } });
    expect(
      reviewedPatch(4, review.options, { synopsis: 'latest', 'panel.description': 'latest' }),
    ).toEqual({ count: 0, body: { revision: 4 } });
  });

  it('keeps a prompt-mode switch together with its negative prompt', () => {
    const original = structuredClone(episode);
    const overrides = original.panels[0].overrides;
    overrides.raw_prompt = null;
    overrides.append_prompt = 'day';
    const draft = { ...overrides, raw_prompt: 'dusk', raw_negative: 'fog', append_prompt: '' };
    const latest = structuredClone(original);
    latest.panels[0].overrides.negative_prompt = 'new';
    const { options } = compareDraft(
      original,
      { panel: { id: 'p0', values: { overrides: draft } } },
      latest,
    );
    expect(options.map((x) => x.key)).toEqual(['promptMode']);
    expect(reviewedPatch(4, options, {})).toBeNull();
    expect(reviewedPatch(4, options, { promptMode: 'mine' })?.body.changes?.overrides).toEqual({
      raw_prompt: 'dusk',
      raw_negative: 'fog',
      append_prompt: '',
      negative_prompt: overrides.negative_prompt,
    });
  });

  it('regroups only the approved prompt text if another editor switches modes on retry', () => {
    const latest = structuredClone(episode);
    latest.revision++;
    latest.panels[0].overrides.append_prompt = '保留的画面';
    const overrides = {
      ...episode.panels[0].overrides,
      append_prompt: '已经放弃',
      negative_prompt: '保留的负向提示词',
      seed: 0,
    };
    const fields = { synopsis: '', panel: { id: 'p0', values: { overrides } } };
    const first = compareDraft(episode, fields, latest);
    const selection = reviewedPatch(latest.revision, first.options, {
      'overrides.append_prompt': 'latest',
    })!;
    const intent = submittedFields(latest, selection.body);
    const newer = structuredClone(latest);
    newer.revision++;
    newer.panels[0].overrides.raw_prompt = '手写模式';
    newer.panels[0].overrides.seed = 0;
    const { options } = compareDraft(latest, intent, newer);
    expect(options.map(({ key }) => key)).toEqual(['synopsis', 'promptMode']);
    expect(reviewedPatch(newer.revision, options, {})).toBeNull();
    expect(reviewedPatch(newer.revision, options, { promptMode: 'mine' })?.body).toEqual({
      revision: newer.revision,
      synopsis: '',
      panel_id: 'p0',
      changes: {
        overrides: {
          raw_prompt: null,
          raw_negative: null,
          append_prompt: '保留的画面',
          negative_prompt: '保留的负向提示词',
        },
      },
    });
  });

  it('requires a fresh review after moves and never writes a disappeared panel', () => {
    const latest = structuredClone(episode);
    const fields = { panel: { id: 'p0', values: { description: 'refer_image(2)' } } };
    latest.panels[0].order = 10;
    const moved = compareDraft(episode, fields, latest);
    expect(moved.moved).toBe(true);
    expect(reviewedPatch(4, moved.options, {})).toBeNull();
    latest.panels.shift();
    const removed = compareDraft(episode, fields, latest);
    expect(removed.deleted).toBe(true);
    expect(reviewedPatch(4, removed.options, { 'panel.description': 'mine' })).toBeNull();
    expect(reviewedPatch(4, removed.options, { 'panel.description': 'latest' })?.count).toBe(0);
  });
});
