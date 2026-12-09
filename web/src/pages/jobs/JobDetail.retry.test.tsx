import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../../i18n';
import { mockFetch, renderWithProviders } from '../../test/utils';
import { JobDetail } from './JobDetail';

afterEach(() => vi.unstubAllGlobals());

it('asks before retrying a canceled item whose upstream result is unknown', async () => {
  const job = {
    id: 'job_1',
    kind: 'fixture',
    title: 'Fixture',
    state: 'canceled',
    items: [{ idx: 0, label: 'Fixture', state: 'canceled', sent: true, attempts: 1 }],
  };
  const calls = mockFetch({
    'GET /api/jobs/job_1': job,
    'POST /api/jobs/job_1/retry': job,
  });
  renderWithProviders(<JobDetail id="job_1" />);
  fireEvent.click(
    await screen.findByRole('button', { name: i18n.t('jobs.retryFailed', { count: 1 }) }),
  );
  expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('jobs.resubmit') }));
  await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
  expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
    indexes: [0],
    confirm_uncertain: true,
  });
});
