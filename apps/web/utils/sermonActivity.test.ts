import type { DurableJob } from '@upperroom/contracts/temporal';
import { createSermon } from '../types/Sermon';
import { publicationStatus, publishingJob, trackedSermons, sermonDeletionStatus } from './sermonActivity';
import { reconcileAdminSermonSearchResults } from './sermonSearchResults';
const now = 1000000000;
const base: DurableJob = {
  schemaVersion: 1,
  generation: 1,
  revision: 1,
  jobId: 'job',
  projectId: 'test',
  workflowId: 'workflow',
  requestId: 'req',
  requestedBy: 'me',
  state: 'running',
  kind: 'sermon.publish',
  createdAt: now,
  updatedAt: now,
  actions: [],
  steps: [],
  entity: { type: 'sermon', id: 's' },
};
const sermon = createSermon({ id: 's', numberOfLists: 3, numberOfListsUploadedTo: 2 });
it('only tracks my relevant work, in recency order, with one row per sermon', () => {
  const ignored: DurableJob[] = [
    { ...base, requestedBy: 'other' },
    { ...base, kind: 'search.sync' },
    { ...base, entity: { type: 'image', id: 's' } },
    { ...base, state: 'cancelled' },
  ];
  for (const job of ignored) expect(trackedSermons([job], 'me', now).ids).toEqual([]);
  const jobs = Array.from({ length: 10 }, (_, i) => ({
    ...base,
    entity: { ...base.entity, id: 's' + i },
    createdAt: now + i,
  }));
  expect(trackedSermons([...jobs, ...jobs], 'me', now).ids).toEqual(['s9', 's8', 's7', 's6', 's5']);
  expect(trackedSermons(jobs, undefined, now).ids).toEqual([]);
});
it('bridges the gap from audio to publication and releases completed pins without a refresh', () => {
  const audio: DurableJob = { ...base, state: 'succeeded', kind: 'audio.process' };
  expect(trackedSermons([audio], 'me', now).ids).toEqual(['s']);
  expect(trackedSermons([audio], 'me', now + 300000).ids).toEqual([]);
  expect(trackedSermons([{ ...base, state: 'needs_attention' }], 'me', now + 86400000).ids).toEqual([]);
  expect(trackedSermons([{ ...base, state: 'running' }], 'me', now + 86400000).ids).toEqual(['s']);
});
it('keeps indexed activity at its browse position on every page', () => {
  const first = createSermon({ id: 'first', createdAtMillis: sermon.createdAtMillis + 1 });
  const input = {
    tracked: [sermon],
    algoliaHits: [first, sermon],
    pendingSermons: [sermon],
    pendingSermonsServerConfirmed: true,
    hasSettledResults: true,
    liveSermonsById: { first, s: sermon },
    resolvedLiveSermonIds: new Set(['s', 'first']),
  };
  expect(
    reconcileAdminSermonSearchResults({ ...input, showPendingOverlay: true }).displayRows.map((x) => x.sermon.id)
  ).toEqual(['first', 's']);
  expect(
    reconcileAdminSermonSearchResults({ ...input, showPendingOverlay: false }).displayRows.map((x) => x.sermon.id)
  ).toEqual(['first', 's']);
  expect(
    reconcileAdminSermonSearchResults({ ...input, showPendingOverlay: false, algoliaHits: [] }).displayRows
  ).toEqual([]);
});
it('explains shared list contention without claiming completion or inviting another publish', () => {
  const waiting: DurableJob = {
    ...base,
    state: 'retrying',
    error: { code: 'PUBLISHING_LIST_RESOURCE_BUSY', message: 'Busy', retryable: true },
  };
  const status = publicationStatus(sermon, waiting, false);
  expect(status).toMatchObject({ label: 'Waiting for a shared list…', warning: false, busy: true });
  expect(status?.detail).toContain('2 of 3 lists confirmed');
  expect(status?.detail).toContain('retry automatically');
  expect(publicationStatus(sermon, waiting, true)?.detail).not.toContain('retry automatically');
  expect(publicationStatus(sermon, { ...waiting, state: 'needs_attention' }, false)?.warning).toBe(true);
  expect(publicationStatus(sermon, { ...waiting, error: undefined }, false)?.label).toBe('Retrying publishing…');
});

it.each([
  ['subsplash', 'Subsplash'],
  ['soundcloud', 'SoundCloud'],
] as const)('explains a wait to reach %s without reporting an error', (provider, name) => {
  const waiting: DurableJob = {
    ...base,
    state: 'retrying',
    error: { code: 'PUBLISHING_PROVIDER_WAITING', provider, message: 'Waiting', retryable: true },
  };
  const status = publicationStatus(sermon, waiting, false);
  expect(status).toMatchObject({ label: `Waiting to reach ${name}…`, warning: false, busy: true });
  expect(status?.detail).toContain(
    `We can’t reach ${name} right now. We’ll keep trying for about 30 minutes. You can leave this page.`
  );
  expect(publicationStatus(sermon, { ...waiting, state: 'needs_attention' }, false)?.warning).toBe(true);
});

it('uses destination work for this sermon and never turns uncertainty into success', () => {
  const job: DurableJob = {
    ...base,
    state: 'needs_attention',
    steps: [{ id: 'lists', label: 'lists', state: 'waiting', attempt: 1 }],
  };
  expect(
    publishingJob([{ ...job, entity: { type: 'sermon', id: 'other' } }, { ...job, kind: 'audio.process' }, job], sermon)
  ).toBe(job);
  expect(publicationStatus(sermon, job, false)).toMatchObject({
    uncertainLists: true,
    busy: false,
    detail: expect.stringContaining('2 of 3 lists confirmed'),
  });
  expect(publicationStatus(sermon, job, true)?.detail).not.toContain('confirmed');
  expect(publicationStatus(sermon, { ...job, state: 'succeeded' }, false)).toBeUndefined();
  expect(publicationStatus({ ...sermon, automaticPublication: 'waiting' }, undefined, false)?.label).toBe(
    'Publishing queued'
  );
});

it('confirms deletion only from fresh, matching server evidence', () => {
  const job: DurableJob = { ...base, kind: 'sermon.delete', state: 'succeeded', entity: { type: 'sermon', id: 'one' } };
  const receipt = { jobId: job.jobId, uid: job.requestedBy };
  const checking = { label: 'Checking deletion status…', blocked: true };
  expect(sermonDeletionStatus([], 'one', false, receipt)).toMatchObject(checking);
  expect(sermonDeletionStatus([job], 'one', true, receipt)).toMatchObject(checking);
  expect(sermonDeletionStatus([job], 'other', false, receipt)).toMatchObject(checking);
  expect(sermonDeletionStatus([job], 'one', false, { ...receipt, uid: 'someone-else' })).toMatchObject(checking);
  expect(sermonDeletionStatus([job], 'one', false, { ...receipt, jobId: 'older' })).toMatchObject(checking);
  expect(sermonDeletionStatus([job], 'one', false, receipt)?.label).toBe('Sermon deleted');
  expect(sermonDeletionStatus([{ ...job, state: 'failed' }], 'one', false, receipt)?.blocked).toBe(false);
  expect(sermonDeletionStatus([{ ...job, state: 'cancelled' }], 'one', false, receipt)?.blocked).toBe(false);
  expect(sermonDeletionStatus([{ ...job, state: 'needs_attention' }], 'one', false)?.blocked).toBe(true);
  expect(sermonDeletionStatus([job], 'other', false)).toBeUndefined();
});

it('follows newer publishing generations across listener skew without reviving older work', () => {
  const previous: DurableJob = { ...base, state: 'succeeded' };
  const current: DurableJob = { ...base, jobId: 'next', kind: 'sermon.unpublish', generation: 2 };
  const snapshot = {
    ...sermon,
    activeDurableJobs: { publishing: { jobId: previous.jobId, projectId: previous.projectId } },
  };
  expect(publishingJob([previous, current], snapshot)).toBe(current);
  expect(publishingJob([{ ...current, projectId: 'other' }, previous], snapshot)).toBe(previous);
  const done: DurableJob = { ...current, state: 'succeeded' };
  expect(publishingJob([base, done], snapshot)).toBe(done);
});
