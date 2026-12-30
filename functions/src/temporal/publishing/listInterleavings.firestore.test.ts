import { randomUUID } from 'node:crypto';
import { deleteApp, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import {
  acquireProviderMutationSession as acquire,
  commitProviderMutationSession as commit,
  executeProviderMutationOnce as execute,
  abortUnsentProviderMutationSession as abort,
  type ProviderMutationSession,
} from './providerMutationGuard';

// Exhaust all order-preserving schedules of two publishers taking three turns
// each. A blocked turn consumes its opportunity, then a fair suffix retries it.
// Firestore is real (emulated). Only the provider boundary is simulated.
function schedules(a = 3, b = 3): string[] {
  if (!a || !b) return ['A'.repeat(a) + 'B'.repeat(b)];
  return [...schedules(a - 1, b).map((s) => 'A' + s), ...schedules(a, b - 1).map((s) => 'B' + s)];
}

const projectId = process.env.GCLOUD_PROJECT ?? 'urm-app';
const app = initializeApp({ projectId }, 'list-interleavings-' + randomUUID());
const db = getFirestore(app);
afterAll(() => deleteApp(app));
const fence = async () => undefined;
const blocked = { code: 'PROVIDER_MUTATION_UNRESOLVED' };

function fixture() {
  const id = randomUUID();
  const canonical = db.doc('listInterleavingTests/' + id);
  const sends: string[] = [];
  const open = (actor: string) =>
    acquire({
      db,
      scope: { projectId, jobId: id + '-' + actor, operation: 'list-add' },
      resources: [{ provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId: id }],
      assertCurrentInTransaction: fence,
      recoverCommitted: true,
    });
  const patch = (session: ProviderMutationSession, actor: string, afterWrite?: () => Promise<void>) =>
    execute({
      session,
      method: 'PATCH',
      step: 'list-rows',
      executionId: randomUUID(),
      payload: { actor },
      assertCurrentInTransaction: fence,
      send: async () => {
        sends.push(actor);
        await afterWrite?.();
        return { completion: 'acknowledged', result: actor };
      },
    });
  const settle = (session: ProviderMutationSession, actor: string, crash = false) =>
    commit({
      session,
      assertCurrentInTransaction: fence,
      mutate: async (tx) => {
        const previous = (await tx.get(canonical)).get('published') ?? [];
        tx.set(canonical, { published: [...previous, actor] });
        if (crash) throw Error('crash before commit');
      },
    });
  const published = async () => (await canonical.get()).get('published') ?? [];
  return { open, patch, settle, published, sends };
}

describe.each(schedules())('shared list schedule %s', (schedule) => {
  test('restarts preserve one send per publisher, ordered projection and exclusive ownership', async () => {
    const { open, patch, settle, published, sends } = fixture();
    const expected: string[] = [];
    let owner: string | undefined;
    let acknowledged = false;
    for (const actor of schedule + 'AB'.repeat(6)) {
      // Discard all session handles between turns as on worker replacement.
      if (expected.includes(actor)) {
        const stale = await open(actor);
        expect(stale.alreadyCommitted).toBe(true);
        await expect(patch(stale, actor)).rejects.toMatchObject(blocked);
        await settle(stale, actor);
      } else if (owner && owner !== actor) {
        await expect(open(actor)).rejects.toMatchObject(blocked);
      } else {
        const session = await open(actor);
        expect(session.alreadyCommitted).toBeUndefined();
        if (!owner) owner = actor;
        else if (!acknowledged) {
          await expect(patch(session, actor)).resolves.toBe(actor);
          acknowledged = true;
        } else {
          await expect(patch(session, actor)).resolves.toBe(actor);
          await settle(session, actor);
          expected.push(actor);
          owner = undefined;
          acknowledged = false;
        }
      }
      expect(sends).toEqual(acknowledged ? [...expected, owner] : expected);
      expect(await published()).toEqual(expected);
      if (expected.length === 2) break;
    }
    expect(expected.sort()).toEqual(['A', 'B']);
  });
});

test.each(['lost response', 'failed commit'])('%s keeps a competing publisher out until proven safe', async (fault) => {
  const { open, patch, settle, published, sends } = fixture();
  const a = await open('A');
  let release!: () => void;
  let started!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent = new Promise<void>((resolve) => {
    started = resolve;
  });
  const original = patch(a, 'A', async () => {
    started();
    await pending;
    if (fault === 'lost response') throw Error('response dropped after remote write');
  });
  try {
    await Promise.race([sent, original]);
    await expect(patch(await open('A'), 'A')).rejects.toMatchObject(blocked);
    await expect(open('B')).rejects.toMatchObject(blocked);
    await expect(settle(a, 'A')).rejects.toMatchObject(blocked);
    await expect(abort({ session: a, assertCurrentInTransaction: fence })).rejects.toMatchObject(blocked);
  } finally {
    release();
  }
  if (fault === 'lost response') {
    await expect(original).rejects.toMatchObject(blocked);
    await expect(settle(a, 'A')).rejects.toMatchObject(blocked);
    await expect(patch(await open('A'), 'A')).rejects.toMatchObject(blocked);
  } else {
    await expect(original).resolves.toBe('A');
    await expect(settle(a, 'A', true)).rejects.toThrow('crash before commit');
  }
  await expect(open('B')).rejects.toMatchObject(blocked);
  expect(await published()).toEqual([]);
  expect(sends).toEqual(['A']);
  if (fault === 'failed commit') {
    await settle(await open('A'), 'A');
    const b = await open('B');
    await patch(b, 'B');
    await settle(b, 'B');
    expect(await published()).toEqual(['A', 'B']);
    expect(sends).toEqual(['A', 'B']);
  }
});

test('simultaneous claims elect one writer and simultaneous retries cannot double-send', async () => {
  const { open, patch, settle, published, sends } = fixture();
  const claims = await Promise.allSettled([open('A'), open('B')]);
  const winner = claims[0].status === 'fulfilled' ? 'A' : 'B';
  const other = winner === 'A' ? 'B' : 'A';
  expect(claims.filter((c) => c.status === 'fulfilled')).toHaveLength(1);
  expect(claims.find((c) => c.status === 'rejected')).toMatchObject({ reason: blocked });
  const [original, retry] = await Promise.all([open(winner), open(winner)]);
  const results = await Promise.allSettled([patch(original, winner), patch(retry, winner)]);
  // A retry can see a sending claim (blocked) or the original ACK (replayed).
  expect(results).toContainEqual({ status: 'fulfilled', value: winner });
  for (const result of results) {
    if (result.status === 'rejected') expect(result.reason).toMatchObject(blocked);
    else expect(result.value).toBe(winner);
  }
  expect(sends).toEqual([winner]);
  await Promise.all([settle(original, winner), settle(retry, winner)]);
  const successor = await open(other);
  await patch(successor, other);
  await settle(successor, other);
  expect(sends).toEqual([winner, other]);
  expect(await published()).toEqual(sends);
});
