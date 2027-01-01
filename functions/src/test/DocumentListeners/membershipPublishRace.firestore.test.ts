import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, Transaction, type Firestore } from 'firebase-admin/firestore';
import { withProviderIndexedTransaction } from '@upperroom/orchestration/provider-transaction';
import { PROVIDER_USAGE_CONTROL, providerEdgeKey, providerResourceKey } from '@upperroom/orchestration/provider-usage';
import {
  MEMBERSHIP_SYNCS_OWED,
  runOwedMembershipSyncs,
  syncMembershipInvariants,
} from '../../DocumentListeners/SermonLists/syncMembershipInvariants';
import {
  acquireProviderMutationSession,
  PROVIDER_MUTATION_SESSIONS,
} from '../../temporal/publishing/providerMutationGuard';

const mockReport = jest.fn(async (_error: Error) => undefined);
jest.mock('../../sentry', () => ({
  ...jest.requireActual('../../sentry'),
  captureFunctionsExceptionAndFlush: (error: Error) => mockReport(error),
}));

const projectId = 'urm-app';
const enabled =
  /^(127\.0\.0\.1|localhost):18081$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? '') &&
  process.env.GCLOUD_PROJECT === projectId;
(enabled ? describe : describe.skip)('membership listener racing a publish on real Firestore', () => {
  let app: App, db: Firestore, prior: Record<string, unknown> | undefined;
  const epoch = `race-${randomUUID()}`;
  beforeAll(async () => {
    app = initializeApp({ projectId }, epoch);
    db = getFirestore(app);
    prior = (await db.doc(PROVIDER_USAGE_CONTROL).get()).data();
    await db.doc(PROVIDER_USAGE_CONTROL).set({
      schemaVersion: 1,
      projectId,
      epoch,
      status: 'ready',
      releaseId: 'race-test',
      controlRevision: 1,
    });
  });
  afterAll(async () => {
    if (prior) await db.doc(PROVIDER_USAGE_CONTROL).set(prior);
    else await db.doc(PROVIDER_USAGE_CONTROL).delete();
    await deleteApp(app);
  });

  async function fixture() {
    const n = randomUUID();
    const [sermon, list, remoteList, jobId] = [`sermon-${n}`, `list-${n}`, `remote-list-${n}`, `job-${n}`];
    const row = db.doc(`lists/${list}/listItems/${sermon}`);
    const membership = db.doc(`sermons/${sermon}/sermonLists/${list}`);
    const usage = db
      .collection('temporalProviderUsage')
      .doc(
        providerResourceKey({ projectId, provider: 'subsplash', account: 'app:9XTSHD', remoteId: remoteList } as never)
      )
      .collection('epochs')
      .doc(epoch);
    await db.doc(`lists/${list}`).set({ id: list, name: 'A list' });
    await db.doc(`lists/${list}`).update({ subsplashId: remoteList });
    await db.doc(`sermons/${sermon}`).set({ id: sermon, title: 'A sermon' });
    await membership.set({ id: list, uploadStatus: { status: 'NOT_UPLOADED' } });
    await row.set({ id: sermon, uploadStatus: { status: 'NOT_UPLOADED' } });
    await db.doc(`durableJobs/${jobId}`).set({ kind: 'sermon.publish', entity: { type: 'sermon', id: sermon } });
    const uploadStatus = { status: 'UPLOADED', listItemId: `row-${n}` };
    const indexed = (write: (tx: Transaction) => void) =>
      db.runTransaction((tx) =>
        withProviderIndexedTransaction(tx, db, projectId, async (recording) => write(recording))
      );
    return {
      jobId,
      row,
      membership,
      acquire: () =>
        acquireProviderMutationSession({
          db,
          scope: { projectId, jobId, operation: 'publish-list' },
          resources: [{ provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId: remoteList }],
          assertCurrentInTransaction: async () => undefined,
        }),
      // A publish writes the row first and the membership in a later transaction.
      publishRow: () =>
        indexed((tx) =>
          tx.update(row, {
            uploadStatus,
            position: 1,
            physicalPlacement: { firestoreListId: list, subsplashListId: remoteList, position: 1 },
          })
        ),
      settle: (sessionId: string) =>
        indexed((tx) => {
          tx.update(membership, { uploadStatus });
          tx.update(db.collection(PROVIDER_MUTATION_SESSIONS).doc(sessionId), { state: 'committed' });
        }),
      listener: () => syncMembershipInvariants(db, sermon, list),
      async state() {
        const [current, edge, total] = await Promise.all([
          row.get(),
          usage.collection('edges').doc(providerEdgeKey(row.path)).get(),
          usage.get(),
        ]);
        return {
          status: current.get('uploadStatus.status'),
          placed: current.get('physicalPlacement') !== undefined,
          edge: edge.exists,
          count: total.get('referenceCount') ?? 0,
        };
      },
    };
  }
  /** Runs once, inside the listener's transaction, right after it has read this document. */
  function afterListenerReads(path: string, run: () => Promise<unknown>) {
    const read = Transaction.prototype.get as (this: Transaction, ref: unknown) => Promise<unknown>;
    const hook = { ran: 0, restore: () => spy.mockRestore() };
    const spy = jest
      .spyOn(Transaction.prototype, 'get')
      .mockImplementation(async function (this: Transaction, ref: unknown) {
        const result = await read.call(this, ref);
        if ((ref as { path?: string }).path === path && !hook.ran++) await run();
        return result;
      } as never);
    return hook;
  }
  const published = { status: 'UPLOADED', placed: true, edge: true, count: 1 };
  const removed = { status: 'NOT_UPLOADED', placed: false, edge: false, count: 0 };

  it('keeps the placement when the listener runs between the row and its membership', async () => {
    const f = await fixture();
    const session = await f.acquire();
    await f.publishRow();
    await f.listener();
    expect(await f.state()).toEqual(published);
    await f.settle(session.id);
    await f.listener();
    expect(await f.state()).toEqual(published);
  });

  it('publishes normally when the listener runs first', async () => {
    const f = await fixture();
    await f.listener();
    const session = await f.acquire();
    await f.listener();
    await f.publishRow();
    await f.settle(session.id);
    await f.listener();
    expect(await f.state()).toEqual(published);
  });

  it('keeps the row and the index in step when both run at once', async () => {
    for (let round = 0; round < 8; round++) {
      const f = await fixture();
      const session = await f.acquire();
      await Promise.all([f.listener(), f.publishRow(), f.listener()]);
      expect(await f.state()).toEqual(published);
      await Promise.all([f.settle(session.id), f.listener()]);
      expect(await f.state()).toEqual(published);
    }
    // Eight contended rounds take about 30 s, and twice that on a slow machine.
  }, 180000);

  it.each(['cleared', 'deleted'])('removes the placement and its index entry together once %s', async (kind) => {
    const f = await fixture();
    const session = await f.acquire();
    await f.publishRow();
    await f.settle(session.id);
    // The settled session keeps its lock record. It must not hold the row.
    if (kind === 'deleted') await f.membership.delete();
    else await f.membership.update({ uploadStatus: { status: 'NOT_UPLOADED' } });
    await f.listener();
    expect(await f.state()).toEqual(removed);
  });

  // No later membership write ever comes in these cases, only the end of the session.
  it.each([
    ['another sermon', 'committed'],
    ['another sermon', 'aborted'],
    ['its own publish', 'aborted'],
    ['its own publish, now deleted', 'committed'],
  ])('finishes a removal that waited for %s once that is %s', async (owner, state) => {
    const f = await fixture();
    const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id);
    await f.publishRow();
    if (owner === 'another sermon') await db.doc(`durableJobs/${f.jobId}`).update({ 'entity.id': 'someone-else' });
    if (owner.endsWith('deleted')) await f.membership.delete();
    await f.listener();
    await f.listener();
    expect(await f.state()).toEqual(published);
    expect((await session.collection(MEMBERSHIP_SYNCS_OWED).get()).size).toBe(1);
    await session.update({ state });
    await runOwedMembershipSyncs(session);
    expect(await f.state()).toEqual(removed);
    expect((await session.collection(MEMBERSHIP_SYNCS_OWED).get()).size).toBe(0);
  });

  it('loses no removal when the session settles while the listener runs', async () => {
    for (let round = 0; round < 12; round++) {
      const f = await fixture();
      const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id);
      await f.publishRow();
      const settle = new Promise((resolve) => setTimeout(resolve, round * 5))
        .then(() => session.update({ state: 'aborted' }))
        .then(() => runOwedMembershipSyncs(session));
      await Promise.all([f.listener(), settle]);
      expect(await f.state()).toEqual(removed);
    }
  }, 60000);

  // The listener has read the old membership when the publish takes the list and writes the row.
  it.each(['stays active', 'also settles'])(
    'keeps a placement written between its two reads by a publish that %s',
    async (then) => {
      const f = await fixture();
      let session = '';
      let settling: Promise<unknown> | undefined;
      const hook = afterListenerReads(f.membership.path, async () => {
        session = (await f.acquire()).id;
        await f.publishRow();
        if (then === 'stays active') return;
        // The listener's read may hold this write back until its transaction ends, so do not wait for it.
        settling = f.settle(session);
        settling.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, 500));
      });
      try {
        await f.listener();
      } finally {
        hook.restore();
      }
      expect(hook.ran).toBeGreaterThan(0);
      expect(await f.state()).toEqual(published);
      await (settling ?? f.settle(session));
      await runOwedMembershipSyncs(db.collection(PROVIDER_MUTATION_SESSIONS).doc(session));
      expect(await f.state()).toEqual(published);
    },
    60000
  );

  it('removes a placement when its session ends between the row read and the owner read', async () => {
    const f = await fixture();
    const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id);
    await f.publishRow();
    const hook = afterListenerReads(f.row.path, () => session.update({ state: 'aborted' }));
    try {
      await f.listener();
    } finally {
      hook.restore();
    }
    expect(await f.state()).toEqual(removed);
  });

  it('finishes the other rows when one fails, and a repeated delivery changes nothing', async () => {
    const f = await fixture();
    const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id);
    await f.publishRow();
    await f.listener();
    const owed = session.collection(MEMBERSHIP_SYNCS_OWED);
    // An invalid path makes this record fail every time. It sorts before the real one.
    const broken = owed.doc('0');
    await broken.set({ sermonId: 'private//name', membershipId: 'x', rootListId: 'x' });
    await session.update({ state: 'committed' });
    await expect(runOwedMembershipSyncs(session)).rejects.toThrow(/^MEMBERSHIP_SYNC_STILL_OWED: \S+$/);
    expect(await f.state()).toEqual(removed);
    expect((await owed.get()).docs.map((doc) => doc.id)).toEqual(['0']);

    // Later sessions try it again. They report it, but it cannot fail them.
    const later = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await (await fixture()).acquire()).id);
    await later.update({ state: 'committed' });
    mockReport.mockClear();
    await runOwedMembershipSyncs(later);
    expect(mockReport.mock.calls.map(([error]) => error.message)).toEqual([
      expect.stringMatching(/^MEMBERSHIP_SYNC_STILL_OWED: \S+$/),
    ]);
    await broken.delete();
    await Promise.all([runOwedMembershipSyncs(session), runOwedMembershipSyncs(session)]);
    expect(await f.state()).toEqual(removed);
  });

  it('picks up a row that an earlier session left behind, but none that still waits', async () => {
    const [left, waiting, next] = [await fixture(), await fixture(), await fixture()];
    const sessions = [];
    for (const f of [left, waiting, next]) {
      sessions.push(db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id));
      await f.publishRow();
    }
    await left.listener();
    await waiting.listener();
    // Nothing ran for the first session. The second is still active.
    await sessions[0].update({ state: 'committed' });
    await next.settle(sessions[2].id);
    await runOwedMembershipSyncs(sessions[2]);
    expect(await left.state()).toEqual(removed);
    expect(await waiting.state()).toEqual(published);
    expect((await sessions[0].collection(MEMBERSHIP_SYNCS_OWED).get()).size).toBe(0);
    expect((await sessions[1].collection(MEMBERSHIP_SYNCS_OWED).get()).size).toBe(1);
  });

  it('clears the record of a sermon that was deleted meanwhile, and recreates nothing', async () => {
    const f = await fixture();
    const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc((await f.acquire()).id);
    await f.publishRow();
    await f.listener();
    const sermon = f.membership.parent.parent!;
    await Promise.all([sermon.delete(), f.membership.delete(), f.row.delete()]);
    await session.update({ state: 'committed' });
    await runOwedMembershipSyncs(session);
    expect((await sermon.get()).exists || (await f.row.get()).exists).toBe(false);
    expect((await session.collection(MEMBERSHIP_SYNCS_OWED).get()).size).toBe(0);
  });
});
