import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import {
  chooseListDestinationFormat,
  listDestinationOperation,
  prepareListDestinationSlot,
} from './listDestinationAuthority';
import {
  acquireProviderMutationSession,
  executeProviderMutationOnce,
  providerMutationFingerprint as digest,
  PROVIDER_MUTATION_SESSIONS,
  PROVIDER_MUTATION_LOCKS,
} from './providerMutationGuard';
import { prepareAcknowledgedProjectionPlan } from './criticalAcknowledgedRepair';
import { preparePublishingCriticalRepair, repairPublishingCritical } from './criticalRepair';
import { compilePublishingCriticalRepairEvidence } from './criticalRepairCompilation';
import {
  createListRow,
  patchListRows,
  runWithPublishingListDestinationProjection,
} from '../../helpers/addToListHelpers';
import type { SubsplashListRow } from '../../types/Subsplash';
import { beginProviderMutationPlan, runDurablePublishingOperation } from './durableOperationContext';
import { saveSermonLink } from '../../helpers/sermonLinks';
import axios from 'axios';

let mockDb: Firestore;
let mockProjectId: string;
jest.mock('@upperroom/shared/firebase/firebaseAdmin', () => ({
  __esModule: true,
  default: { firestore: () => mockDb, app: () => ({ options: { projectId: mockProjectId } }) },
}));
jest.mock('../../subsplashUtils', () => ({
  createAxiosConfig: (url: string, _token: string, method: string, data?: unknown) => ({ url, method, data }),
}));
jest.mock('./providerAssociations', () => ({ reserveSubsplashAssociation: jest.fn(async () => {}) }));
jest.mock('../../algoliaSecrets', () => ({ algoliaSecretsWithRuntimeAlerts: [] }));
jest.mock('../../algoliaSyncSermon', () => ({ waitForSermonToReachAlgolia: jest.fn(async () => true) }));
jest.mock('axios', () => ({ __esModule: true, default: jest.fn() }));

const emulator = process.env.FIRESTORE_EMULATOR_HOST?.endsWith(':18081') ? describe : describe.skip;
emulator('parallel list format, crash budget, and independent factual repair', () => {
  const projectId = process.env.GCLOUD_PROJECT ?? 'urm-app';
  const app = initializeApp({ projectId }, 'list-destination-' + randomUUID()),
    db = getFirestore(app);
  mockDb = db;
  mockProjectId = projectId;
  afterAll(() => deleteApp(app));
  const fence = async () => {};
  async function fixture(overflow = false) {
    const nonce = randomUUID(),
      ref = { projectId, jobId: 'lists-' + nonce },
      workflowId = 'wf-' + nonce;
    const listIds = Array.from({ length: 6 }, (_, i) => 'list-' + i + '-' + nonce);
    const mediaId = 'media-' + nonce;
    const batch = db.batch();
    for (const id of listIds) batch.set(db.doc('lists/' + id), { id, subsplashId: 'remote-' + id, title: 'Before' });
    if (overflow) {
      batch.update(db.doc('lists/' + listIds[0]), { moreSermonsRef: 'remote-' + listIds[1] });
      batch.update(db.doc('lists/' + listIds[1]), { rootListId: listIds[0], overflowDepth: 1 });
    }
    const admission = {
      ...ref,
      kind: 'sermon.publish',
      generation: 1,
      entity: { type: 'sermon', id: nonce },
      publishingSourceProtocol: 'publishing-source-catalog-v1',
      payload: { destinations: { listIds }, payload: { sermon: { subsplashId: mediaId } } },
    };
    batch.set(db.doc('durableJobIntents/' + ref.jobId), admission);
    batch.set(db.doc('durableJobs/' + ref.jobId), {
      ...ref,
      kind: admission.kind,
      entity: admission.entity,
      generation: 1,
      workflowId,
      revision: 1,
      state: 'needs_attention',
      steps: [{ id: 'lists' }],
    });
    batch.set(db.doc('durableJobCriticalSections/' + ref.jobId), {
      ...ref,
      generation: 1,
      workflowId,
      reasonCode: 'PUBLISHING_ASSOCIATION_CRITICAL',
    });
    await batch.commit();
    await db.runTransaction((tx) => chooseListDestinationFormat(tx, db, ref, { listIds, generation: 1, mediaId }));
    const store = {
      firestore: db,
      commitCurrent: (_ref: typeof ref, run: (tx: Transaction) => Promise<void>) => db.runTransaction(run),
      assertSourceProducerBarrier: async () => ({
        allSourceWritersEnrolled: true as const,
        originalSourceProgramsFrozen: true as const,
      }),
    };
    const acquire = (i: number) => {
      const operation = listDestinationOperation(ref, listIds[i]);
      return acquireProviderMutationSession({
        db,
        scope: { ...ref, operation },
        resources: (overflow && i <= 1 ? listIds.slice(0, 2) : [listIds[i]]).map((id) => ({
          provider: 'subsplash',
          account: 'app:9XTSHD',
          resourceType: 'list',
          resourceId: 'remote-' + id,
        })),
        assertCurrentInTransaction: fence,
        prepareAdmission: (tx, existing) => prepareListDestinationSlot(tx, db, ref, operation, existing),
      });
    };
    const sends = new Map<string, number>();
    async function mutate(
      i: number,
      ack: boolean,
      { step, payload }: { step: string; payload: Record<string, unknown> } = {
        step: 'list-patch',
        payload: { title: 'After' },
      }
    ) {
      const session = await acquire(i),
        target = session.resources[0];
      const frozen = {
        step,
        method: 'PATCH' as const,
        target,
        payload,
        fingerprint: digest(['PATCH', { target, body: payload }]),
      };
      await db.runTransaction(async (tx) => {
        const plan = await prepareAcknowledgedProjectionPlan(tx, session, {
          requests: [frozen],
          writes: [{ path: 'lists/' + listIds[i], expectedFields: { subsplashId: target.resourceId }, patch: payload }],
          verifications: [{ ...target, resourceType: 'list', expectedProviderFields: payload }],
          uiStepIds: ['lists'],
          completesActivity: false,
        });
        plan.commit();
      });
      const send = executeProviderMutationOnce({
        session,
        step,
        method: 'PATCH',
        payload: { target, body: payload },
        executionId: 'original-execution',
        assertCurrentInTransaction: fence,
        send: async () => {
          sends.set(session.id, (sends.get(session.id) ?? 0) + 1);
          if (!ack) throw Error('lost response');
          return { completion: 'acknowledged' as const, result: { id: target.resourceId, ...payload } };
        },
      });
      if (ack) await send;
      else await expect(send).rejects.toThrow('PROVIDER_MUTATION_UNRESOLVED');
      return session;
    }
    async function compile() {
      for (let i = 0; i < 120; i++)
        if ((await compilePublishingCriticalRepairEvidence(ref, store)).state === 'ready') return;
      throw Error('repair compiler did not finish');
    }
    async function certify() {
      await compile();
      return db.runTransaction(async (tx) => {
        const prepared = await preparePublishingCriticalRepair(tx, db, { ref, expectedRevision: 1 });
        prepared.commit();
        return prepared;
      });
    }
    async function recoverCertificate(
      prepared: Awaited<ReturnType<typeof certify>>,
      bodyFor = (id: string): Record<string, unknown> => ({ id, title: 'After' })
    ) {
      const recover = () =>
        repairPublishingCritical(ref, prepared.certificateId, {
          ...store,
          loadCertificate: async () => prepared.certificate,
          authorizeOperation: fence,
          getRepairObservationScope: async () => 'operator/certificate/attempt',
          readProvider: async (op) => ({
            state: 'present',
            providerId: op.resourceId,
            accountId: op.accountId,
            body: bodyFor(op.resourceId),
          }),
        });
      let result = await recover();
      for (let i = 0; i < 30 && result.code === 'PUBLISHING_CRITICAL_REPAIR_PROJECTION_PENDING'; i++)
        result = await recover();
      return result;
    }
    return {
      ref,
      store,
      listIds,
      mediaId,
      sermonId: nonce,
      acquire,
      mutate,
      sends,
      compile,
      certify,
      recover: recoverCertificate,
    };
  }
  test('two lost responses survive control compilation and the durable cap holds across a process restart', async () => {
    const f = await fixture();
    const [a, b] = await Promise.all([f.mutate(0, false), f.mutate(1, false)]);
    const c = await f.acquire(2); // Crash after acquisition, before the first send.
    const legacy = { ...f.ref, operation: `publishing:${f.ref.jobId}:lists:publish:all` };
    await expect(
      acquireProviderMutationSession({
        db,
        scope: legacy,
        resources: [...a.resources, ...b.resources],
        assertCurrentInTransaction: fence,
      })
    ).rejects.toThrow('PROVIDER_MUTATION_UNRESOLVED');
    // Fresh callers have no local lane state: the persisted transaction is authoritative.
    const rejected = await Promise.allSettled([3, 4, 5].map(f.acquire));
    expect(rejected.every((result) => result.status === 'rejected')).toBe(true);
    expect((await f.acquire(2)).id).toBe(c.id);
    const cert = await f.certify();
    expect(cert.certificate.operations).toEqual([]);
    const result = await repairPublishingCritical(f.ref, cert.certificateId, {
      ...f.store,
      loadCertificate: async () => cert.certificate,
      authorizeOperation: fence,
    });
    expect(result).toMatchObject({ state: 'blocked', code: 'PUBLISHING_CANCEL_MUTATION_REVIEW_REQUIRED' });
    for (const session of [a, b]) {
      expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + session.id).get()).get('state')).toBe('active');
      expect((await db.collection(PROVIDER_MUTATION_LOCKS).where('sessionId', '==', session.id).get()).size).toBe(1);
    }
    expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + c.id).get()).get('state')).toBe('aborted');
    expect([...f.sends.values()]).toEqual([1, 1]);
  }, 90000);
  test('a lost response cannot prevent a disjoint original ACK from being projected after process death', async () => {
    const f = await fixture();
    const [unknown, positive] = await Promise.all([f.mutate(0, false), f.mutate(1, true)]);
    const prepared = await f.certify();
    expect(
      prepared.certificate.operations.filter((op) => op.kind === 'acknowledged_projection').map((op) => op.sessionId)
    ).toEqual([positive.id]);
    const result = await f.recover(prepared);
    expect(result).toMatchObject({ state: 'blocked', mutationSessionId: unknown.id });
    expect((await db.doc('lists/' + f.listIds[0]).get()).get('title')).toBe('Before');
    expect((await db.doc('lists/' + f.listIds[1]).get()).get('title')).toBe('After');
    expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + positive.id).get()).get('state')).toBe('committed');
    expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + unknown.id).get()).get('state')).toBe('active');
    expect([...f.sends.values()]).toEqual([1, 1]);
  }, 90000);
  test('two settled destination ACKs preserve their effects without declaring the complete list activity successful', async () => {
    const f = await fixture();
    const sessions = await Promise.all([f.mutate(0, true), f.mutate(1, true)]);
    const result = await f.recover(await f.certify());
    expect(result).toMatchObject({
      state: 'completed',
      mode: 'partial_stop',
      providerEffects: 'partial',
      contentPreserved: true,
      settledMutationSessionIds: sessions.map((s) => s.id).sort(),
    });
    expect(result.settledUiStepIds).toBeUndefined();
    expect([...f.sends.values()]).toEqual([1, 1]);
  }, 90000);
  test('several acknowledged updates of one list compile, settle and release the list without another send', async () => {
    const f = await fixture();
    // A real publish patches the same list document more than once, for
    // example to remove the oldest row and then to add the new one.
    const session = await f.mutate(0, true, { step: 'first', payload: { title: 'Between', subtitle: 'Kept' } });
    expect((await f.mutate(0, true, { step: 'second', payload: { title: 'After' } })).id).toBe(session.id);
    expect(f.sends.get(session.id)).toBe(2);
    const later = { projectId, jobId: 'later-' + randomUUID(), operation: 'later-publish' };
    const laterPublish = () =>
      acquireProviderMutationSession({
        db,
        scope: later,
        resources: session.resources,
        assertCurrentInTransaction: fence,
      });
    await expect(laterPublish()).rejects.toThrow('PROVIDER_MUTATION_UNRESOLVED');
    const prepared = await f.certify();
    expect(
      prepared.certificate.operations.filter((op) => op.kind === 'acknowledged_projection').map((op) => op.sessionId)
    ).toEqual([session.id]);
    expect(await f.recover(prepared, (id) => ({ id, title: 'After', subtitle: 'Kept' }))).toMatchObject({
      state: 'completed',
      settledMutationSessionIds: [session.id],
    });
    expect((await db.doc('lists/' + f.listIds[0]).get()).data()).toMatchObject({ title: 'After', subtitle: 'Kept' });
    expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + session.id).get()).get('state')).toBe('committed');
    // The later publish now takes over the list.
    const next = await laterPublish();
    expect((await db.collection(PROVIDER_MUTATION_LOCKS).where('sessionId', '==', session.id).get()).size).toBe(0);
    expect((await db.collection(PROVIDER_MUTATION_LOCKS).where('sessionId', '==', next.id).get()).size).toBe(1);
    expect([...f.sends.values()]).toEqual([2]);
  }, 90000);
  test.each([
    { overflow: true, existing: false, crashBeforeProjection: true },
    { overflow: true, existing: true, crashBeforeProjection: true },
    { overflow: false, existing: false, crashBeforeProjection: false },
    { overflow: true, existing: true, crashBeforeProjection: true, contradictoryAck: true },
    { overflow: false, existing: false, crashBeforeProjection: false, lateSermonWrite: true },
    { overflow: false, existing: false, crashBeforeProjection: false, lateSermonWrite: true, short_code: 't3cm6f5' },
  ])(
    'repairs the actual list PATCH and its selected receipt after death ($overflow, $existing, $crashBeforeProjection, $contradictoryAck, $lateSermonWrite, $short_code)',
    async ({ overflow, existing, crashBeforeProjection, contradictoryAck, lateSermonWrite, short_code }) => {
      const f = await fixture(overflow);
      const listId = f.listIds[1],
        rootId = overflow ? f.listIds[0] : listId;
      const remoteId = 'remote-' + listId;
      const sermon = db.doc('sermons/' + f.sermonId);
      const content = { id: f.sermonId, subsplashId: f.mediaId, title: 'Fig Tree', images: [], searchPending: false };
      await db.runTransaction(async (tx) => {
        tx.set(sermon, lateSermonWrite ? content : { id: f.sermonId, subsplashId: f.mediaId });
        saveSermonLink(tx, db, f.sermonId, { id: f.mediaId, short_code });
      });
      const session = await f.acquire(1),
        operation = session.scope.operation;
      const acknowledged: SubsplashListRow = {
        id: 'original-subsplash-row',
        app_key: '9XTSHD',
        position: 1,
        type: 'media-item',
        method: 'static',
        _embedded: { 'media-item': { id: f.mediaId }, 'source-list': { id: remoteId } },
      };
      const patchRow = existing ? acknowledged : createListRow({ id: f.mediaId, type: 'media-item' }, remoteId, 1);
      const result = {
        id: remoteId,
        app_key: '9XTSHD',
        _embedded: { 'list-rows': [contradictoryAck ? { ...acknowledged, id: 'wrong-original-row' } : acknowledged] },
      };
      const provider = axios as unknown as jest.Mock<Promise<unknown>, [{ method: string }]>;
      provider.mockClear();
      provider.mockImplementation(async (config) => ({
        status: 200,
        data: config.method === 'GET' ? { id: remoteId, _embedded: {} } : result,
      }));
      const run = runDurablePublishingOperation(
        f.ref.jobId,
        async () => {
          await beginProviderMutationPlan({ operation, resources: session.resources });
          return runWithPublishingListDestinationProjection(
            {
              jobId: f.ref.jobId,
              operation,
              sermonId: f.sermonId,
              mediaId: f.mediaId,
              destination: { listId, rootId, remoteId },
            },
            () => patchListRows(remoteId, [patchRow], 'test-provider')
          );
        },
        (mutate) => db.runTransaction(mutate),
        {
          purpose: 'desired',
          beginProviderMutationPlan: fence,
          getSourceStepIds: () => ['lists'],
          markCritical: fence,
          prepareAcknowledgedProjectionPlan: (tx, plan) => prepareAcknowledgedProjectionPlan(tx, session, plan),
          runPublishingProviderMutation: async (request) => {
            const value = await executeProviderMutationOnce({
              session,
              step: request.step,
              method: request.method,
              payload: { target: request.target, body: request.payload },
              executionId: 'original-execution',
              assertCurrentInTransaction: fence,
              normalizeAcknowledgement: request.normalizeAcknowledgement,
              send: request.send,
            });
            if (crashBeforeProjection) throw Error('original actor lost after ACK');
            return value;
          },
        }
      );
      const membership = db.doc(`sermons/${f.sermonId}/sermonLists/${listId}`);
      if (contradictoryAck) {
        await expect(run).rejects.toThrow('PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED');
        expect((await f.certify()).certificate.operations).toEqual([]);
        expect((await membership.get()).exists).toBe(false);
        expect(provider.mock.calls.filter(([config]) => config.method === 'PATCH')).toHaveLength(1);
        return;
      }
      if (crashBeforeProjection) await expect(run).rejects.toThrow('original actor lost after ACK');
      else {
        await run;
        // The normal domain refreshes this mirror after the PATCH projection and
        // before the last transaction records the receipt.
        await membership.update({ logicalCount: 1, updatedAtMillis: 123 });
      }
      expect((await membership.get()).exists).toBe(!crashBeforeProjection);
      const copy = db.doc(`lists/${listId}/listItems/${f.sermonId}`);
      const bytes = async () => JSON.stringify((await db.getAll(sermon, copy)).map((doc) => doc.data()));
      const published = await bytes();
      if (lateSermonWrite) {
        // An earlier write of the sermon is delivered after the copy was frozen, and then the publish stops.
        const { default: sermonWriteTrigger } = await import('../../DocumentListeners/Sermons/sermonWriteTrigger');
        await sermonWriteTrigger.run({
          params: { sermonId: f.sermonId },
          data: { before: { data: () => ({ ...content, title: 'Before' }) }, after: { data: () => content } },
        } as never);
        expect(await bytes()).toBe(published);
        // The copy is the same with and without an app link.
        expect((await copy.get()).data()).toEqual({
          ...content,
          position: 1,
          uploadStatus: { status: 'UPLOADED', listItemId: acknowledged.id },
          physicalPlacement: {
            firestoreListId: listId,
            subsplashListId: remoteId,
            listItemId: acknowledged.id,
            overflowDepth: 0,
            position: 1,
          },
        });
      }
      const repaired = await f.recover(await f.certify(), () => result);
      expect(repaired).toMatchObject({ state: 'completed', settledMutationSessionIds: [session.id] });
      if (lateSermonWrite) expect(await bytes()).toBe(published);
      expect((await db.doc('sermonLinks/' + f.sermonId).get()).data()).toEqual(
        short_code && { subsplashId: f.mediaId, shortCode: short_code }
      );
      expect((await membership.get()).data()).toMatchObject({
        id: listId,
        _durableMembershipJobId: f.ref.jobId,
        uploadStatus: { status: 'UPLOADED', listItemId: acknowledged.id },
      });
      expect((await db.doc(PROVIDER_MUTATION_SESSIONS + '/' + session.id).get()).data()).toMatchObject({
        state: 'committed',
        publishedDestinationId: listId,
        publishedMediaId: f.mediaId,
      });
      if (!crashBeforeProjection)
        expect((await membership.get()).data()).toMatchObject({ logicalCount: 1, updatedAtMillis: 123 });
      expect(provider.mock.calls.filter(([config]) => config.method === 'PATCH')).toHaveLength(1);
    },
    90000
  );
});
