jest.mock('./providerReceipts', () => ({ listProviderReceiptsForJob: jest.fn() }));
import { listProviderReceiptsForJob } from './providerReceipts';
import { createPublishingActivities } from './activities';
import { createSoundCloudReconnectRequiredError } from '../../soundcloudAuthErrors';
import { keepRefusal } from '../../helpers/providerRefusal';
import type { PublishingDomainDependencies, PrivatePublishingIntent } from './types';

const intent: PrivatePublishingIntent = {
  sermonId: 'sermon-1',
  action: 'publish',
  generation: 1,
  actorUid: 'actor',
  payload: { privateUrl: 'https://example.invalid/token=private', description: 'Private description' },
  destinations: { listIds: ['list-1'], seriesId: 'series-1', soundcloud: true },
};
function dependencies(): PublishingDomainDependencies {
  return {
    loadIntent: jest.fn().mockResolvedValue(intent),
    assertCurrent: jest.fn().mockResolvedValue(undefined),
    recordStep: jest.fn().mockResolvedValue(undefined),
    ensureSubsplashMedia: jest.fn().mockResolvedValue(undefined),
    ensureSoundCloudTrack: jest.fn().mockResolvedValue(undefined),
    awaitSubsplashReady: jest.fn().mockResolvedValue(undefined),
    awaitSoundCloudReady: jest.fn().mockResolvedValue(undefined),
    mutateLists: jest.fn().mockResolvedValue(undefined),
    mutateSeries: jest.fn().mockResolvedValue(undefined),
    updateMemberships: jest.fn(),
    replaceAudio: jest.fn().mockResolvedValue(undefined),
    updateMetadata: jest.fn().mockResolvedValue(undefined),
    prepareDeletePlan: jest.fn().mockResolvedValue(undefined),
    deleteProviders: jest.fn().mockResolvedValue(undefined),
    commitProjection: jest.fn().mockResolvedValue(undefined),
    cancelEffects: jest.fn().mockResolvedValue({ state: 'completed' }),
    reconcile: jest.fn().mockResolvedValue(undefined),
  };
}
const refusedCall = (method: string) =>
  Object.assign(new Error('private'), {
    isAxiosError: true,
    config: { url: 'https://core.subsplash.com/builder/v1/lists/private-id', method },
    response: { status: 429, headers: { 'retry-after': '20' } },
  });
describe('waiting for a provider that refuses to answer', () => {
  const ref = { projectId: 'test', jobId: 'job-1' };
  const wait = {
    state: 'failed',
    code: 'PUBLISHING_TRANSIENT',
    waitForProvider: { provider: 'subsplash', retryAfterMs: 20_000 },
  };
  beforeEach(() => {
    (listProviderReceiptsForJob as jest.Mock).mockResolvedValue([]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());
  const run = async (error: unknown, holdsProviderItems?: () => Promise<boolean>) => {
    const deps = { ...dependencies(), holdsProviderItems, mutateLists: jest.fn().mockRejectedValue(error) };
    const result = await createPublishingActivities(deps).applyPublishingLists(ref);
    expect(deps.recordStep).toHaveBeenLastCalledWith(ref, 'lists', result);
    return result;
  };
  it('waits when a read is refused and nothing is held, also behind a friendlier error', async () => {
    const free = async () => false;
    expect(await run(refusedCall('get'), free)).toEqual(wait);
    const wrapped = Object.assign(new Error('failed for list'), { code: 'internal' });
    expect(await run(keepRefusal(wrapped, refusedCall('get')), free)).toEqual(wait);
  });
  it('keeps the usual handling while a list is held, or when that is unknown', async () => {
    const usual = { state: 'failed', code: 'PUBLISHING_TRANSIENT' };
    expect(await run(refusedCall('get'), async () => true)).toEqual(usual);
    expect(await run(refusedCall('get'), async () => Promise.reject(new Error('lookup failed')))).toEqual(usual);
    expect(await run(refusedCall('get'))).toEqual(usual);
  });
  it('never turns a refused write or an uncertain create into a wait', async () => {
    const free = jest.fn(async () => false);
    expect(await run(refusedCall('patch'), free)).toEqual({ state: 'failed', code: 'PUBLISHING_TRANSIENT' });
    const uncertain = Object.assign(new Error('unknown'), { code: 'PROVIDER_MUTATION_UNRESOLVED' });
    expect(await run(keepRefusal(uncertain, refusedCall('get')), free)).toMatchObject({
      state: 'blocked',
      code: 'PROVIDER_MUTATION_UNRESOLVED',
    });
    expect(free).not.toHaveBeenCalled();
  });
});
describe('publishing activity boundary', () => {
  it('exposes only routing references and selections in plan history', async () => {
    const plan = await createPublishingActivities(dependencies()).loadPublishingPlan({
      jobId: 'job-1',
      projectId: 'test',
    });
    expect(plan).toEqual({
      sermonId: 'sermon-1',
      action: 'publish',
      generation: 1,
      lists: true,
      series: true,
      soundcloud: true,
      needsMedia: true,
      requiresAudio: false,
      needsSoundCloud: true,
      requiresMemberships: false,
    });
    expect(JSON.stringify(plan)).not.toContain('private');
  });
  it('recovers interrupted activities from private receipts without blind provider replay', async () => {
    (listProviderReceiptsForJob as jest.Mock).mockResolvedValue([
      { receiptId: 'a'.repeat(64), receipt: { state: 'executing' } },
    ]);
    const deps = dependencies(),
      activities = createPublishingActivities(deps),
      ref = { projectId: 'test', jobId: 'job-1' };
    expect(await activities.recoverPublishingActivityFailure(ref, 'subsplash-media')).toEqual({
      state: 'needs_review',
      code: 'PROVIDER_CREATE_AMBIGUOUS',
      receiptId: 'a'.repeat(64),
    });
    (listProviderReceiptsForJob as jest.Mock).mockResolvedValue([
      { receiptId: 'b'.repeat(64), receipt: { state: 'confirmed' } },
    ]);
    expect(await activities.recoverPublishingActivityFailure(ref, 'memberships')).toEqual({
      state: 'failed',
      code: 'PUBLISHING_TRANSIENT',
    });
    expect(deps.ensureSubsplashMedia).not.toHaveBeenCalled();
    expect(deps.recordStep).toHaveBeenLastCalledWith(ref, 'lists', { state: 'failed', code: 'PUBLISHING_TRANSIENT' });
    // A write that can never succeed is not run again.
    const refused = { state: 'failed', code: 'PUBLISHING_OPERATION_FAILED' };
    expect(await activities.recoverPublishingActivityFailure(ref, 'memberships', 'OPERATION_INVALID')).toEqual(refused);
    expect(deps.recordStep).toHaveBeenLastCalledWith(ref, 'lists', refused);
  });
  it('blocks interrupted work when scoped receipt evidence is unavailable', async () => {
    (listProviderReceiptsForJob as jest.Mock).mockRejectedValue(new Error('private datastore failure'));
    const deps = dependencies();
    expect(
      await createPublishingActivities(deps).recoverPublishingActivityFailure(
        { projectId: 'test', jobId: 'job-1' },
        'metadata'
      )
    ).toEqual({ state: 'blocked', code: 'PUBLISHING_PROVIDER_REPAIR_REQUIRED' });
    expect(deps.updateMetadata).not.toHaveBeenCalled();
  });
  it('retries sanitized transport failures while keeping an ambiguous create under review', async () => {
    const deps = dependencies();
    (deps.awaitSubsplashReady as jest.Mock).mockRejectedValue({
      code: 'ECONNABORTED',
      response: { status: 503, headers: { secret: 'private' } },
    });
    expect(
      await createPublishingActivities(deps).checkPublishingMediaReady({ jobId: 'job-1', projectId: 'test' })
    ).toEqual({ state: 'failed', code: 'PUBLISHING_TRANSIENT' });
    (deps.ensureSubsplashMedia as jest.Mock).mockRejectedValue({
      code: 'ECONNABORTED',
      details: { reason: 'PROVIDER_RESULT_AMBIGUOUS' },
    });
    expect(await createPublishingActivities(deps).ensurePublishingMedia({ jobId: 'job-1', projectId: 'test' })).toEqual(
      { state: 'needs_review', code: 'PROVIDER_CREATE_AMBIGUOUS' }
    );
  });
  it('retries Firestore contention, which arrives as a gRPC number, and logs the cause without its message', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const deps = dependencies(),
      ref = { jobId: 'job-1', projectId: 'test' };
    try {
      for (const [grpc, code] of [
        [10, 'PUBLISHING_TRANSIENT'],
        [14, 'PUBLISHING_TRANSIENT'],
        [3, 'PUBLISHING_OPERATION_FAILED'],
        [7, 'PUBLISHING_OPERATION_FAILED'],
      ]) {
        (deps.mutateLists as jest.Mock).mockRejectedValue(Object.assign(new Error('private detail'), { code: grpc }));
        expect(await createPublishingActivities(deps).applyPublishingLists(ref)).toEqual({ state: 'failed', code });
        expect(JSON.parse(warn.mock.calls.pop()![0])).toEqual({
          event: 'publishing_step_failed',
          jobId: 'job-1',
          step: 'lists',
          code,
          errorName: 'Error',
          errorCode: grpc,
        });
      }
    } finally {
      warn.mockRestore();
    }
  });
  it('checks active revision before performing a provider mutation', async () => {
    const deps = dependencies();
    (deps.assertCurrent as jest.Mock).mockRejectedValue(
      Object.assign(new Error('superseded'), { code: 'PUBLISHING_SUPERSEDED' })
    );
    await expect(
      createPublishingActivities(deps).ensurePublishingMedia({ jobId: 'job-1', projectId: 'test' })
    ).resolves.toEqual({ state: 'blocked', code: 'PUBLISHING_SUPERSEDED' });
    expect(deps.ensureSubsplashMedia).not.toHaveBeenCalled();
  });
  it('preserves confirmed receipt evidence after create acknowledgement and actor revocation without another provider effect', async () => {
    const deps = dependencies(),
      ref = { projectId: 'test', jobId: 'job-1' },
      receiptId = 'c'.repeat(64);
    (listProviderReceiptsForJob as jest.Mock).mockResolvedValue([{ receiptId, receipt: { state: 'confirmed' } }]);
    (deps.ensureSubsplashMedia as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Permission changed'), { code: 'PERMISSION_CHANGED' })
    );
    expect(await createPublishingActivities(deps).ensurePublishingMedia(ref)).toEqual({
      state: 'blocked',
      code: 'PUBLISHING_PERMISSION_CHANGED',
      receiptId,
    });
    expect(deps.ensureSubsplashMedia).toHaveBeenCalledTimes(1);
    (deps.assertCurrent as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Permission changed'), { code: 'PERMISSION_CHANGED' })
    );
    expect(await createPublishingActivities(deps).recoverPublishingActivityFailure(ref, 'subsplash-media')).toEqual({
      state: 'failed',
      code: 'PUBLISHING_TRANSIENT',
    });
    expect(deps.ensureSubsplashMedia).toHaveBeenCalledTimes(1);
  });
  it('records an ambiguous create as review required without leaking provider messages', async () => {
    const deps = dependencies();
    (deps.ensureSubsplashMedia as jest.Mock).mockRejectedValue(
      Object.assign(new Error('secret transport payload'), { code: 'PROVIDER_CREATE_AMBIGUOUS' })
    );
    const result = await createPublishingActivities(deps).ensurePublishingMedia({ jobId: 'job-1', projectId: 'test' });
    expect(result).toEqual({ state: 'needs_review', code: 'PROVIDER_CREATE_AMBIGUOUS' });
    expect(deps.recordStep).toHaveBeenCalledWith({ jobId: 'job-1', projectId: 'test' }, 'subsplash-media', result);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(deps.ensureSubsplashMedia).toHaveBeenCalledTimes(1);
  });
  it('retries while a list row still names a track that another task is removing', async () => {
    const deps = dependencies();
    (deps.mutateLists as jest.Mock).mockRejectedValue(new Error('PROVIDER_RESOURCE_CLEANUP_RESERVED'));
    expect(
      await createPublishingActivities(deps).applyPublishingLists({ projectId: 'test', jobId: 'job-1' })
    ).toMatchObject({ state: 'failed', code: 'PUBLISHING_TRANSIENT' });
  });
  it('keeps a permanently aborted graph change blocked for a fresh intent instead of replaying it', async () => {
    const deps = dependencies();
    (deps.mutateLists as jest.Mock).mockRejectedValue(
      Object.assign(new Error('canonical graph changed'), { code: 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT' })
    );
    expect(await createPublishingActivities(deps).applyPublishingLists({ projectId: 'test', jobId: 'job-1' })).toEqual({
      state: 'blocked',
      code: 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT',
    });
    expect(deps.mutateLists).toHaveBeenCalledTimes(1);
  });
  it('keeps a definitive SoundCloud grant failure actionable without exposing provider error details', async () => {
    const deps = dependencies();
    (deps.ensureSoundCloudTrack as jest.Mock).mockRejectedValue(
      createSoundCloudReconnectRequiredError('private runtime error', { error: 'invalid_grant' })
    );
    const ref = { jobId: 'job-1', projectId: 'test' };
    const result = await createPublishingActivities(deps).ensurePublishingSoundCloud(ref);
    expect(result).toEqual({ state: 'blocked', code: 'SOUNDCLOUD_RECONNECT_REQUIRED' });
    expect(deps.recordStep).toHaveBeenCalledWith(ref, 'soundcloud-track', result);
    expect(JSON.stringify(result)).not.toContain('private');
  });
  it('records completion only after the provider and projection adapter returns', async () => {
    const deps = dependencies();
    const order: string[] = [];
    (deps.ensureSoundCloudTrack as jest.Mock).mockImplementation(async () => {
      order.push('provider+projection');
    });
    (deps.recordStep as jest.Mock).mockImplementation(async () => {
      order.push('receipt');
    });
    expect(
      await createPublishingActivities(deps).ensurePublishingSoundCloud({ jobId: 'job-1', projectId: 'test' })
    ).toEqual({ state: 'completed' });
    expect(order).toEqual(['provider+projection', 'receipt']);
  });
});
