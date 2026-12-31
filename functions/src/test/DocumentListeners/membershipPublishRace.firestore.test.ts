import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { withProviderIndexedTransaction } from '@upperroom/orchestration/provider-transaction';
import { PROVIDER_USAGE_CONTROL, providerEdgeKey, providerResourceKey } from '@upperroom/orchestration/provider-usage';
import { syncMembershipInvariants } from '../../DocumentListeners/SermonLists/syncMembershipInvariants';
import {
  acquireProviderMutationSession,
  PROVIDER_MUTATION_SESSIONS,
} from '../../temporal/publishing/providerMutationGuard';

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
  }, 60000);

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

  it.each(['another sermon', 'a deleted membership'])(
    'retries a removal until the publish of the list settles: %s',
    async (kind) => {
      const f = await fixture();
      const first = await f.acquire();
      await f.publishRow();
      if (kind === 'another sermon') await db.doc(`durableJobs/${f.jobId}`).update({ 'entity.id': 'someone-else' });
      else await f.membership.delete();
      await expect(f.listener()).rejects.toMatchObject({
        code: 'aborted',
        details: { code: 'MEMBERSHIP_SYNC_DEFERRED' },
      });
      expect(await f.state()).toEqual(published);
      await db.collection(PROVIDER_MUTATION_SESSIONS).doc(first.id).update({ state: 'committed' });
      await f.listener();
      expect(await f.state()).toEqual(removed);
    }
  );
});
