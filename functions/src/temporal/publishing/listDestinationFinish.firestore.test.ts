import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { addPublishingListDestination } from '../../addToList';
import { harmlessProviderRefusal } from '../../helpers/providerRefusal';
import { authenticateSubsplash } from '../../subsplashUtils';
import {
  chooseListDestinationFormat,
  listDestinationOperation,
  prepareListDestinationSlot,
} from './listDestinationAuthority';
import { publishListDestinations } from './listDestinations';
import { assertListDestinationPlanCurrent } from './mutationResourcePlan';
import {
  abortUnsentProviderMutationSession,
  acquireProviderMutationSession,
  executeProviderMutationOnce,
  jobHoldsProviderItems,
  providerMutationFingerprint as digest,
  PROVIDER_MUTATION_FACTS,
  PROVIDER_MUTATION_SESSIONS,
  type ProviderMutationSession,
} from './providerMutationGuard';
import {
  ACKNOWLEDGED_PROJECTION_PLANS,
  prepareAcknowledgedProjectionPlan,
  prepareSealedSessionCommit,
} from './criticalAcknowledgedRepair';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import { runDurablePublishingOperation, runPublishingProviderMutation } from './durableOperationContext';
import { waitForRefusingProvider } from './providerWait';
import type { PrivatePublishingIntent } from './types';

let mockDb: Firestore;
jest.mock('@upperroom/shared/firebase/firebaseAdmin', () => ({
  __esModule: true,
  default: { firestore: () => mockDb, app: () => ({ options: {} }) },
}));
jest.mock('../../addToList', () => ({
  addPublishingListDestination: jest.fn(),
  assertSubsplashMediaItemExists: jest.fn(async () => undefined),
}));
jest.mock('../../helpers/publishContinuation', () => ({ preparePublishingContinuation: jest.fn() }));
jest.mock('../../locks/withSubsplashLocks', () => ({
  withSubsplashLocks: jest.fn(async (_keys: string[], run: () => unknown) => run()),
}));
jest.mock('./mutationResourcePlan', () => {
  const actual = jest.requireActual('./mutationResourcePlan');
  return { ...actual, assertListDestinationPlanCurrent: jest.fn(actual.assertListDestinationPlanCurrent) };
});
jest.mock('../../subsplashUtils', () => ({ authenticateSubsplash: jest.fn(async () => 'token') }));

/** Where the process dies or a commit fails during the first attempt. */
type Fault =
  | 'before any request'
  | 'between the two requests'
  | 'after the last request'
  | 'both local commits fail'
  | 'last commit fails'
  | 'last commit response lost'
  | 'last commit repeats after another item was recorded'
  | { write: object };

const emulator = process.env.FIRESTORE_EMULATOR_HOST?.endsWith(':18081') ? describe : describe.skip;
emulator('finishing a list whose Subsplash requests are complete', () => {
  const projectId = process.env.GCLOUD_PROJECT ?? 'urm-app';
  const app = initializeApp({ projectId }, 'list-finish-' + randomUUID());
  const db = getFirestore(app);
  mockDb = db;
  afterAll(() => deleteApp(app));
  const fence = async () => {};
  const aborted = () => Object.assign(new Error('contention'), { code: 10 });

  async function fixture() {
    const nonce = randomUUID();
    const ref = { projectId, jobId: 'finish-' + nonce };
    const listIds = ['a-' + nonce, 'b-' + nonce];
    const mediaId = 'media-' + nonce;
    const batch = db.batch();
    for (const id of listIds) batch.set(db.doc('lists/' + id), { id, name: 'List', subsplashId: 'remote-' + id });
    batch.set(db.doc('sermons/' + nonce), { id: nonce, subsplashId: mediaId });
    batch.set(db.doc('durableJobIntents/' + ref.jobId), {
      ...ref,
      kind: 'sermon.publish',
      generation: 1,
      entity: { type: 'sermon', id: nonce },
      publishingSourceProtocol: 'publishing-source-catalog-v1',
      payload: { destinations: { listIds } },
    });
    await batch.commit();
    const intent: PrivatePublishingIntent = {
      sermonId: nonce,
      action: 'publish',
      generation: 1,
      actorUid: 'u',
      payload: {},
      destinations: { listIds, soundcloud: false },
    };
    const all = await db.runTransaction((tx) =>
      chooseListDestinationFormat(tx, db, ref, { listIds, generation: 1, mediaId })
    );
    const destinations = [all![0]];
    const sessionRef = db
      .collection(PROVIDER_MUTATION_SESSIONS)
      .doc(digest({ ...ref, operation: listDestinationOperation(ref, listIds[0]) }));
    const sends: string[] = [];
    const authorize = jest.fn(fence);

    // Each call is a new process: it holds no session from an earlier attempt.
    async function attempt(fault?: Fault) {
      let session: ProviderMutationSession;
      let localCommits = 0;
      jest.mocked(addPublishingListDestination).mockImplementation(async (remoteId) => {
        if (fault === 'before any request') throw new Error('process died');
        for (const step of ['remove-oldest', 'add-new']) {
          if (fault === 'between the two requests' && step === 'add-new') throw new Error('process died');
          const target = {
            provider: 'subsplash',
            account: 'app:9XTSHD',
            resourceType: 'list',
            resourceId: remoteId,
          } as const;
          const payload = { title: step };
          await db.runTransaction(async (tx) => {
            const plan = await prepareAcknowledgedProjectionPlan(tx, session, {
              requests: [
                { step, method: 'PATCH', target, payload, fingerprint: digest(['PATCH', { target, body: payload }]) },
              ],
              writes: [{ path: 'lists/' + listIds[0], expectedFields: { subsplashId: remoteId }, patch: payload }],
              verifications: [{ ...target, expectedProviderFields: payload }],
              uiStepIds: ['lists'],
              completesActivity: false,
            });
            plan.commit();
          });
          await runPublishingProviderMutation({
            operation: session.scope.operation,
            step,
            method: 'PATCH',
            target,
            payload,
            send: async () => {
              sends.push(step);
              if (typeof fault === 'object') throw fault.write;
              return { completion: 'acknowledged', result: { id: remoteId } };
            },
          });
        }
        if (fault === 'after the last request') throw new Error('process died');
        return { listItemId: 'row' };
      });
      return runDurablePublishingOperation(
        ref.jobId,
        () =>
          publishListDestinations({
            db,
            ref,
            intent,
            mediaId,
            destinations,
            authorize,
            commitCurrent: async (write: (tx: Transaction) => Promise<void>) => {
              localCommits++;
              if (fault === 'both local commits fail') throw aborted();
              if (fault === 'last commit fails' && localCommits === 2) {
                // The whole transaction runs, then its commit loses to contention.
                await db.runTransaction(async (tx) => {
                  await write(tx);
                  throw aborted();
                });
              }
              await db.runTransaction(write);
              if (fault === 'last commit response lost' && localCommits === 2) throw aborted();
              if (fault === 'last commit repeats after another item was recorded' && localCommits === 2) {
                await sessionRef.update({ publishedMediaId: 'other' });
                await db.runTransaction(write);
              }
            },
          }),
        undefined,
        {
          purpose: 'desired',
          beginProviderMutationPlan: async (plan) => {
            session = await acquireProviderMutationSession({
              db,
              scope: { ...ref, operation: plan.operation },
              resources: plan.resources,
              assertCurrentInTransaction: fence,
              prepareAdmission: (tx, existing) => prepareListDestinationSlot(tx, db, ref, plan.operation, existing),
            });
          },
          abortProviderMutationPlan: () =>
            abortUnsentProviderMutationSession({ session, assertCurrentInTransaction: fence }),
          runPublishingProviderMutation: (request) =>
            executeProviderMutationOnce({
              session,
              step: request.step,
              method: request.method,
              payload: { target: request.target, body: request.payload },
              executionId: 'original-execution',
              assertCurrentInTransaction: fence,
              send: request.send,
            }),
          prepareProviderMutationPlanCommit: (tx) =>
            prepareSealedSessionCommit(tx, session, { completesActivity: false }),
        }
      );
    }
    const membership = db.doc(`sermons/${nonce}/sermonLists/${listIds[0]}`);
    async function expectPublished() {
      expect((await sessionRef.get()).data()).toMatchObject({
        state: 'committed',
        publishedDestinationId: listIds[0],
        publishedMediaId: mediaId,
      });
      expect((await membership.get()).get('uploadStatus')).toEqual({ status: 'UPLOADED', listItemId: 'row' });
    }
    async function expectStopped() {
      const before = [...sends];
      jest.mocked(addPublishingListDestination).mockClear();
      await expect(attempt()).rejects.toMatchObject({
        code: 'PROVIDER_MUTATION_UNRESOLVED',
        mutationSessionId: sessionRef.id,
      });
      expect(addPublishingListDestination).not.toHaveBeenCalled();
      expect(sends).toEqual(before);
      expect((await sessionRef.get()).get('state')).toBe('active');
      expect((await membership.get()).exists).toBe(false);
    }
    const wait = (error: unknown) =>
      waitForRefusingProvider(error, 'PUBLISHING_TRANSIENT', () => jobHoldsProviderItems(db, ref));
    return { authorize, attempt, sends, sessionRef, expectPublished, expectStopped, wait };
  }

  test('a crash before any request can publish normally', async () => {
    const f = await fixture();
    await expect(f.attempt('before any request')).rejects.toThrow('process died');
    await f.attempt();
    await f.expectPublished();
    expect(f.sends).toEqual(['remove-oldest', 'add-new']);
  });

  test('contention while checking the plan is retried, but a changed list is not', async () => {
    const f = await fixture();
    jest.mocked(assertListDestinationPlanCurrent).mockRejectedValueOnce(aborted());
    await expect(f.attempt()).rejects.toMatchObject({ code: 10 });
    expect((await f.sessionRef.get()).get('state')).toBe('active');
    expect(f.sends).toEqual([]);
    await f.attempt();
    await f.expectPublished();

    const changed = await fixture();
    jest.mocked(assertListDestinationPlanCurrent).mockRejectedValueOnce(new Error('changed'));
    const stopped = { code: 'PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT' };
    await expect(changed.attempt()).rejects.toMatchObject(stopped);
    await expect(changed.attempt()).rejects.toMatchObject(stopped);
    expect((await changed.sessionRef.get()).get('state')).toBe('aborted');
    expect(changed.sends).toEqual([]);
  });

  test.each<[Fault, string[]]>([
    ['between the two requests', ['remove-oldest']],
    ['after the last request', ['remove-oldest', 'add-new']],
    ['both local commits fail', ['remove-oldest', 'add-new']],
  ])('%s: acknowledged requests alone still stop for review', async (fault, sent) => {
    const f = await fixture();
    await expect(f.attempt(fault)).rejects.toBeDefined();
    expect(f.sends).toEqual(sent);
    const requests = await f.sessionRef.collection('requests').get();
    expect(requests.docs.map((doc) => doc.get('state'))).toEqual(sent.map(() => 'acknowledged'));
    await f.expectStopped();
  });

  test.each<Fault>(['last commit fails', 'last commit response lost'])(
    '%s: a retry finishes without another request',
    async (fault) => {
      const f = await fixture();
      await expect(f.attempt(fault)).rejects.toMatchObject({ code: 10 });
      // The retry itself can also fail before it gets through.
      if (fault === 'last commit fails')
        await expect(f.attempt('both local commits fail')).rejects.toMatchObject({ code: 10 });
      jest.mocked(addPublishingListDestination).mockClear();
      await f.attempt();
      expect(addPublishingListDestination).not.toHaveBeenCalled();
      await f.expectPublished();
      await f.attempt();
      expect(f.sends).toEqual(['remove-oldest', 'add-new']);
    }
  );

  test('finishing from a receipt checks permission again while it holds every list', async () => {
    const f = await fixture();
    await expect(f.attempt('last commit fails')).rejects.toMatchObject({ code: 10 });
    const keys = (await f.sessionRef.get())
      .get('resources')
      .map(({ resourceId }: { resourceId: string }) => 'list:' + resourceId);
    let holding: string[] = [];
    const checkedWith: string[][] = [];
    jest.mocked(withSubsplashLocks).mockImplementation(async (locks, run) => {
      const outer = holding;
      holding = [...outer, ...locks];
      try {
        return await run();
      } finally {
        holding = outer;
      }
    });
    try {
      f.authorize.mockImplementation(async () => void checkedWith.push(holding));
      await f.attempt();
      expect(checkedWith).toContainEqual(expect.arrayContaining(keys));
      await f.expectPublished();
    } finally {
      jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
    }

    const revoked = await fixture();
    await expect(revoked.attempt('last commit fails')).rejects.toMatchObject({ code: 10 });
    const denied = Object.assign(new Error('no longer allowed'), { code: 'PUBLISHING_PERMISSION_CHANGED' });
    // The first check, before any list, still passes.
    revoked.authorize.mockResolvedValueOnce(undefined).mockRejectedValue(denied);
    await expect(revoked.attempt()).rejects.toBe(denied);
    expect((await revoked.sessionRef.get()).get('state')).toBe('active');
  });

  test.each(['publishedMediaId', 'publishedDestinationId'])(
    'a committed session with another %s is not taken for this one',
    async (field) => {
      const f = await fixture();
      await f.attempt();
      await f.sessionRef.update({ [field]: 'other' });
      await expect(f.attempt()).rejects.toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
      expect(f.sends).toEqual(['remove-oldest', 'add-new']);
    }
  );

  test('a repeated commit stops when the session was recorded for another item', async () => {
    const f = await fixture();
    await expect(f.attempt('last commit repeats after another item was recorded')).rejects.toMatchObject({
      code: 'PROVIDER_MUTATION_UNRESOLVED',
    });
  });

  test.each([
    'sending',
    'unknown',
    'acknowledged_unprojectable',
    'rejected_no_effect',
    'request missing',
    'request added',
    'request replaced',
    'acknowledgement missing',
    'saved plan missing',
    'receipt for another list',
    'receipt for another media item',
  ])('%s: a saved receipt cannot override incomplete evidence', async (evidence) => {
    const f = await fixture();
    await expect(f.attempt('last commit fails')).rejects.toMatchObject({ code: 10 });
    const request = (await f.sessionRef.collection('requests').get()).docs[0];
    if (evidence === 'request missing') await request.ref.delete();
    else if (evidence === 'request added')
      await f.sessionRef.collection('requests').doc('f'.repeat(64)).set(request.data());
    else if (evidence === 'request replaced') await request.ref.update({ claim: randomUUID() });
    else if (evidence === 'acknowledgement missing') {
      const facts = await db.collection(PROVIDER_MUTATION_FACTS).where('sessionId', '==', f.sessionRef.id).get();
      await facts.docs[0].ref.delete();
    } else if (evidence === 'saved plan missing')
      await db.doc(`${ACKNOWLEDGED_PROJECTION_PLANS}/${f.sessionRef.id}`).delete();
    else if (evidence === 'receipt for another list')
      await f.sessionRef.update({ 'finishedProviderWork.listId': 'other' });
    else if (evidence === 'receipt for another media item')
      await f.sessionRef.update({ 'finishedProviderWork.mediaId': 'other' });
    else await request.ref.update({ state: evidence });
    await f.expectStopped();
  });

  const refused = (method: string, answer: object) => ({
    isAxiosError: true,
    config: {
      url: 'http://relay.invalid/',
      providerRelayOriginalUrl: 'https://core.subsplash.com/builder/v1/lists/remote',
      method,
    },
    ...answer,
  });
  test('an outage before the lists are held sends and holds nothing, and a later retry publishes', async () => {
    const f = await fixture();
    const outage = refused('get', { response: { status: 502, headers: {} } });
    for (let count = 0; count < 3; count++) {
      jest.mocked(authenticateSubsplash).mockRejectedValueOnce(outage);
      const failure = await f.attempt().catch((error: unknown) => error);
      expect(await f.wait(failure)).toEqual({ waitForProvider: { provider: 'subsplash', retryAfterMs: 0 } });
      expect((await f.sessionRef.get()).exists).toBe(false);
      expect(f.sends).toEqual([]);
    }
    await f.attempt();
    await f.expectPublished();
    expect(f.sends).toEqual(['remove-oldest', 'add-new']);
  });

  test.each([
    ['a relay 502', { response: { status: 502, headers: { 'x-provider-relay': 'own-error' } } }],
    ['a relay timeout', { code: 'ECONNABORTED' }],
    ['a 503', { response: { status: 503, headers: {} } }],
    ['an edge block', { response: { status: 403, headers: {}, data: '<html>blocked</html>' } }],
  ])('%s on a write stays uncertain: never waited out, never sent again', async (_name, answer) => {
    const f = await fixture();
    const write = refused('patch', answer);
    const failure = await f.attempt({ write }).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
    expect(harmlessProviderRefusal(failure)).toBeUndefined();
    expect(await f.wait(failure)).toEqual({});
    // Even a refused read afterwards may not wait, because the list is still held.
    jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
    expect(await f.wait(refused('get', answer))).toEqual({});
    const requests = await f.sessionRef.collection('requests').get();
    expect(requests.docs.map((doc) => doc.get('state'))).toEqual(['unknown']);
    expect(f.sends).toEqual(['remove-oldest']);
    await f.expectStopped();
  });
});
