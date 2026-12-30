import { describe, expect, it } from 'vitest';
import { errorCategory, failureSummary, pageProgress } from './taskProgress';
import {
  productionEpisode,
  renderItem as item,
  renderJob as job,
} from './productionFixtures.testdata';

const episode = (adopted: string[] = []) => {
  const ep = productionEpisode();
  ep.panels = ['a', 'b', 'c'].map((id, order) => ({
    ...ep.panels[0],
    id,
    order,
    asset_id: adopted.includes(id) ? `asset-${id}` : null,
  }));
  return ep;
};

describe('pageProgress', () => {
  it('distinguishes a scheduled retry and its dependent scene from ordinary queued siblings', () => {
    const scheduled = {
      ...item(1, 'a', 'pending', 'HTTP 429'),
      retry_after: 1900000000,
    };
    const items = [
      item(0, 'a', 'pending'),
      scheduled,
      { ...item(2, 'b', 'pending'), waiting_for: ['a'] },
    ];
    const queued = pageProgress(episode(), [job('j', 'queued', items)]);
    expect(queued.get('a')).toMatchObject({
      state: 'queued',
      idx: 1,
      retryMessage: 'HTTP 429',
      retryAfter: 1900000000,
    });
    expect(queued.get('b')).toMatchObject({ state: 'queued', waitingFor: ['a'] });
    expect(pageProgress(episode(), [job('j', 'paused', items)]).get('a')?.state).toBe('paused');
    const running = pageProgress(episode(), [
      job('j', 'running', [...items, item(3, 'a', 'running')]),
    ]);
    expect(running.get('a')).toMatchObject({ state: 'running', idx: 3 });
    expect(running.get('a')?.retryMessage).toBeUndefined();
  });

  it('does not infer who made a historical decision when no original cause was saved', () => {
    const old = {
      ...item(0, 'a', 'failed'),
      error: { kind: 'resolved_failed', message: '已人工标记为失败' },
    };
    const progress = pageProgress(episode(), [job('j', 'failed', [old])]);
    expect(progress.get('a')?.error?.message).toContain('未记录原始错误');
  });

  it('uses the adopted takes when no job knows better', () => {
    const pages = pageProgress(episode(['a']), []);
    expect(pages.get('a')).toEqual({ state: 'done', asset: 'asset-a' });
    expect(pages.get('b')?.state).toBe('standby');
  });

  it('reads running, queued and paused scenes from active jobs', () => {
    const running = job('j', 'running', [item(0, 'a', 'running'), item(1, 'b', 'pending')]);
    let pages = pageProgress(episode(), [running]);
    expect(pages.get('a')?.state).toBe('running');
    expect(pages.get('b')?.state).toBe('queued');
    pages = pageProgress(episode(), [{ ...running, state: 'paused', paused: true }]);
    expect(pages.get('b')?.state).toBe('paused');
    // A pending item of a finished (canceled) job is not waiting for anything.
    pages = pageProgress(episode(), [{ ...running, state: 'canceled' }]);
    expect(pages.get('b')?.state).toBe('standby');
  });

  it('shows failures, but keeps an adopted image after a failed rerun', () => {
    const failed = job('j', 'failed', [item(0, 'a', 'failed', 'no'), item(1, 'b', 'failed', 'no')]);
    const pages = pageProgress(episode(['b']), [failed]);
    expect(pages.get('a')).toMatchObject({ state: 'failed', jobId: 'j', idx: 0 });
    expect(pages.get('b')).toMatchObject({
      state: 'failed',
      asset: 'asset-b',
      error: { message: 'no' },
    });
    expect(failureSummary(pages, [failed])).toMatchObject({
      count: 2,
      jobId: 'j',
      idx: 0,
      retries: [{ id: 'j', indexes: [0] }],
    });
  });

  it('uses the actual upstream failure when a sibling only has a historical resolution', () => {
    const jobs = [
      job('j', 'failed', [
        {
          ...item(0, 'a', 'failed'),
          error: { kind: 'resolved_failed', message: '已人工标记为失败' },
        },
        item(3, 'a', 'failed', 'HTTP 502'),
      ]),
    ];
    const pages = pageProgress(episode(['a']), jobs);
    expect(failureSummary(pages, jobs)).toMatchObject({
      count: 1,
      jobId: 'j',
      idx: 3,
      message: 'HTTP 502',
      retries: [],
    });
  });

  it('keeps a returned result visible ahead of failed candidates in the same or a newer job', () => {
    const old = job('old', 'failed', [
      item(1, 'a', 'failed', 'HTTP 503'),
      { ...item(4, 'a', 'failed', '磁盘已满'), save_pending: true },
      item(5, 'b', 'failed', 'HTTP 400'),
    ]);
    const fresh = job('new', 'failed', [item(0, 'a', 'failed', 'HTTP 500')]);
    const pages = pageProgress(episode(['a']), [fresh, old]);
    expect(pages.get('a')).toMatchObject({
      state: 'savePending',
      asset: 'asset-a',
      jobId: 'old',
      idx: 4,
      error: { message: '磁盘已满' },
    });
    expect(failureSummary(pages, [fresh, old])).toMatchObject({
      count: 1,
      retries: [{ id: 'old', indexes: [5] }],
    });
  });

  it('lets the newest job that holds a scene decide', () => {
    const old = job('old', 'failed', [item(0, 'a', 'failed', 'old')]);
    const fresh = job('new', 'running', [item(0, 'a', 'running')]);
    expect(pageProgress(episode(), [fresh, old]).get('a')?.state).toBe('running');
  });

  it.each([
    ['running', 'running', 'running'],
    ['queued', 'pending', 'queued'],
    ['paused', 'pending', 'paused'],
  ] as const)('protects an older job retried in place while %s', (jobState, itemState, state) => {
    const fresh = job('new', 'failed', [item(0, 'a', 'failed')]);
    const retried = job('old', jobState, [item(1, 'a', itemState)]);
    const pages = pageProgress(episode(), [fresh, retried]);
    expect(pages.get('a')).toMatchObject({ state, jobId: 'old', idx: 1 });
    expect(failureSummary(pages, [fresh, retried])).toBeNull();
  });

  it('keeps an unresolved candidate visible across adopted takes and later attempts', () => {
    const old = job('old', 'blocked', [
      item(0, 'a', 'complete'),
      item(1, 'a', 'uncertain'),
      item(2, 'b', 'pending'),
      item(3, 'b', 'uncertain'),
    ]);
    const fresh = job('new', 'failed', [item(0, 'a', 'failed')]);
    const pages = pageProgress(episode(['a']), [fresh, old]);
    expect(pages.get('a')).toMatchObject({
      state: 'uncertain',
      asset: 'asset-a',
      jobId: 'old',
      idx: 1,
    });
    expect(pages.get('b')).toMatchObject({ state: 'uncertain', jobId: 'old', idx: 3 });
    expect(failureSummary(pages, [fresh, old])).toBeNull();
  });
});

describe('failureSummary', () => {
  it('retries only failed candidates of the current job, excluding unresolved frames', () => {
    const mixed = job('mixed', 'blocked', [
      item(0, 'a', 'complete'),
      { ...item(1, 'a', 'failed'), epoch: 5 },
      { ...item(2, 'a', 'failed'), epoch: 3 },
      item(3, 'b', 'uncertain'),
      item(4, 'b', 'failed'),
    ]);
    expect(failureSummary(pageProgress(episode(), [mixed]), [mixed])).toMatchObject({
      count: 1,
      jobId: 'mixed',
      retries: [
        { id: 'mixed', indexes: [1, 2], expected_state: 'failed', expected_epochs: { 1: 5, 2: 3 } },
      ],
    });
  });
  it('groups failed candidates by the current job for each scene', () => {
    const newer = job('newer', 'failed', [item(2, 'a', 'failed')]);
    const older = job('older', 'failed', [item(0, 'a', 'failed'), item(1, 'b', 'failed')]);
    const jobs = [newer, older];
    expect(failureSummary(pageProgress(episode(), jobs), jobs)).toMatchObject({
      count: 2,
      retries: [
        { id: 'newer', indexes: [2] },
        { id: 'older', indexes: [1] },
      ],
    });
  });
  it('summarises failed scenes and the job that paused itself', () => {
    const held = job(
      'j',
      'paused',
      [
        item(0, 'a', 'failed', 'refused'),
        item(1, 'b', 'failed', 'refused'),
        item(2, 'c', 'pending'),
      ],
      { error: '连续失败 3 项，已暂停。' },
    );
    const pages = pageProgress(episode(), [held]);
    expect(failureSummary(pages, [held])).toEqual({
      count: 2,
      kind: 'unreachable',
      message: 'refused',
      jobId: 'j',
      idx: 0,
      retries: [
        { id: 'j', indexes: [0, 1], expected_state: 'failed', expected_epochs: { 0: 1, 1: 1 } },
      ],
    });
  });

  it('keeps the original failure separate from a different paused job', () => {
    const paused = job('held', 'paused', [item(0, 'b', 'pending')], { error: '暂停原因' });
    expect(failureSummary(pageProgress(episode(), [paused]), [paused])).toBeNull();
    const jobs = [paused, job('original', 'failed', [item(1, 'a', 'failed', 'HTTP 400')])];
    expect(failureSummary(pageProgress(episode(), jobs), jobs)).toMatchObject({
      jobId: 'original',
      message: 'HTTP 400',
    });
  });

  it('keeps blocked dependents paused and never retries a locked panel', () => {
    const ep = episode();
    ep.panels[0].locked = true;
    const jobs = [
      job('failed', 'failed', [
        item(0, 'a', 'failed'),
        {
          ...item(1, 'b', 'skipped'),
          error: { kind: 'dependency_blocked', message: '前置分幕尚未完成' },
        },
      ]),
    ];
    const pages = pageProgress(ep, jobs);
    expect(pages.get('b')).toMatchObject({ state: 'paused', jobId: 'failed' });
    expect(failureSummary(pages, jobs)).toMatchObject({ retries: [] });
  });

  it('does not merge matching panel IDs belonging to different chapters', () => {
    const other = job('other', 'blocked', [item(0, 'a', 'uncertain')], { owner: 'other' });
    expect(pageProgress(episode(), [other]).get('a')?.state).toBe('standby');
  });

  it('is null when nothing needs attention', () => {
    const ok = job('j', 'completed', [item(0, 'a', 'complete')]);
    expect(failureSummary(pageProgress(episode(['a']), [ok]), [ok])).toBeNull();
  });
});

describe('errorCategory', () => {
  it('maps engine error kinds to the settings that fix them', () => {
    expect(errorCategory('unreachable')).toBe('connection');
    expect(errorCategory('rejected')).toBe('workflow');
    expect(errorCategory('cloud_error')).toBe('channel');
    expect(errorCategory('rate_limited')).toBe('rate');
    expect(errorCategory('guard')).toBe('other');
  });
});
