// Register the transport and callable mocks before loading any publishing code.
import { subsplashMock, type AddToListHandler } from './mocks';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import {
  beginProviderMutationPlan,
  runDurablePublishingOperation,
  runPublishingListDestination,
} from '../../temporal/publishing/durableOperationContext';
import { testCallableAuth } from '../helpers/callableAuth';
import { OverflowBehavior } from '@upperroom/shared/types/List';
import { clearFirestore, createListDocument, getListBySubsplashId } from './firestoreHelpers';
import addToList, { addPublishingListDestination } from '../../addToList';
import { preparePublishingContinuation } from '../../helpers/publishContinuation';
import { freezeListMutationProjection } from '../../helpers/addToListHelpers';
import { markListOverflowLinkDomain as markOverflow } from '../../markListOverflowLink';
import { ensureCanPerformStrictPublishedMutation } from '../../helpers/publishedListDrift';
import { getRemoteRowResourceId } from '../../helpers/remoteChainItems';
import type { SubsplashListRow } from '../../types/Subsplash';

// Use the real drift audit and Firestore. Only the Subsplash transport is simulated.
const root = 'speaker';
const title = 'HE Bishop Youssef';
const more = 'more-speaker';
const moreTitle = `More ${title} sermons`;
const overflowBehavior = OverflowBehavior.CREATENEWLIST;
const row = (
  listId: string,
  position: number,
  id: string,
  type: 'media-item' | 'list' = 'media-item'
): SubsplashListRow => ({
  id: `row-${listId}-${position}`,
  app_key: '9XTSHD',
  method: 'static',
  position,
  type,
  _embedded: { 'source-list': { id: listId }, [type]: { id } },
});
const publish = async (id: string, maxListSize = 200) =>
  (
    await (addToList as unknown as AddToListHandler)({
      auth: testCallableAuth('admin'),
      data: { destinationListIds: [root], mediaItem: { type: 'media-item', id }, maxListSize },
    })
  )[0];
const read = async (id: string) => (await getListBySubsplashId(id))?.data();
const ids = (id: string) => subsplashMock.getListRows(id).map(getRemoteRowResourceId);

async function seed(count: number, last: string, pointer?: string) {
  subsplashMock.createList(root, title, count, 200);
  const rows = Array.from({ length: count - 1 }, (_, i) => row(root, i + 1, `media-${i + 1}`));
  rows.push(row(root, count, last, 'list'));
  subsplashMock.listRows.set(root, rows);
  return createListDocument({
    id: 'owner',
    subsplashId: root,
    title,
    overflowBehavior,
    count,
    moreSermonsRef: pointer,
  });
}

async function child(owner = 'owner', depth = 1) {
  subsplashMock.createList(more, moreTitle, 1, 200, 'Page 1');
  subsplashMock.listRows.set(more, [row(more, 1, 'older')]);
  return createListDocument({
    subsplashId: more,
    title: moreTitle,
    overflowBehavior,
    isMoreSermonsList: true,
    isRootList: false,
    rootListId: owner,
    overflowDepth: depth,
    count: 1,
  });
}

beforeEach(async () => {
  await clearFirestore();
  subsplashMock.reset();
  subsplashMock.maxListSize = 200;
});

it('preserves the real continuation on retry, promotion and the next overflowing publish', async () => {
  const owner = await seed(199, more, more);
  await child(owner);
  const series = [
    ['psalms', 44],
    ['revelation', 70],
  ] as const;
  const original = new Map<string, Awaited<ReturnType<typeof read>>>();
  for (const [id, position] of series) {
    subsplashMock.listRows.get(root)![position - 1] = row(root, position, id, 'list');
    subsplashMock.createList(id, id);
    await createListDocument({ subsplashId: id, title: id, overflowBehavior, isRootList: true, overflowDepth: 0 });
    original.set(id, await read(id));
  }
  const order = [...ids(root).slice(0, -1), ...ids(more)];
  for (const id of ['media-1', 'media-100', 'new-sermon']) {
    expect(await publish(id)).toMatchObject({ status: 'success' });
    const prior = order.indexOf(id);
    if (prior !== -1) order.splice(prior, 1);
    order.unshift(id);
    expect((await read(root))?.moreSermonsRef).toBe(more);
    expect(ids(root).at(-1)).toBe(more);
    expect([...ids(root).slice(0, -1), ...ids(more)]).toEqual(order);
    for (const [seriesId] of series) expect(await read(seriesId)).toEqual(original.get(seriesId));
    await ensureCanPerformStrictPublishedMutation(owner, 'fake-token', 'publish');
  }
  expect(subsplashMock.getHistory().some((event) => event.event === 'create-list')).toBe(false);
});

it('treats an ordinary terminal list as content, even at 199 of 200 rows', async () => {
  await seed(199, 'series');
  subsplashMock.createList('series', 'More talks from HE Bishop Youssef');
  await createListDocument({ subsplashId: 'series', title: 'Series', overflowBehavior, isRootList: true });
  const before = await read('series');
  for (const id of ['media-1', 'media-2', 'new-sermon']) {
    expect(await publish(id)).toMatchObject({ status: 'success' });
    expect((await read(root))?.moreSermonsRef).toBeUndefined();
    expect(await read('series')).toEqual(before);
  }
  expect(ids(root)).toHaveLength(200);
  expect(ids(root).at(-1)).toBe('series');
});

it('does not adopt a remote-only series from overlapping title words', async () => {
  await seed(3, 'archive');
  subsplashMock.createList('archive', 'More HE Bishop Youssef sermons archive');
  expect(await publish('media-1')).toMatchObject({ status: 'success' });
  expect((await read(root))?.moreSermonsRef).toBeUndefined();
  expect(await read('archive')).toBeUndefined();
});

it.each(['owned', 'remote'])('repairs a unique terminal continuation with %s evidence', async (evidence) => {
  await seed(4, more);
  if (evidence === 'owned') await child();
  else {
    subsplashMock.createList(more, moreTitle, 1, 200, 'Page 1');
    subsplashMock.listRows.set(more, [row(more, 1, 'older')]);
  }
  expect(await publish('media-1')).toMatchObject({ status: 'success' });
  expect((await read(root))?.moreSermonsRef).toBe(more);
  expect(await read(more)).toMatchObject({ isMoreSermonsList: true, rootListId: 'owner', overflowDepth: 1 });
  expect((await read(more))?.moreSermonsRef).toBeUndefined();
  await ensureCanPerformStrictPublishedMutation('owner', 'fake-token', 'publish');
});

it.each(['owner', 'depth', 'parent', 'duplicate document', 'duplicate row', 'nonterminal', 'standalone'])(
  'blocks conflicting %s evidence before promotion or recovery can rewrite metadata',
  async (conflict) => {
    await seed(4, more, ['nonterminal', 'standalone'].includes(conflict) ? more : undefined);
    if (conflict === 'standalone') {
      subsplashMock.createList(more, moreTitle, 1, 200, 'Page 1');
      subsplashMock.listRows.set(more, [row(more, 1, 'older')]);
      await createListDocument({ subsplashId: more, title: 'Standalone', overflowBehavior, isRootList: true });
    } else await child(conflict === 'owner' ? 'another' : 'owner', conflict === 'depth' ? 2 : 1);
    if (conflict === 'parent')
      await createListDocument({ subsplashId: 'other', title, overflowBehavior, moreSermonsRef: more });
    if (conflict === 'duplicate document') await child();
    if (conflict === 'duplicate row') subsplashMock.listRows.get(root)![2] = row(root, 3, more, 'list');
    if (conflict === 'nonterminal') subsplashMock.listRows.get(root)!.reverse();
    const before = [await read(root), await read(more)];
    expect(await publish('media-2')).toMatchObject({ status: 'error', errorCode: 'failed-precondition' });
    expect(subsplashMock.getHistory()).toEqual([]);
    expect([await read(root), await read(more)]).toEqual(before);
  }
);

it('refuses an owned page earlier in the list when the parent link is missing', async () => {
  await seed(4, 'psalms');
  await child();
  subsplashMock.listRows.get(root)![2] = row(root, 3, more, 'list');
  expect(await publish('new-sermon')).toMatchObject({ status: 'error', errorCode: 'failed-precondition' });
  expect((await read(root))?.moreSermonsRef).toBeUndefined();
  expect(subsplashMock.getHistory()).toEqual([]);
});

it('blocks two different records claiming the same missing depth', async () => {
  await seed(4, more);
  await child();
  await createListDocument({
    subsplashId: 'rival',
    title: moreTitle,
    overflowBehavior,
    rootListId: 'owner',
    isMoreSermonsList: true,
    overflowDepth: 1,
  });
  expect(await publish('new-sermon', 4)).toMatchObject({ status: 'error', errorCode: 'failed-precondition' });
  expect((await read(root))?.moreSermonsRef).toBeUndefined();
  expect(subsplashMock.getHistory()).toEqual([]);
});

it('blocks a duplicate stored continuation even when one matching row is terminal', async () => {
  await seed(4, more, more);
  await child();
  subsplashMock.listRows.get(root)![2] = row(root, 3, more, 'list');
  await expect(ensureCanPerformStrictPublishedMutation('owner', 'fake-token', 'publish')).rejects.toMatchObject({
    details: { issues: expect.arrayContaining([expect.objectContaining({ code: 'CONTINUATION_ROW_INVALID' })]) },
  });
  expect(await publish('media-1')).toMatchObject({ status: 'error', errorCode: 'failed-precondition' });
  expect(subsplashMock.getHistory()).toEqual([]);
});

it('retries a top sermon through the Temporal destination without reclassifying a series', async () => {
  await seed(5, more, more);
  await child();
  subsplashMock.listRows.get(root)![2] = row(root, 3, 'psalms', 'list');
  await createListDocument({ subsplashId: 'psalms', title: 'Psalms', overflowBehavior, isRootList: true });
  const original = await read('psalms');
  const operation = 'publishing:job:lists:destination:speaker';
  const result = await runDurablePublishingOperation(
    'job',
    () =>
      runPublishingListDestination(operation, async () => {
        await beginProviderMutationPlan({
          operation,
          resources: [root, more].map((resourceId) => ({
            provider: 'subsplash',
            account: 'app:9XTSHD',
            resourceType: 'list',
            resourceId,
          })),
        });
        return addPublishingListDestination(root, { type: 'media-item', id: 'media-1' }, 'fake-token', operation);
      }),
    async (write) => firebaseAdmin.firestore().runTransaction(write),
    { purpose: 'desired', beginProviderMutationPlan: async () => {} }
  );
  expect(result.listItemId).toBe('row-speaker-1');
  expect(await read('psalms')).toEqual(original);
  expect((await read(root))?.moreSermonsRef).toBe(more);
  expect(subsplashMock.getHistory()).toEqual([]);
});

it('rejects duplicate continuation rows in a Temporal projection before freezing any writes', async () => {
  await seed(4, more, more);
  await child();
  const rows = subsplashMock.getListRows(root);
  rows[2] = row(root, 3, more, 'list');
  await expect(
    runDurablePublishingOperation(
      'job',
      async () => {
        await beginProviderMutationPlan({ operation: 'destination', resources: [] });
        return freezeListMutationProjection({ listId: root, rows, method: 'PATCH', step: 'patch', payload: {} });
      },
      async (write) => firebaseAdmin.firestore().runTransaction(write),
      { purpose: 'desired', beginProviderMutationPlan: async () => {} }
    )
  ).rejects.toThrow('PUBLISHING_LIST_CONTINUATION_INVALID');
  expect(subsplashMock.getHistory()).toEqual([]);
});

it('recovers a lost Temporal edge before the destination plan can omit the child lease', async () => {
  await seed(4, more);
  await child();
  const authorize = jest.fn().mockResolvedValue(undefined);
  await runDurablePublishingOperation(
    'job',
    () => preparePublishingContinuation(root, 'owner', 'fake-token', authorize),
    async (write) => firebaseAdmin.firestore().runTransaction(write),
    { purpose: 'desired' }
  );
  expect(authorize).toHaveBeenCalledTimes(1);
  expect((await read(root))?.moreSermonsRef).toBe(more);
  expect(subsplashMock.getHistory()).toEqual([]);
});

it.each(['stored', 'remote'])('refuses manual conversion of a %s standalone series', async (kind) => {
  await seed(4, 'psalms');
  subsplashMock.createList('psalms', 'Psalms');
  if (kind === 'stored') await createListDocument({ subsplashId: 'psalms', title: 'Psalms', overflowBehavior });
  const before = await read('psalms');
  const request = {
    auth: testCallableAuth('admin'),
    data: { rootListId: 'owner', physicalFirestoreListId: 'owner', rowId: 'row-speaker-4' },
  };
  await expect((markOverflow as unknown as (input: typeof request) => Promise<unknown>)(request)).rejects.toMatchObject(
    { code: 'failed-precondition' }
  );
  expect(await read('psalms')).toEqual(before);
  expect((await read(root))?.moreSermonsRef).toBeUndefined();
  expect(subsplashMock.getHistory()).toEqual([]);
});
