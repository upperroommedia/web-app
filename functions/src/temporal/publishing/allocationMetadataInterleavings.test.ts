import type { Transaction } from 'firebase-admin/firestore';
import type { PrivatePublishingIntent } from './types';

const mockEvents: string[] = [];
const mockRecords = new Map<string, Record<string, unknown>>();
let mockDeletionPlan: any;
function mockReference(path: string): any {
  return {
    path,
    id: path.split('/').pop(),
    collection: (name: string) => mockReference(`${path}/${name}`),
    doc: (id: string) => mockReference(`${path}/${id}`),
    get: async () =>
      path.endsWith('/sermonLists')
        ? {
            docs: [...mockRecords]
              .filter(([key]) => key.startsWith(`${path}/`))
              .map(([key, data]) => ({ id: key.split('/').pop(), ref: mockReference(key), data: () => data })),
          }
        : {
            exists: mockRecords.has(path),
            data: () => mockRecords.get(path),
            get: (key: string) => key.split('.').reduce<any>((value, part) => value?.[part], mockRecords.get(path)),
          },
  };
}
const mockDb = { doc: mockReference, collection: mockReference };
jest.mock('@upperroom/shared/firebase/firebaseAdmin', () => ({
  __esModule: true,
  default: {
    firestore: () => mockDb,
    storage: () => ({ bucket: () => ({ name: 'urm-app.firebasestorage.app', file: () => ({}) }) }),
    auth: () => ({ getUser: async () => ({ uid: 'actor', customClaims: { role: 'admin' } }) }),
  },
}));
jest.mock('../../providerSandbox/http', () => ({
  __esModule: true,
  default: jest.fn(),
  currentSandboxProfile: () => ({ mode: 'sandbox' }),
}));
jest.mock('../../uploadToSubsplash', () => ({ uploadToSubsplashDomain: jest.fn() }));
jest.mock('../../uploadToSoundCloud', () => ({ uploadToSoundCloudDomain: jest.fn() }));
jest.mock('../../createNewSubsplashList', () => ({ createNewSubsplashList: jest.fn() }));
jest.mock('../../createSeries', () => ({ createSeriesDomain: jest.fn() }));
jest.mock('../../addToList', () => ({ addToListDomain: jest.fn() }));
jest.mock('../../removeFromList', () => ({ removeFromListDomain: jest.fn() }));
jest.mock('../../bulkAddToSeries', () => ({ bulkAddToSeriesDomain: jest.fn() }));
jest.mock('../../removeFromSeries', () => ({ removeFromSeriesDomain: jest.fn() }));
jest.mock('../../editSubsplashSermon', () => ({ editSubsplashSermonDomain: jest.fn() }));
jest.mock('../../editSoundCloudSermon', () => ({ editSoundCloudSermonDomain: jest.fn() }));
jest.mock('../../subsplashUtils', () => ({ authenticateSubsplash: jest.fn(), createAxiosConfig: jest.fn() }));
jest.mock('../../soundcloudClient', () => ({
  getAuthenticatedSoundCloudAccountId: jest.fn(async () => 'soundcloud:users:42'),
  formatTagList: jest.fn(() => 'synthetic-tags'),
}));
jest.mock('../../soundcloudSecrets', () => ({
  runWithSoundCloudAccessToken: jest.fn((run: (token: string) => unknown) => run('synthetic-token')),
}));
jest.mock('../../helpers/seriesHelpers', () => ({ getSeriesItems: jest.fn() }));
jest.mock('../../helpers/seriesRemoteState', () => ({ createSeriesMediaItemMembershipHash: jest.fn() }));
jest.mock('../../helpers/publishedListDrift', () => ({ auditPublishedListDrift: jest.fn() }));
jest.mock('../../locks/withSubsplashLocks', () => ({ withSubsplashLocks: jest.fn() }));
jest.mock('./providerDeletion', () => ({
  deletePublishingSubsplashMedia: jest.fn(async () => {
    mockEvents.push('delete-media');
    return { provider: 'subsplash', remoteId: 'media', absenceConfirmed: true };
  }),
  deletePublishingSoundCloudTrack: jest.fn(async () => {
    mockEvents.push('delete-track');
    return { provider: 'soundcloud', remoteId: 'track', absenceConfirmed: true };
  }),
}));
jest.mock('../../helpers/sermonDeletionMirrors', () => ({
  SERMON_DELETION_MIRROR_PLANS: 'temporalSermonDeletionMirrorPlans',
  prepareSermonDeletionMirrors: jest.fn(async (_db, input) => {
    mockEvents.push('capture');
    mockDeletionPlan = { ...input.ref, sermonId: input.sermonId, operation: input.operation, planId: 'plan' };
    mockRecords.set('temporalSermonDeletionMirrorPlans/plan', {
      state: 'captured',
      verifications: input.verifications,
    });
  }),
  loadSermonDeletionMirrorPlan: jest.fn(async () => mockDeletionPlan),
  validateSermonDeletionEffectsForClosing: jest.fn(async () => {
    mockEvents.push('source-closure-proof');
  }),
  removeSermonDeletionMirrors: jest.fn(async () => {
    mockEvents.push('mirrors-completed');
    mockRecords.delete('sermons/sermon');
    mockRecords.set('temporalSermonDeletionMirrorPlans/plan', {
      ...mockRecords.get('temporalSermonDeletionMirrorPlans/plan'),
      state: 'completed',
    });
  }),
}));
jest.mock('../../../../packages/orchestration/src/provider-usage', () => ({
  prepareDesiredProviderDeletions: jest.fn(),
  prepareDesiredProviderDeletionSettlement: jest.fn(
    async (_tx, _db, input) => () => mockEvents.push(`index-settle-${input.resource.provider}`)
  ),
}));
// These cases are about tags. Without a per-list format, lists go through addToListDomain above.
jest.mock('./listDestinationAuthority', () => ({ chooseListDestinationFormat: jest.fn() }));
jest.mock('./providerReadiness', () => ({ isSubsplashMediaPlayable: jest.fn(async () => true) }));
jest.mock('./settlePublishingDeletionReceipts', () => ({ settlePublishingDeletionReceipts: jest.fn() }));
jest.mock('./cancellation', () => ({}));
jest.mock('./audioReplacement', () => ({}));
jest.mock('./providerMutationGuard', () => ({
  providerMutationFingerprint: jest.requireActual('./providerMutationGuard').providerMutationFingerprint,
  listProviderMutationSessionsForJob: jest.fn(),
  PROVIDER_MUTATION_SESSIONS: 'temporalProviderMutationSessions',
}));
jest.mock('./durableOperationContext', () => ({
  timePublishing: <T>(_phase: string, run: () => Promise<T>) => run(),
  isDurablePublishingOperation: () => true,
  getDurablePublishingJobId: () => 'list-job',
  runDurableTransaction: jest.fn(),
  runPublishingProviderMutation: jest.fn(),
  beginProviderMutationPlan: jest.fn(async () => {
    mockEvents.push('acquire');
  }),
  publishingMutationRequestFingerprint: jest.fn(() => 'f'.repeat(64)),
  releaseCanonicalProviderBindingsForCurrentJob: jest.fn(async () => mockEvents.push('release-bindings')),
  prepareProviderMutationEffectsClosed: jest.fn(async (tx, input) => {
    mockEvents.push('effects-proof');
    await input.validateSourceEffects(tx);
    return { commit: () => mockEvents.push('effects-closed') };
  }),
  markPublishingCritical: jest.fn(async () => mockEvents.push('critical')),
  prepareAcknowledgedProjectionPlan: jest.fn(async () => ({
    projectionDigest: 'f'.repeat(64),
    commit: () => mockEvents.push('freeze'),
  })),
  abortProviderMutationPlan: jest.fn(async () => {
    mockEvents.push('abort');
  }),
  prepareProviderMutationPlanCommit: jest.fn(async () => {
    mockEvents.push('proof-read');
    return {
      alreadyCommitted: false,
      commit: () => {
        mockEvents.push('settle');
      },
    };
  }),
}));
jest.mock('./mutationResourcePlan', () => ({
  buildPublishingMutationResourcePlan: jest.fn(async ({ logicalStep }) => ({
    operation: `job:${logicalStep}`,
    resources: [{ provider: 'subsplash', account: 'account', resourceType: 'media', resourceId: 'media' }],
    graphFingerprint: 'graph',
    structureFingerprint: 'graph',
    canonicalPaths: [],
  })),
  assertMutationResourcePlanCurrent: jest.fn(async () => {
    mockEvents.push('revalidate');
  }),
}));
jest.mock('./updateMembership', () => ({
  reconcilePublishingUpdateMemberships: jest.fn(),
  commitPublishingUpdateMemberships: jest.fn(),
}));

import { addToListDomain } from '../../addToList';
import { completeSubsplashUploadTags } from '../../helpers/subsplashUploadTags';
import { createFirebasePublishingDependencies } from './firebaseDependencies';
import { uploadEditorialFingerprint, uploadProviderMetadataFingerprint } from '../../helpers/subsplashUploadMetadata';
import { capturePublishingAllocationSource } from './allocationBarrier';
import { readPublishingAudioUrl } from '../../storageDownloadUrl';
import { uploadToSubsplashDomain } from '../../uploadToSubsplash';
import { editSubsplashSermonDomain } from '../../editSubsplashSermon';
import { editSoundCloudSermonDomain } from '../../editSoundCloudSermon';
import providerHttp from '../../providerSandbox/http';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import { createAxiosConfig } from '../../subsplashUtils';
import {
  beginProviderMutationPlan,
  prepareAcknowledgedProjectionPlan,
  runDurableTransaction,
  runPublishingProviderMutation,
} from './durableOperationContext';
import { providerReceiptId } from './providerReceipts';
jest.mock('../../storageDownloadUrl', () => ({
  readPublishingAudioUrl: jest.fn(async () => 'https://synthetic.invalid/audio'),
}));
const ref = { projectId: 'project', jobId: 'list-job' },
  editRef = { projectId: 'project', jobId: 'edit-job' };
function source() {
  return {
    title: 'Original title',
    subtitle: 'Original subtitle',
    description: 'Original description',
    dateMillis: 1,
    speakers: [],
    topics: [],
    images: [],
    editedAtMillis: 1,
    audioArtifacts: { finalPath: 'audio/original' },
  };
}
function intent(action: 'publish' | 'update' = 'publish'): PrivatePublishingIntent {
  const sermon = source();
  return {
    sermonId: 'sermon',
    actorUid: 'actor',
    generation: 1,
    action,
    destinations: { listIds: ['list'], soundcloud: false },
    payload: {
      sermon,
      allocationSource: capturePublishingAllocationSource(sermon),
      audioStoragePath: 'audio/original',
      processAudio: false,
      ...(action === 'update' ? { patch: { title: 'Edited title' }, hasMembershipSelection: false } : {}),
    },
  };
}
function factory() {
  const writes: Array<() => void> = [];
  const tx = {
    get: async (target: any) => target.get(),
    set: (target: any, value: any) => writes.push(() => mockRecords.set(target.path, { ...value })),
    create: (target: any, value: any) =>
      writes.push(() => {
        if (mockRecords.has(target.path)) throw Error('exists');
        mockRecords.set(target.path, { ...value });
      }),
    update: (target: any, patch: any) => writes.push(() => Object.assign(mockRecords.get(target.path)!, patch)),
  } as unknown as Transaction;
  const store = {
    getSourceStepIds: () => ['subsplash-media'],
    loadIntent: jest.fn(),
    assertCurrent: jest.fn(),
    recordStep: jest.fn(),
    markCritical: jest.fn(),
    beginProviderMutationPlan: jest.fn(),
    runPublishingProviderMutation: jest.fn(),
    prepareProviderMutationPlanCommit: jest.fn(),
    prepareAcknowledgedProjectionPlan: jest.fn(),
    abortProviderMutationPlan: jest.fn(),
    prepareProviderMutationEffectsClosed: jest.fn(),
    commitCurrent: async (_ref: any, mutate: (tx: Transaction) => Promise<void>) => {
      writes.length = 0;
      try {
        await mutate(tx);
        for (const write of writes) write();
      } finally {
        writes.length = 0;
      }
    },
    leaseAudio: jest.fn(),
    releaseAudio: jest.fn(async () => ({ released: true })),
  };
  return { store, deps: createFirebasePublishingDependencies(store) };
}
beforeEach(() => {
  jest.clearAllMocks();
  mockRecords.clear();
  mockRecords.set('sermons/sermon', source());
});
function originalAck(operationKey: string) {
  const receiptId = providerReceiptId(operationKey, 'subsplash-media-item'),
    head = {
      operationKey,
      receiptId,
      executionId: 'original-sdk-execution',
      state: 'confirmed',
      result: { id: 'original-media' },
    };
  mockRecords.set(`temporalProviderReceipts/${receiptId}`, head);
  mockRecords.set('durableActivityExecutions/original-create', head);
  return { receiptId, head };
}
test('does not start Subsplash allocation when the source transport cannot be opened', async () => {
  const f = factory();
  jest.mocked(readPublishingAudioUrl).mockRejectedValueOnce(new Error('The retained audio generation changed.'));
  await expect(f.deps.ensureSubsplashMedia(ref, intent())).rejects.toThrow('The retained audio generation changed.');
  expect(uploadToSubsplashDomain).not.toHaveBeenCalled();
  expect([...mockRecords.keys()].some((path) => path.startsWith('temporalPublishingAllocations/'))).toBe(false);
});
test('factory cannot bind an original positive create result after the captured sermon source changes', async () => {
  const f = factory(),
    originalIntent = intent();
  let evidence: ReturnType<typeof originalAck> | undefined;
  jest.mocked(uploadToSubsplashDomain).mockImplementationOnce(async (input: any, adapter: any) => {
    await adapter.beforeCreateMedia();
    evidence = originalAck(input.operationKey);
    mockRecords.set('sermons/sermon', { ...source(), title: 'Concurrent edit without timestamp change' });
    await adapter.commitCreatedMedia({ id: 'original-media' });
    return { id: 'original-media' };
  });
  await expect(f.deps.ensureSubsplashMedia(ref, originalIntent)).rejects.toMatchObject({
    code: 'PUBLISHING_ALLOCATION_SOURCE_CHANGED',
  });
  expect(mockRecords.get('sermons/sermon')).toMatchObject({ title: 'Concurrent edit without timestamp change' });
  expect(mockRecords.get('sermons/sermon')).not.toHaveProperty('subsplashId');
  const marker = [...mockRecords].find(([path]) => path.startsWith('temporalPublishingAllocations/'))?.[1];
  expect(marker).toMatchObject({
    state: 'allocating',
    ownerJobId: ref.jobId,
    source: originalIntent.payload.allocationSource,
  });
  expect(mockRecords.get(`temporalProviderReceipts/${evidence!.receiptId}`)).toEqual(evidence!.head);
  expect(mockRecords.get('durableActivityExecutions/original-create')).toEqual(evidence!.head);
  expect(uploadToSubsplashDomain).toHaveBeenCalledTimes(1);
  expect(f.store.releaseAudio).not.toHaveBeenCalled();
});
describe('the app link of a published sermon', () => {
  const link = 'sermonLinks/sermon';
  const publish = async (created: { id: string; short_code?: unknown; deleted_at?: unknown }) => {
    const f = factory();
    jest.mocked(uploadToSubsplashDomain).mockImplementationOnce(async (input: any, adapter: any) => {
      await adapter.beforeCreateMedia();
      originalAck(input.operationKey);
      await adapter.commitCreatedMedia(created);
      return created;
    });
    await f.deps.ensureSubsplashMedia(ref, intent());
    // The sermon never carries the code, so nothing that copies or compares sermons can see it.
    expect(mockRecords.get('sermons/sermon')).toMatchObject({ subsplashId: created.id });
    expect(mockRecords.get('sermons/sermon')).not.toHaveProperty('shortCode');
    return f;
  };
  it('is saved with the new Subsplash item and survives a repeated publish that reuses it', async () => {
    const f = await publish({ id: 'original-media', short_code: 't3cm6f5' });
    const saved = { subsplashId: 'original-media', shortCode: 't3cm6f5' };
    expect(mockRecords.get(link)).toEqual(saved);
    await f.deps.ensureSubsplashMedia(ref, intent());
    expect(uploadToSubsplashDomain).toHaveBeenCalledTimes(1);
    expect(mockRecords.get(link)).toEqual(saved);
  });
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['not text', 1234567],
    ['a path', '../admin'],
    ['a URL', 'https://example.test/t3cm6f5'],
    ['too long', 'a'.repeat(200)],
  ])('is left out without failing the publish when the code is %s', async (_name, short_code) => {
    await publish({ id: 'original-media', short_code });
    expect(mockRecords.has(link)).toBe(false);
  });
  it('is left out when Subsplash marks the item as deleted', async () => {
    await publish({ id: 'original-media', short_code: 't3cm6f5', deleted_at: '2026-12-31T00:00:00Z' });
    expect(mockRecords.has(link)).toBe(false);
  });
  it('leaves a record of an earlier item naming that item when the new one has no code', async () => {
    mockRecords.set(link, { subsplashId: 'earlier-media', shortCode: 'old1234' });
    await publish({ id: 'original-media' });
    expect(mockRecords.get(link)).toEqual({ subsplashId: 'earlier-media', shortCode: 'old1234' });
  });
});
test('ordinary readiness cannot pass a pending or missing required tag checkpoint', async () => {
  const f = factory(),
    request = intent();
  request.payload.sermon = { ...source(), topics: ['One'] };
  mockRecords.set('sermons/sermon', { ...source(), subsplashId: 'original-media' });
  await expect(f.deps.awaitSubsplashReady(ref, request)).rejects.toMatchObject({
    code: 'PUBLISHING_PROVIDER_REPAIR_REQUIRED',
  });
  mockRecords.set('subsplashPendingUploadTags/sermon', {
    mediaItemId: 'original-media',
    state: 'durable_acknowledged',
    desiredTags: ['topic:One'],
  });
  await expect(f.deps.awaitSubsplashReady(ref, request)).rejects.toMatchObject({
    code: 'PUBLISHING_PROVIDER_REPAIR_REQUIRED',
  });
  expect(providerHttp).not.toHaveBeenCalled();
  expect(beginProviderMutationPlan).not.toHaveBeenCalled();
});

test('a fresh publishing job repairs the original media with its own guarded PATCH after allocation was committed', async () => {
  const f = factory();
  const original = intent();
  const sermon = { ...source(), topics: ['Original'] };
  mockRecords.set('sermons/sermon', sermon);
  original.payload.sermon = sermon;
  original.payload.allocationSource = capturePublishingAllocationSource(sermon);
  jest.mocked(uploadToSubsplashDomain).mockImplementationOnce(async (_input, callbacks) => {
    await callbacks!.beforeCreateMedia!();
    await callbacks!.commitCreatedMedia({ id: 'original-media' });
    throw new Error('Interrupted before tag repair');
  });
  await expect(f.deps.ensureSubsplashMedia(ref, original)).rejects.toThrow('Interrupted before tag repair');
  expect(mockRecords.get('sermons/sermon')?.subsplashId).toBe('original-media');
  const checkpoint = 'subsplashPendingUploadTags/sermon';
  expect(mockRecords.get(checkpoint)).toMatchObject({
    state: 'pending',
    mediaItemId: 'original-media',
    desiredTags: ['topic:Original'],
  });

  const next = { ...ref, jobId: 'fresh-click' };
  jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
  jest.mocked(runDurableTransaction).mockImplementation(async (_db, mutate) => {
    let result: any;
    await f.store.commitCurrent(next, async (tx) => {
      result = await mutate(tx);
    });
    return result;
  });
  jest.mocked(createAxiosConfig).mockImplementation((url, _token, method, data) => ({ url, method, data }));
  let tags = ['custom:Keep'];
  jest.mocked(providerHttp).mockImplementation(async (request: any) => {
    if (request.method === 'PATCH') tags = request.data.tags;
    return { status: 200, data: { id: 'original-media', tags } } as never;
  });
  jest.mocked(runPublishingProviderMutation).mockImplementation(async (request) => {
    const acknowledged = await request.send();
    if (acknowledged.completion !== 'acknowledged') throw new Error('Missing original acknowledgement');
    return acknowledged.result;
  });
  original.payload.sermon = { ...sermon, topics: ['Changed'] };
  await f.deps.ensureSubsplashMedia(next, original);
  expect(uploadToSubsplashDomain).toHaveBeenCalledTimes(1);
  expect(f.store.leaseAudio).toHaveBeenCalledTimes(1);
  expect(tags).toEqual(['custom:Keep', 'topic:Changed']);
  const plan = jest.mocked(prepareAcknowledgedProjectionPlan).mock.calls[0][1];
  expect(plan.operation).toContain('fresh-click');
  expect(plan.requests).toEqual([expect.objectContaining({ step: 'upload-tags', method: 'PATCH' })]);
  expect(runPublishingProviderMutation).toHaveBeenCalledTimes(1);
  expect(mockRecords.get(checkpoint)).toMatchObject({ state: 'verified', requestedTags: ['topic:Changed'] });
});

test('publishes original tags, commits a verified metadata edit, then adds another list without restoring the old tags', async () => {
  const f = factory();
  const mediaId = 'original-media',
    original = intent();
  const sermon = { ...source(), topics: ['Original'] };
  mockRecords.set('sermons/sermon', sermon);
  original.payload.sermon = sermon;
  original.payload.allocationSource = capturePublishingAllocationSource(sermon);
  for (const id of ['list', 'another-list']) mockRecords.set('lists/' + id, { name: id, subsplashId: 'remote-' + id });
  mockRecords.set('durableJobs/' + editRef.jobId, { createdAt: 1000 });

  let tags = ['custom:Keep'];
  const patchedTags: string[][] = [];
  jest.mocked(providerHttp).mockImplementation(async (config: any) => {
    if (config.method === 'PATCH') {
      tags = (typeof config.data === 'string' ? JSON.parse(config.data) : config.data).tags;
      patchedTags.push([...tags]);
    }
    return { status: 200, data: { id: mediaId, tags } } as never;
  });
  jest.mocked(createAxiosConfig).mockImplementation((url, _token, method, data) => ({ url, method, data }));
  jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
  jest.mocked(runDurableTransaction).mockImplementation(async (_db, mutate) => {
    let value: any;
    await f.store.commitCurrent(ref, async (tx) => {
      value = await mutate(tx);
    });
    return value;
  });
  jest.mocked(runPublishingProviderMutation).mockImplementation(async (request) => {
    const ack = await request.send();
    if (ack.completion !== 'acknowledged') throw new Error('Missing acknowledgement');
    return ack.result;
  });
  jest.mocked(uploadToSubsplashDomain).mockImplementationOnce(async (input, callbacks) => {
    await callbacks!.beforeCreateMedia!();
    await callbacks!.commitCreatedMedia({ id: mediaId });
    await completeSubsplashUploadTags(input.lockKey, mediaId, input.operationKey, ['topic:Original']);
    return { id: mediaId };
  });
  jest
    .mocked(editSubsplashSermonDomain)
    .mockImplementationOnce(jest.requireActual('../../editSubsplashSermon').editSubsplashSermonDomain);
  jest
    .mocked(addToListDomain)
    .mockImplementation(async ({ data }) =>
      data.destinationListIds.map((listId) => ({ status: 'success' as const, listId, listItemId: 'item-' + listId }))
    );

  await f.deps.ensureSubsplashMedia(ref, original);
  await f.deps.awaitSubsplashReady(ref, original);
  await f.deps.mutateLists(ref, original);
  await f.deps.commitProjection(ref, original);
  const marker = 'subsplashPendingUploadTags/sermon';
  const verifiedAllocation = { ...mockRecords.get(marker)! };
  expect(verifiedAllocation).toMatchObject({ state: 'verified', desiredTags: ['topic:Original'] });

  const edit = intent('update');
  edit.payload.patch = { topics: ['Edited'] };
  edit.payload.sermon = { ...mockRecords.get('sermons/sermon'), topics: ['Edited'] };
  await f.deps.updateMetadata(editRef, edit);
  await f.deps.commitProjection(editRef, edit);
  expect(mockRecords.get('sermons/sermon')).toMatchObject({ topics: ['Edited'], subsplashId: mediaId });
  expect(mockRecords.get('durableJobIntents/' + editRef.jobId + '/publishingCheckpoints/metadata')).toMatchObject({
    state: 'completed',
    subsplashId: mediaId,
  });

  const later = intent(),
    laterRef = { ...ref, jobId: 'add-another-list' };
  later.payload.sermon = { ...mockRecords.get('sermons/sermon') };
  later.destinations.listIds = ['another-list'];
  await f.deps.ensureSubsplashMedia(laterRef, later);
  await f.deps.awaitSubsplashReady(laterRef, later);
  await f.deps.mutateLists(laterRef, later);
  await f.deps.commitProjection(laterRef, later);
  expect(mockRecords.get('sermons/sermon/sermonLists/another-list')).toMatchObject({
    uploadStatus: { listItemId: 'item-remote-another-list' },
  });
  expect(mockRecords.get(marker)).toEqual(verifiedAllocation);
  expect(patchedTags).toEqual([
    ['custom:Keep', 'topic:Original'],
    ['custom:Keep', 'topic:Edited'],
  ]);
  expect(uploadToSubsplashDomain).toHaveBeenCalledTimes(1);

  for (const unproved of [
    { ...verifiedAllocation, state: 'sending' },
    { ...verifiedAllocation, state: 'durable_acknowledged' },
    { ...verifiedAllocation, verifiedTags: ['topic:Edited'] },
    { ...verifiedAllocation, mediaItemId: 'other-media' },
  ]) {
    mockRecords.set(marker, unproved);
    await expect(f.deps.awaitSubsplashReady(laterRef, later)).rejects.toMatchObject({
      code: 'PUBLISHING_PROVIDER_REPAIR_REQUIRED',
    });
  }
});

const originalLegacyMedia = {
  id: 'original-media',
  app_key: '9XTSHD',
  title: source().title,
  subtitle: source().subtitle,
  summary: source().description,
  date: new Date(source().dateMillis).toISOString(),
  _embedded: { images: [], audio: { id: 'original-audio' } },
};
function legacyUploadFixture() {
  const f = factory(),
    current = { ...ref, projectId: 'urm-app' };
  const audioSource = { bucket: 'urm-app.firebasestorage.app', path: 'audio/original', generation: '100' };
  const sermon = {
    ...source(),
    topics: ['One'],
    audioArtifacts: { finalPath: audioSource.path, finalGeneration: audioSource.generation },
  };
  const original = intent();
  original.payload.sermon = sermon;
  original.payload.allocationSource = capturePublishingAllocationSource(sermon);
  mockRecords.set('sermons/sermon', sermon);
  const path = 'subsplashPendingUploadTags/sermon';
  mockRecords.set(path, {
    mediaItemId: originalLegacyMedia.id,
    audioSource,
    providerAudioId: 'original-audio',
    editorialFingerprint: uploadEditorialFingerprint(sermon, new Date(sermon.dateMillis)),
    providerMetadataFingerprint: uploadProviderMetadataFingerprint(originalLegacyMedia),
    state: 'acknowledged',
    createOperationKey: 'original-legacy-create',
    desiredTags: ['topic:One'],
    expectedTags: ['topic:One'],
    requestedTags: ['topic:One'],
  });
  jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
  jest.mocked(runDurableTransaction).mockImplementation(async (_db, mutate) => {
    let value: any;
    await f.store.commitCurrent(current, async (tx) => {
      value = await mutate(tx);
    });
    return value;
  });
  jest.mocked(createAxiosConfig).mockImplementation((url, _token, method, data) => ({ url, method, data }));
  return { f, current, path, original, audioSource, media: originalLegacyMedia };
}

test.each(['unbound old marker', 'different provider audio', 'different generation', 'verified 404'])(
  'retains the original ID and declines allocation for %s',
  async (scenario) => {
    const { f, current, path, original, audioSource, media } = legacyUploadFixture();
    if (scenario === 'unbound old marker') mockRecords.set(path, { mediaItemId: media.id });
    if (scenario === 'different generation')
      Object.assign(mockRecords.get(path)!, { audioSource: { ...audioSource, generation: '99' } });
    if (scenario === 'verified 404') Object.assign(mockRecords.get(path)!, { state: 'verified' });
    jest.mocked(providerHttp).mockImplementation(async () => {
      if (scenario === 'verified 404')
        throw Object.assign(new Error('Read unavailable'), { isAxiosError: true, response: { status: 404 } });
      return {
        status: 200,
        data: scenario === 'different provider audio' ? { ...media, _embedded: { audio: { id: 'other' } } } : media,
      } as never;
    });
    await expect(f.deps.ensureSubsplashMedia(current, original)).rejects.toThrow();
    expect(mockRecords.get(path)).toMatchObject({ mediaItemId: media.id });
    expect(mockRecords.get('sermons/sermon')).not.toHaveProperty('subsplashId');
    expect(uploadToSubsplashDomain).not.toHaveBeenCalled();
    expect(f.store.leaseAudio).not.toHaveBeenCalled();
  }
);

test.each(['later admitted title', 'changed remote title', 'missing editorial proof', 'missing provider proof'])(
  'declines legacy adoption with identical audio but %s before publication',
  async (scenario) => {
    const { f, current, path, original, media } = legacyUploadFixture();
    if (scenario === 'later admitted title') {
      const changed = { ...mockRecords.get('sermons/sermon')!, title: 'New title', editedAtMillis: 2 };
      mockRecords.set('sermons/sermon', changed);
      original.payload.sermon = changed;
      original.payload.allocationSource = capturePublishingAllocationSource(changed);
    }
    if (scenario === 'missing editorial proof') delete mockRecords.get(path)!.editorialFingerprint;
    if (scenario === 'missing provider proof') delete mockRecords.get(path)!.providerMetadataFingerprint;
    jest.mocked(providerHttp).mockResolvedValue({
      status: 200,
      data: scenario === 'changed remote title' ? { ...media, title: 'Unexpected provider title' } : media,
    } as never);
    await expect(f.deps.ensureSubsplashMedia(current, original)).rejects.toThrow();
    expect(mockRecords.get(path)).toMatchObject({ mediaItemId: media.id, state: 'acknowledged' });
    expect(mockRecords.get('sermons/sermon')).not.toHaveProperty('subsplashId');
    expect(uploadToSubsplashDomain).not.toHaveBeenCalled();
    expect(runPublishingProviderMutation).not.toHaveBeenCalled();
  }
);

test('Temporal adopts the exact legacy audio generation and reads a stale acknowledged PATCH without resending', async () => {
  const { f, current, path, original, media } = legacyUploadFixture();
  let tags: string[] = [];
  jest
    .mocked(providerHttp)
    .mockImplementation(async () => ({ status: 200, data: { ...media, tags, short_code: 'b8wrh3d' } } as never));
  await expect(f.deps.ensureSubsplashMedia(current, original)).rejects.toMatchObject({
    details: { code: 'PUBLISHING_TAG_READBACK_PENDING' },
  });
  expect(mockRecords.get(path)).toMatchObject({ mediaItemId: media.id, state: 'acknowledged', durable: true });
  expect(mockRecords.get('sermons/sermon')).toMatchObject({ subsplashId: media.id });
  expect(mockRecords.get('sermonLinks/sermon')).toEqual({ subsplashId: media.id, shortCode: 'b8wrh3d' });
  tags = ['topic:One'];
  await f.deps.ensureSubsplashMedia(current, original);
  expect(mockRecords.get(path)).toMatchObject({ state: 'verified' });
  expect(uploadToSubsplashDomain).not.toHaveBeenCalled();
  expect(runPublishingProviderMutation).not.toHaveBeenCalled();
});
test('factory final edit rejects a new bound provider after its metadata checkpoint proved provider absence', async () => {
  const f = factory(),
    edit = intent('update');
  await f.deps.updateMetadata(editRef, edit);
  const checkpoint = mockRecords.get(`durableJobIntents/${editRef.jobId}/publishingCheckpoints/metadata`);
  expect(checkpoint).toMatchObject({ state: 'completed', subsplashId: null, soundCloudTrackId: null });
  expect(beginProviderMutationPlan).not.toHaveBeenCalled();
  expect(editSubsplashSermonDomain).not.toHaveBeenCalled();
  expect(editSoundCloudSermonDomain).not.toHaveBeenCalled();
  expect(mockRecords.get('sermons/sermon')?.title).toBe('Original title');
  jest.mocked(uploadToSubsplashDomain).mockImplementationOnce(async (input: any, adapter: any) => {
    await adapter.beforeCreateMedia();
    originalAck(input.operationKey);
    await adapter.commitCreatedMedia({ id: 'original-media' });
    return { id: 'original-media' };
  });
  await f.deps.ensureSubsplashMedia(ref, intent());
  expect(mockRecords.get('sermons/sermon')?.subsplashId).toBe('original-media');
  expect([...mockRecords.values()].find((record) => record.ownerJobId === ref.jobId)).toMatchObject({
    state: 'bound',
    remoteId: 'original-media',
  });
  await expect(f.deps.commitProjection(editRef, edit)).rejects.toMatchObject({
    code: 'PUBLISHING_METADATA_DESTINATIONS_CHANGED',
  });
  expect(mockRecords.get('sermons/sermon')).toMatchObject({ title: 'Original title', subsplashId: 'original-media' });
  expect(mockRecords.get(`durableJobIntents/${editRef.jobId}/publishingCheckpoints/metadata`)).toEqual(checkpoint);
  expect(editSubsplashSermonDomain).not.toHaveBeenCalled();
  expect(editSoundCloudSermonDomain).not.toHaveBeenCalled();
  expect(f.store.releaseAudio).not.toHaveBeenCalled();
});

test('metadata without an image freezes the exact optional-field-free SoundCloud request', async () => {
  mockRecords.set('sermons/sermon', { ...source(), soundCloudTrackId: '123' });
  mockRecords.set(`durableJobs/${editRef.jobId}`, { createdAt: 1000 });
  jest.mocked(editSoundCloudSermonDomain).mockResolvedValueOnce({ soundCloudTrackMissing: false });
  const f = factory();
  const update = intent('update');
  update.payload.sermon = { ...source(), title: 'Edited title' };
  await f.deps.updateMetadata(editRef, update);
  const plan = jest.mocked(prepareAcknowledgedProjectionPlan).mock.calls[0][1];
  const request = plan.requests.find((value) => value.step === 'soundcloud-metadata')!;
  expect(request.target).toEqual({
    provider: 'soundcloud',
    account: 'soundcloud:users:42',
    resourceType: 'track',
    resourceId: '123',
  });
  expect(request.payload).toEqual(jest.mocked(editSoundCloudSermonDomain).mock.calls[0][0].data);
  expect(Object.prototype.hasOwnProperty.call(request.payload, 'imageSource')).toBe(false);
  expect(Object.values(request.payload as Record<string, unknown>).some((value) => value === undefined)).toBe(false);
});
