import type { Firestore, Transaction } from 'firebase-admin/firestore';
import { addPublishingListDestination, assertSubsplashMediaItemExists } from '../../addToList';
import { observeBusyList } from '../../locks/subsplashLockStore';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import {
  getPublishingListDestination,
  getPublishingMutationOperation,
  runDurablePublishingOperation,
} from './durableOperationContext';
import { publishListDestinations, runListDestinationGroups } from './listDestinations';
import { buildPublishingListDestinationPlan } from './mutationResourcePlan';
import {
  ForeignProviderMutationLockError,
  providerMutationFingerprint,
  PROVIDER_MUTATION_SESSIONS,
} from './providerMutationGuard';
import type { PrivatePublishingIntent } from './types';

jest.mock('../../addToList', () => ({
  addPublishingListDestination: jest.fn(),
  assertSubsplashMediaItemExists: jest.fn(async () => undefined),
}));
jest.mock('../../createNewSubsplashList', () => ({ createNewSubsplashList: jest.fn() }));
jest.mock('../../locks/subsplashLockStore', () => ({ observeBusyList: jest.fn() }));
jest.mock('../../locks/withSubsplashLocks', () => ({ withSubsplashLocks: jest.fn() }));
jest.mock('../../subsplashUtils', () => ({ authenticateSubsplash: async () => 'token' }));
jest.mock('./mutationResourcePlan', () => ({
  buildPublishingListDestinationPlan: jest.fn(),
  assertListDestinationPlanCurrent: jest.fn(async (_plan, rebuild) => rebuild()),
  sameMutationResources: () => true,
}));

const ref = { projectId: 'urm-app-staging', jobId: 'job' };
const operationFor = (id: string) => `publishing:job:lists:destination:${providerMutationFingerprint(id)}`;
const sessionPath = (operation: string) =>
  `${PROVIDER_MUTATION_SESSIONS}/${providerMutationFingerprint({ ...ref, operation })}`;

test('three independent chains run at once, while a failed chain keeps later pages ordered', async () => {
  const seen: string[] = [];
  let active = 0,
    peak = 0,
    release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = runListDestinationGroups(
    [
      { listId: 'root', rootId: 'root' },
      { listId: 'overflow', rootId: 'root' },
      ...['a', 'b', 'c', 'd'].map((id) => ({ listId: id, rootId: id })),
    ],
    async ({ listId }) => {
      seen.push(listId);
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
      if (listId === 'root') throw Object.assign(new Error('unknown'), { code: 'PROVIDER_MUTATION_UNRESOLVED' });
    }
  );
  expect(seen).toEqual(['root', 'a', 'b']);
  release();
  await expect(result).rejects.toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
  expect(seen).toEqual(['root', 'a', 'b', 'c', 'd']);
  expect(peak).toBe(3);
});

test('of several busy lists, the one that names the blocking task is reported', async () => {
  const busy = (details?: object) =>
    Object.assign(new Error('busy'), { code: 'PUBLISHING_LIST_RESOURCE_BUSY', details });
  const named = busy({ blockingJobId: 'holder' });
  const errors: Record<string, Error> = { a: busy(), b: named, c: busy() };
  await expect(
    runListDestinationGroups(
      ['a', 'b', 'c'].map((listId) => ({ listId, rootId: listId })),
      async ({ listId }) => {
        throw errors[listId];
      }
    )
  ).rejects.toBe(named);
});

test('a nested provider review code takes priority over an unsent sibling', async () => {
  const unknown = Object.assign(new Error('original response unknown'), {
    code: 'failed-precondition',
    details: { code: 'PROVIDER_MUTATION_UNRESOLVED' },
  });
  await expect(
    runListDestinationGroups(
      ['a', 'b'].map((id) => ({ listId: id, rootId: id })),
      async ({ listId }) => {
        if (listId === 'b') throw unknown;
        throw Object.assign(new Error('graph changed'), { code: 'PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT' });
      }
    )
  ).rejects.toBe(unknown);
});

test('sibling ownership, committed projections and original unknown requests survive an activity retry', async () => {
  const records = new Map<string, Record<string, unknown>>();
  const claims = new Set<string>();
  const writes: string[] = [];
  for (const id of ['a', 'b', 'c', 'd']) records.set('lists/' + id, { subsplashId: 'remote-' + id });
  function doc(path: string): any {
    return {
      path,
      id: path.split('/').pop(),
      collection: (key: string) => doc(path + '/' + key),
      doc: (key: string) => doc(path + '/' + key),
      get: async () => ({
        id: path.split('/').pop(),
        exists: records.has(path),
        get: (field: string) => records.get(path)?.[field],
        data: () => records.get(path),
        empty: !claims.has(path.replace(/\/requests$/, '')),
      }),
      limit: () => doc(path),
    };
  }
  const db = {
    collection: doc,
    getAll: (...refs: Array<{ get(): Promise<unknown> }>) => Promise.all(refs.map((r) => r.get())),
  } as unknown as Firestore;
  const tx = {
    get: (target: { get(): Promise<unknown> }) => target.get(),
    set: (target: { path: string }, data: Record<string, unknown>) => records.set(target.path, data),
    update: (target: { path: string }, data: Record<string, unknown>) =>
      records.set(target.path, { ...records.get(target.path), ...data }),
  } as unknown as Transaction;
  const intent: PrivatePublishingIntent = {
    sermonId: 's',
    generation: 1,
    actorUid: 'u',
    action: 'publish',
    payload: {},
    destinations: { listIds: ['a', 'b', 'c', 'd'], soundcloud: false },
  };
  jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
  jest.mocked(buildPublishingListDestinationPlan).mockImplementation(async ({ operation, remoteId }) => ({
    operation,
    resources: [{ provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId: remoteId }],
    graphFingerprint: 'hash',
    structureFingerprint: 'hash',
    otherRows: {},
    canonicalPaths: [],
  }));
  jest.mocked(addPublishingListDestination).mockImplementation(async (remoteId) => {
    await Promise.resolve();
    const id = remoteId.slice('remote-'.length);
    const operation = operationFor(id);
    expect(getPublishingMutationOperation()).toBe(operation);
    expect(getPublishingListDestination()).toBe(operation);
    writes.push(remoteId);
    claims.add(sessionPath(operation));
    if (id === 'a')
      throw Object.assign(new Error('original request unresolved'), { code: 'PROVIDER_MUTATION_UNRESOLVED' });
    records.set('lists/' + id, { ...records.get('lists/' + id), title: 'Current ' + id });
    return { listItemId: 'row-' + id };
  });
  let foreignListHeld = true;
  const run = () =>
    runDurablePublishingOperation(
      ref.jobId,
      () =>
        publishListDestinations({
          db,
          ref,
          intent,
          mediaId: 'media',
          destinations: intent.destinations.listIds.map((listId) => ({
            listId,
            rootId: listId,
            remoteId: 'remote-' + listId,
          })),
          authorize: async () => {},
          commitCurrent: async (write) => write(tx),
        }),
      undefined,
      {
        purpose: 'desired',
        beginProviderMutationPlan: async ({ operation }) => {
          if (foreignListHeld && operation === operationFor('d'))
            throw new ForeignProviderMutationLockError('PROVIDER_MUTATION_UNRESOLVED', 'b'.repeat(64));
          const scope = { ...ref, operation };
          records.set(sessionPath(operation), { scope, state: 'active' });
        },
        prepareProviderMutationPlanCommit: async (_tx, { operation }) => ({
          alreadyCommitted: false,
          commit: () => {
            records.get(sessionPath(operation))!.state = 'committed';
          },
        }),
      }
    );
  jest.mocked(withSubsplashLocks).mockRejectedValueOnce({ details: { code: 'SUBSPLASH_LOCK_BUSY' } });
  await expect(run()).rejects.toMatchObject({ code: 'PUBLISHING_LIST_RESOURCE_BUSY' });
  expect(writes).toEqual([]);
  expect(jest.mocked(withSubsplashLocks)).toHaveBeenCalledWith(
    ['media-item:media'],
    expect.any(Function),
    expect.objectContaining({ waitTimeoutMs: 0 })
  );
  await expect(run()).rejects.toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
  expect(writes.sort()).toEqual(['remote-a', 'remote-b', 'remote-c']);
  expect(records.get(sessionPath(operationFor('a')))?.state).toBe('active');
  expect(records.get('sermons/s/sermonLists/a')).toBeUndefined();
  for (const id of ['b', 'c']) {
    expect(records.get(sessionPath(operationFor(id)))).toMatchObject({
      state: 'committed',
      publishedDestinationId: id,
    });
    expect(records.get('sermons/s/sermonLists/' + id)).toMatchObject({
      title: 'Current ' + id,
      uploadStatus: { status: 'UPLOADED', listItemId: 'row-' + id },
    });
  }
  await expect(run()).rejects.toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
  expect(writes).toHaveLength(3);
  foreignListHeld = false;
  await expect(run()).rejects.toMatchObject({ code: 'PROVIDER_MUTATION_UNRESOLVED' });
  expect(writes).toEqual(['remote-a', 'remote-b', 'remote-c', 'remote-d']);
  expect(records.get(sessionPath(operationFor('d')))).toMatchObject({
    state: 'committed',
    publishedDestinationId: 'd',
  });
  // A post-lock graph change with certified zero sends is terminal for its
  // original operation. A retry must preserve that reason and never reopen it.
  records.set(sessionPath(operationFor('a')), { scope: { ...ref, operation: operationFor('a') }, state: 'aborted' });
  claims.delete(sessionPath(operationFor('a')));
  const attempts = jest.mocked(addPublishingListDestination).mock.calls.length;
  await expect(run()).rejects.toMatchObject({ code: 'PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT' });
  expect(addPublishingListDestination).toHaveBeenCalledTimes(attempts);
  expect(withSubsplashLocks).toHaveBeenCalledWith(['media-item:media'], expect.any(Function), expect.any(Object));
  expect(withSubsplashLocks).toHaveBeenCalledWith(
    ['list:remote-b'],
    expect.any(Function),
    expect.objectContaining({ waitTimeoutMs: 0 })
  );

  // A known unsent collision can hand off in this activity. Committed
  // siblings must be recovered, even after a second pass over the list set.
  const a = sessionPath(operationFor('a'));
  records.set(a, {
    scope: { ...ref, operation: operationFor('a') },
    state: 'committed',
    publishedMediaId: 'media',
    publishedDestinationId: 'a',
  });
  records.delete(sessionPath(operationFor('d')));
  claims.delete(sessionPath(operationFor('d')));
  records.delete(sessionPath(operationFor('c')));
  claims.delete(sessionPath(operationFor('c')));
  jest.mocked(assertSubsplashMediaItemExists).mockClear();
  let held = false,
    busy = true;
  jest.mocked(withSubsplashLocks).mockImplementation(async (keys, run) => {
    if (keys[0] === 'media-item:media') {
      held = true;
      try {
        return await run();
      } finally {
        held = false;
      }
    }
    expect(assertSubsplashMediaItemExists).toHaveBeenCalledTimes(busy ? 1 : 2);
    if (['list:remote-c', 'list:remote-d'].includes(keys[0]) && busy)
      throw { details: { code: 'SUBSPLASH_LOCK_BUSY', locked_keys: keys } };
    return run();
  });
  jest.mocked(observeBusyList).mockImplementation(async (key) => {
    expect(held).toBe(false);
    expect(['list:remote-c', 'list:remote-d']).toContain(key);
    await Promise.resolve();
    busy = jest.mocked(observeBusyList).mock.calls.length < 2;
  });
  await run();
  expect(
    jest
      .mocked(observeBusyList)
      .mock.calls.map(([key]) => key)
      .sort()
  ).toEqual(['list:remote-c', 'list:remote-d']);
  expect(writes.slice(4).sort()).toEqual(['remote-c', 'remote-d']);
});

test('a busy list names the task that holds it only when that task needs review', async () => {
  let holder: Record<string, unknown> = { state: 'needs_attention' };
  const session = 'b'.repeat(64);
  const records: Record<string, Record<string, unknown>> = {
    'lists/a': { subsplashId: 'remote-a' },
    [`${PROVIDER_MUTATION_SESSIONS}/${session}`]: { 'scope.jobId': 'holder' },
  };
  const doc = (path: string): unknown => ({
    id: path.split('/').pop(),
    collection: (key: string) => doc(path + '/' + key),
    doc: (key: string) => doc(path + '/' + key),
    get: async () => {
      const data = path === 'durableJobs/holder' ? holder : records[path];
      return { exists: Boolean(data), get: (field: string) => data?.[field], data: () => data };
    },
  });
  jest.mocked(withSubsplashLocks).mockImplementation(async (_keys, run) => run());
  jest.mocked(addPublishingListDestination).mockClear();
  const run = () =>
    runDurablePublishingOperation(
      ref.jobId,
      () =>
        publishListDestinations({
          db: { collection: doc } as unknown as Firestore,
          ref,
          intent: { sermonId: 's', destinations: { listIds: ['a'] } } as PrivatePublishingIntent,
          mediaId: 'media',
          destinations: [{ listId: 'a', rootId: 'a', remoteId: 'remote-a' }],
          authorize: async () => {},
          commitCurrent: async () => {},
        }),
      undefined,
      {
        purpose: 'desired',
        beginProviderMutationPlan: async () => {
          throw new ForeignProviderMutationLockError('PROVIDER_MUTATION_UNRESOLVED', session);
        },
      }
    );
  const busy = { code: 'PUBLISHING_LIST_RESOURCE_BUSY', mutationSessionId: session };
  await expect(run()).rejects.toMatchObject({ ...busy, details: { blockingJobId: 'holder' } });
  holder = { state: 'cancel_requested', attention: { kind: 'external_result_unknown' } };
  await expect(run()).rejects.toMatchObject({ ...busy, details: { blockingJobId: 'holder' } });
  for (const state of ['running', 'cancel_requested']) {
    holder = { state };
    const error = await run().catch((failure) => failure);
    expect(error).toMatchObject(busy);
    expect(error.details).toBeUndefined();
  }
  expect(addPublishingListDestination).not.toHaveBeenCalled();
});

test('discovery hints are single use, scoped, bounded and never bypass a possible continuation', async () => {
  const { consumeDiscovery, prefetchListDiscovery } = await import('./listDestinations');
  const { OverflowBehavior } = await import('@upperroom/shared/types/List');
  const helpers = await import('../../helpers/addToListHelpers');
  const rows = jest
    .spyOn(helpers, 'getFullListRows')
    .mockResolvedValue([])
    .mockResolvedValueOnce([{ type: 'list' } as never]);
  const db = {
    collection: () => ({ doc: (id: string) => id }),
    getAll: jest.fn(async (...args: unknown[]) =>
      args.slice(0, -1).map((id) => ({
        id,
        get: (key: string) =>
          key === 'overflowBehavior' ? OverflowBehavior.CREATENEWLIST : key === 'subsplashId' ? id : undefined,
      }))
    ),
  } as unknown as Firestore;
  const intent = { action: 'publish', destinations: { listIds: ['a', 'b', 'c', 'd'] } } as PrivatePublishingIntent;
  try {
    await prefetchListDiscovery(db, ref, intent);
    expect(rows).toHaveBeenCalledTimes(3);
    expect(consumeDiscovery(ref, 'a', 'a')).toBe(false);
    expect(consumeDiscovery({ ...ref, jobId: 'other' }, 'b', 'b')).toBe(false);
    expect(consumeDiscovery(ref, 'b', 'changed')).toBe(false);
    expect(consumeDiscovery(ref, 'b', 'b')).toBe(true);
    expect(consumeDiscovery(ref, 'b', 'b')).toBe(false);
    expect(consumeDiscovery(ref, 'd', 'd')).toBe(false);
  } finally {
    rows.mockRestore();
  }
});
