import { getPublishingMutationOperation, runDurableTransaction } from '../temporal/publishing/durableOperationContext';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { OverflowBehavior } from '@upperroom/shared/types/List';
import type { QueryDocumentSnapshot } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import type { SubsplashListRow } from '../types/Subsplash';
import { withSubsplashLocks } from '../locks/withSubsplashLocks';
import { getConfiguredMaxListSize } from './listCapacity';
import { getFullListRows, getListDetails } from './addToListHelpers';
import { buildOverflowListMetadata, buildOverflowListSubtitle, buildOverflowListTitle } from './listOverflowChain';
import { ensureCanPerformStrictPublishedMutation, PUBLISHED_LIST_DRIFT_BLOCKED_CODE } from './publishedListDrift';
import { getRemoteRowResourceId, getRemoteRowSubtitle, getRemoteRowTitle } from './remoteChainItems';

const db = firebaseAdmin.firestore();
const text = (value: unknown) => (typeof value === 'string' ? value.trim() || undefined : undefined);

export function continuationConflict(rootListId: string, message: string): never {
  throw new HttpsError('failed-precondition', message, {
    code: PUBLISHED_LIST_DRIFT_BLOCKED_CODE,
    rootListId,
    action: 'publish',
    issues: [{ code: 'CONTINUATION_ROW_INVALID', severity: 'blocking', message }],
  });
}

/**
 * A nested series is content. A continuation is one specific, terminal edge.
 * Repair a lost edge only when the child already belongs at that depth or a
 * remote-only page has both pieces of metadata written by createNewList.
 */
export async function resolvePublishContinuation(
  parent: QueryDocumentSnapshot,
  rows: SubsplashListRow[],
  token: string,
  maxListSize: number
): Promise<string | undefined> {
  const data = parent.data();
  const stored = text(data.moreSermonsRef);
  const last = rows[rows.length - 1];
  const target = last?.type === 'list' ? getRemoteRowResourceId(last) : undefined;
  if (!stored && data.overflowBehavior !== OverflowBehavior.CREATENEWLIST) return;
  const rootId = text(data.rootListId) ?? parent.id;
  const depth = data.isMoreSermonsList === true ? data.overflowDepth : 0;
  const fail = (reason: string): never => continuationConflict(rootId, `List ${parent.id}: ${reason}`);
  if (stored && target !== stored) return fail('the stored continuation must be the final row.');
  if (
    (text(data.manualOverflowTargetSubsplashId) && text(data.manualOverflowTargetSubsplashId) !== target) ||
    (text(data.manualOverflowRowId) && text(data.manualOverflowRowId) !== last?.id)
  )
    return fail('the manually selected continuation does not match the terminal row.');
  const lists = db.collection('lists');
  if (!stored && (data.hasOverflowPages === true || rows.some((row) => row.type === 'list'))) {
    // A known orphan earlier on the page must not silently become ordinary content.
    const pages = await lists.where('rootListId', '==', rootId).get();
    if (pages.docs.some((doc) => doc.get('overflowDepth') === depth + 1 && doc.get('subsplashId') !== target))
      return fail('the owned continuation is missing or not terminal.');
  }
  if (!target) return;
  if (
    target === data.subsplashId ||
    !Number.isInteger(depth) ||
    depth < 0 ||
    (data.isMoreSermonsList === true && (depth === 0 || rootId === parent.id))
  ) {
    return fail('invalid continuation ancestry.');
  }
  const targets = lists.where('subsplashId', '==', target).limit(2);
  const parents = lists.where('moreSermonsRef', '==', target).limit(2);
  const [matches, owners] = await Promise.all([targets.get(), parents.get()]);
  const child = matches.docs[0];
  const childData = child?.data();
  if (matches.size > 1) return fail('multiple records identify the terminal list.');
  if (!stored && child && childData?.isMoreSermonsList !== true) {
    if (childData?.rootListId === rootId || childData?.overflowDepth > 0)
      return fail('the terminal list has conflicting ownership.');
    return; // Never turn a standalone Firestore series into a page, even by name.
  }
  if (owners.docs.some((doc) => doc.id !== parent.id) || (stored && owners.size !== 1))
    return fail('the terminal list has a different parent.');
  if (
    child &&
    (childData?.isMoreSermonsList !== true ||
      childData.isRootList === true ||
      (childData.rootListId != null && text(childData.rootListId) !== rootId) ||
      (childData.overflowDepth != null && childData.overflowDepth !== depth + 1) ||
      child.id === rootId ||
      child.id === parent.id ||
      [target, data.subsplashId].includes(childData.moreSermonsRef))
  )
    return fail('the terminal list is not an owned overflow page.');

  const unique = rows.filter((row) => row.type === 'list' && getRemoteRowResourceId(row) === target).length === 1;
  if (stored) {
    if (!unique || !child) return fail('the stored continuation must identify one row and one child.');
    return stored;
  }

  const root = rootId === parent.id ? data : (await lists.doc(rootId).get()).data();
  const rootName = text(root?.name) ?? text(root?.title);
  if (!rootName || root?.subsplashId === target) return fail('cannot identify a unique root.');
  const title = buildOverflowListTitle(rootName);
  const subtitle = buildOverflowListSubtitle(depth + 1);
  const owned = childData?.rootListId === rootId && childData.overflowDepth === depth + 1;
  if (!owned) {
    const details = await getListDetails(target, token);
    if (details.id !== target) return fail('the terminal list identity changed.');
    if (text(details.title) !== title || text(details.subtitle) !== subtitle) {
      if (child || text(details.title) === title || getRemoteRowTitle(last) === title)
        return fail('the terminal list lacks matching page identity.');
      return;
    }
    if (
      (getRemoteRowTitle(last) && getRemoteRowTitle(last) !== title) ||
      (getRemoteRowSubtitle(last) && getRemoteRowSubtitle(last) !== subtitle)
    )
      return fail('the terminal row disagrees with the remote page.');
  }
  if (
    !unique ||
    rows
      .slice(0, -1)
      .some((row) => row.type === 'list' && getRemoteRowTitle(row) === title && getRemoteRowSubtitle(row) === subtitle)
  )
    return fail('multiple rows could identify the continuation.');

  // A running provider plan only owns the original chain. Never expand it mid-flight.
  if (getPublishingMutationOperation()) return fail('the chain changed after its mutation plan was sealed.');

  // Recheck both directions inside the transaction. Never overwrite a concurrent repair.
  await runDurableTransaction(db, async (tx) => {
    const [live, children, links, siblings] = await Promise.all([
      tx.get(parent.ref),
      tx.get(targets),
      tx.get(parents),
      tx.get(lists.where('rootListId', '==', rootId)),
    ]);
    if (
      !live.updateTime?.isEqual(parent.updateTime) ||
      !links.empty ||
      children.size !== matches.size ||
      (child && (children.docs[0].id !== child.id || !children.docs[0].updateTime.isEqual(child.updateTime))) ||
      siblings.docs.some((doc) => doc.id !== child?.id && doc.get('overflowDepth') === depth + 1)
    )
      return fail('the continuation changed or another page already owns this depth.');
    const now = Date.now();
    if (!child) {
      const ref = lists.doc();
      const inherited = { ...data };
      delete inherited.moreSermonsRef;
      delete inherited.manualOverflowTargetSubsplashId;
      delete inherited.manualOverflowRowId;
      delete inherited.hasOverflowPages;
      delete inherited.logicalCount;
      tx.create(ref, {
        ...inherited,
        id: ref.id,
        subsplashId: target,
        name: title,
        title,
        count: 0,
        images: [],
        maxListSize,
        createdAtMillis: now,
        updatedAtMillis: now,
        ...buildOverflowListMetadata({ rootListId: rootId, overflowDepth: depth + 1 }),
      });
    }
    tx.update(parent.ref, {
      moreSermonsRef: target,
      updatedAtMillis: now,
      maxListSize,
      ...(depth === 0 ? { hasOverflowPages: true } : {}),
    });
  });
  return target;
}

/** A lost link must be repaired before the worker chooses the physical lists to lease. */
export async function preparePublishingContinuation(
  remoteId: string,
  rootId: string,
  token: string,
  authorize: () => Promise<unknown>
): Promise<void> {
  const snapshot = await getFullListRows(remoteId, token);
  const last = snapshot[snapshot.length - 1];
  const target = last?.type === 'list' ? getRemoteRowResourceId(last) : undefined;
  if (!target) return;
  await withSubsplashLocks(
    [`list:${remoteId}`, `list:${target}`],
    async () => {
      await authorize();
      const matches = await db.collection('lists').where('subsplashId', '==', remoteId).limit(2).get();
      const parent = matches.docs[0];
      if (matches.size !== 1 || (text(parent.get('rootListId')) ?? parent.id) !== rootId)
        continuationConflict(rootId, 'The physical list changed while acquiring its lease.');
      if (text(parent.get('moreSermonsRef'))) return;
      const rows = await getFullListRows(remoteId, token);
      const terminal = rows[rows.length - 1];
      if (terminal?.type !== 'list' || getRemoteRowResourceId(terminal) !== target)
        continuationConflict(rootId, 'The terminal list changed while acquiring its lease.');
      await ensureCanPerformStrictPublishedMutation(rootId, token, 'publish');
      await resolvePublishContinuation(parent, rows, token, getConfiguredMaxListSize());
    },
    { waitTimeoutMs: 0 }
  );
}
