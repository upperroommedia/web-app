import { type Firestore, type QuerySnapshot, type Transaction } from 'firebase-admin/firestore';
import { OverflowBehavior } from '@upperroom/shared/types/List';
import { preparePublishingContinuation } from '../../helpers/publishContinuation';
import { uploadStatus } from '@upperroom/shared/types/SermonTypes';
import type { SubsplashMediaItem } from '@upperroom/contracts/types/Subsplash';
import { getFullListRows, runWithPublishingListDestinationProjection } from '../../helpers/addToListHelpers';
import { addPublishingListDestination, assertSubsplashMediaItemExists } from '../../addToList';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import { SUBSPLASH_LOCK_BUSY_CODE } from '../../locks/lockTypes';
import { authenticateSubsplash } from '../../subsplashUtils';
import {
  timePublishing,
  recordPublishingTime,
  abortProviderMutationPlan,
  beginProviderMutationPlan,
  prepareProviderMutationPlanCommit,
  runPublishingListDestination,
} from './durableOperationContext';
import {
  buildPublishingListDestinationPlan,
  assertListDestinationPlanCurrent,
  sameMutationResources,
} from './mutationResourcePlan';
import { isTransientGrpcError } from './operationErrors';
import {
  ForeignProviderMutationLockError,
  PROVIDER_MUTATION_SESSIONS,
  providerMutationFingerprint,
  type ProviderMutationResource,
} from './providerMutationGuard';
import type { PrivatePublishingIntent, PublishingJobRef } from './types';

import {
  LIST_DESTINATION_LIMIT,
  type ListDestination,
  listDestinationOperation,
  prioritizedDestinationRoots,
  ListDestinationCapacityError,
} from './listDestinationAuthority';
/** A task that itself needs review will not release the list on its own, so name it. */
export async function heldByAnotherTask(db: Firestore, sessionId?: string) {
  const busy = failure('PUBLISHING_LIST_RESOURCE_BUSY', sessionId);
  try {
    const owner = sessionId && (await db.collection(PROVIDER_MUTATION_SESSIONS).doc(sessionId).get());
    const jobId = owner && owner.get('scope.jobId');
    if (typeof jobId !== 'string') return busy;
    const job = await db.collection('durableJobs').doc(jobId).get();
    // A cancelled task that is still cleaning up by itself has nothing to review.
    const needsReview =
      job.get('state') === 'needs_attention' || (job.get('state') === 'cancel_requested' && job.get('attention'));
    return needsReview ? Object.assign(busy, { details: { blockingJobId: jobId } }) : busy;
  } catch {
    return busy;
  }
}
class RetainedDestinationError extends Error {
  constructor(readonly original: unknown) {
    super('A list destination still occupies its durable slot', { cause: original });
  }
}
const failure = (code: string, mutationSessionId?: string) =>
  Object.assign(new Error(code), { code, ...(mutationSessionId ? { mutationSessionId } : {}) });

/** Saved on the session once every Subsplash request for a list has finished.
 * A crash between two acknowledged requests looks the same as a finished list,
 * so acknowledgements alone never allow a retry to finish the local step. */
interface FinishedProviderWork {
  listId: string;
  remoteId: string;
  mediaId: string;
  listItemId: string;
  requestCount: number;
  requestDigest: string;
}
/** Undefined unless every recorded request has its own acknowledgement. */
function acknowledgedRequests(requests: QuerySnapshot) {
  if (!requests.size || requests.docs.some((doc) => doc.get('state') !== 'acknowledged')) return;
  return {
    requestCount: requests.size,
    requestDigest: providerMutationFingerprint(
      requests.docs
        .map((doc) => [doc.id, ...['step', 'method', 'fingerprint', 'claim'].map((key) => String(doc.get(key)))])
        .sort(([a], [b]) => a.localeCompare(b))
    ),
  };
}

/** The lists to hold changed before anything was opened or sent. */
class ListChainChangedError extends Error {}
/** Another publish can finish between planning and holding the lists, for example
 * after adding an overflow page. Start this destination again, as if it came later. */
const planAgainWhenChainChanges =
  <T>(publish: (destination: T) => Promise<void>) =>
  async (destination: T): Promise<void> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await publish(destination);
      } catch (error) {
        if (!(error instanceof ListChainChangedError)) throw error;
      }
    }
    throw failure('PUBLISHING_LIST_RESOURCE_BUSY');
  };

type Destination = Pick<ListDestination, 'listId' | 'rootId'>;
export async function runListDestinationGroups<T extends Destination>(
  destinations: T[],
  publish: (destination: T) => Promise<void>,
  priorityRoots: ReadonlySet<string> = new Set()
): Promise<void> {
  const byRoot = new Map<string, T[]>();
  for (const dest of destinations) {
    const group = byRoot.get(dest.rootId);
    if (group) group.push(dest);
    else byRoot.set(dest.rootId, [dest]);
  }
  const groups = [...byRoot.values()].sort(
    (a, b) => Number(priorityRoots.has(b[0].rootId)) - Number(priorityRoots.has(a[0].rootId))
  );
  // Prefer an original uncertain claim over a retryable busy lock in the
  // aggregate result. Preserve selection order between equally serious errors.
  const failures = new Map<string, unknown>();
  let next = 0;
  async function worker() {
    while (next < groups.length) {
      const group = groups[next++];
      for (const destination of group) {
        try {
          await publish(destination);
        } catch (error) {
          failures.set(destination.listId, error);
          // An uncertain destination continues occupying one of the three durable
          // slots after this call returns. Only remaining lanes may take new work.
          if (error instanceof ListDestinationCapacityError || error instanceof RetainedDestinationError) return;
          break;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LIST_DESTINATION_LIMIT, groups.length) }, worker));
  if (failures.size) {
    const ordered = destinations.filter((d) => failures.has(d.listId)).map((d) => failures.get(d.listId));
    const original = (error: unknown) => (error instanceof RetainedDestinationError ? error.original : error);
    const codes = (error: unknown) => {
      const value = original(error) as { code?: string; details?: { code?: string } } | null;
      return [value?.code, value?.details?.code];
    };
    throw original(
      ordered.find((e) =>
        codes(e).some(
          (code) => code === 'PROVIDER_MUTATION_UNRESOLVED' || code === 'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED'
        )
      ) ??
        ordered.find((e) => e instanceof RetainedDestinationError) ??
        ordered.find((e) => !codes(e).includes('PUBLISHING_LIST_RESOURCE_BUSY')) ??
        ordered.find((e) => (e as { details?: { blockingJobId?: string } })?.details?.blockingJobId) ??
        ordered[0]
    );
  }
}

// An advisory negative result can skip the unlocked discovery GET only.
// The strict under-lease audit still checks every row and rejects a new
// continuation outside the sealed plan. Never cache rows or permissions.
const discovery = new Map<string, number>();
const discoveryKey = (ref: PublishingJobRef, listId: string, remoteId: string) =>
  JSON.stringify([ref.projectId, ref.jobId, listId, remoteId]);
export async function prefetchListDiscovery(db: Firestore, ref: PublishingJobRef, intent: PrivatePublishingIntent) {
  if (intent.action !== 'publish' || intent.destinations.listIds.length < 2) return;
  const ids = intent.destinations.listIds.slice(0, LIST_DESTINATION_LIMIT);
  const docs = await db.getAll(...ids.map((id) => db.collection('lists').doc(id)), {
    fieldMask: ['subsplashId', 'moreSermonsRef', 'overflowBehavior'],
  });
  const candidates = docs.filter(
    (doc) =>
      doc.get('overflowBehavior') === OverflowBehavior.CREATENEWLIST &&
      !doc.get('moreSermonsRef') &&
      /^[a-zA-Z0-9_-]{1,160}$/.test(doc.get('subsplashId') ?? '')
  );
  if (!candidates.length) return;
  const token = await authenticateSubsplash();
  await Promise.allSettled(
    candidates.map(async (doc) => {
      const remote = doc.get('subsplashId');
      const rows = await getFullListRows(remote, token);
      if (rows.at(-1)?.type === 'list') return;
      if (discovery.size >= 96) discovery.delete(discovery.keys().next().value!);
      discovery.set(discoveryKey(ref, doc.id, remote), Date.now() + 30_000);
    })
  );
}
export function consumeDiscovery(ref: PublishingJobRef, listId: string, remoteId: string) {
  const key = discoveryKey(ref, listId, remoteId);
  const until = discovery.get(key);
  discovery.delete(key);
  return until !== undefined && until > Date.now();
}

interface Options {
  db: Firestore;
  ref: PublishingJobRef;
  intent: PrivatePublishingIntent;
  destinations: ListDestination[];
  mediaId: string;
  authorize(): Promise<unknown>;
  commitCurrent(write: (tx: Transaction) => Promise<void>): Promise<void>;
}

export async function publishListDestinations({
  db,
  ref,
  intent,
  mediaId,
  authorize,
  destinations,
  commitCurrent,
}: Options): Promise<void> {
  await authorize();
  const [token, priorityRoots] = await Promise.all([
    authenticateSubsplash(),
    prioritizedDestinationRoots(db, ref, destinations),
  ]);
  const mediaItem = { id: mediaId, type: 'media-item' } as SubsplashMediaItem;
  const prefix = `durable:${ref.projectId}:${ref.jobId}:${intent.sermonId}`;
  // Other callers acquire lists before media. While holding media, try list
  // leases without waiting, so an opposing caller can always finish on release.
  let enteredMediaLock = false;
  const busyErrors = new WeakSet<Error>();
  const busyKeys = new Set<string>();
  function busy(error: unknown) {
    const next = failure('PUBLISHING_LIST_RESOURCE_BUSY');
    const key = (error as { details?: { locked_keys?: string[] } })?.details?.locked_keys?.[0];
    if (typeof key === 'string') {
      busyErrors.add(next);
      busyKeys.add(key);
    }
    return next;
  }
  const attempt = () =>
    withSubsplashLocks(
      [`media-item:${mediaId}`],
      () => {
        enteredMediaLock = true;
        // Only concurrent destinations inside this media lease may share the
        // check. A retry or lease handoff always starts a new check.
        let mediaCheck: Promise<void> | undefined;
        return runListDestinationGroups(
          destinations,
          planAgainWhenChainChanges(async ({ listId, rootId, remoteId }) => {
            const destinationKey = providerMutationFingerprint(listId);
            const operation = listDestinationOperation(ref, listId);
            const scope = { projectId: ref.projectId, jobId: ref.jobId, operation };
            const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc(providerMutationFingerprint(scope));
            const listRef = db.collection('lists').doc(listId);
            const [original, listSnapshot] = await Promise.all([session.get(), listRef.get()]);
            const unresolved = () => failure('PROVIDER_MUTATION_UNRESOLVED', session.id);
            // Local writes only. Nothing here can send a Subsplash request.
            const settle = async (listItemId: string, finished?: FinishedProviderWork) => {
              let attempts = 0;
              await timePublishing(
                'tx.settleList',
                () =>
                  commitCurrent(async (tx) => {
                    attempts++;
                    const held = await tx.get(session);
                    if (finished && held.get('state') === 'active') {
                      const actual = acknowledgedRequests(await tx.get(session.collection('requests')));
                      if (
                        !actual ||
                        actual.requestCount !== finished.requestCount ||
                        actual.requestDigest !== finished.requestDigest
                      )
                        throw unresolved();
                    }
                    const [settlement, current] = await Promise.all([
                      prepareProviderMutationPlanCommit(tx, { operation }),
                      tx.get(listRef),
                    ]);
                    if (settlement.alreadyCommitted) {
                      // The commit succeeded but its response was lost.
                      if (held.get('publishedDestinationId') === listId && held.get('publishedMediaId') === mediaId)
                        return;
                      throw unresolved();
                    }
                    const currentList = current.data();
                    if (
                      !currentList ||
                      (currentList.rootListId || listId) !== rootId ||
                      currentList.subsplashId !== remoteId
                    )
                      throw failure('PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED', session.id);
                    tx.set(
                      db.collection('sermons').doc(intent.sermonId).collection('sermonLists').doc(listId),
                      {
                        ...currentList,
                        id: listId,
                        _durableMembershipJobId: ref.jobId,
                        uploadStatus: { status: uploadStatus.UPLOADED, listItemId },
                      },
                      { merge: true }
                    );
                    settlement.commit();
                    tx.update(session, { publishedDestinationId: listId, publishedMediaId: mediaId });
                  }),
                ref.jobId,
                () => attempts
              );
            };
            if (original.exists) {
              if (providerMutationFingerprint(original.get('scope')) !== providerMutationFingerprint(scope))
                throw failure('PROVIDER_MUTATION_UNRESOLVED', session.id);
              if (
                original.get('state') === 'committed' &&
                original.get('publishedDestinationId') === listId &&
                original.get('publishedMediaId') === mediaId
              )
                return;
              if (original.get('state') === 'aborted') throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
              if (original.get('state') !== 'active') throw failure('PROVIDER_MUTATION_UNRESOLVED', session.id);
              const claims = await session.collection('requests').limit(1).get();
              // A lost response requires the original claim. Fresh provider state
              // cannot authorize another request.
              if (!claims.empty) {
                const finished = original.get('finishedProviderWork') as FinishedProviderWork | undefined;
                const resources = original.get('resources') as ProviderMutationResource[] | undefined;
                if (
                  !finished?.listItemId ||
                  finished.listId !== listId ||
                  finished.remoteId !== remoteId ||
                  finished.mediaId !== mediaId ||
                  !resources?.length
                )
                  throw new RetainedDestinationError(unresolved());
                // Only the local commit was lost. Finish it from the saved receipt.
                try {
                  await withSubsplashLocks(
                    resources.map((r) => `list:${r.resourceId}`),
                    () =>
                      runPublishingListDestination(operation, async () => {
                        await authorize();
                        await beginProviderMutationPlan({ operation, resources });
                        await settle(finished.listItemId, finished);
                      }),
                    { waitTimeoutMs: 0, operationKey: operation }
                  );
                  return;
                } catch (error) {
                  throw new RetainedDestinationError(
                    (error as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE
                      ? busy(error)
                      : (error as { code?: string })?.code === 'PUBLISHING_CRITICAL_ACK_PROJECTION_REQUIRED'
                      ? unresolved()
                      : error
                  );
                }
              }
            }
            const changedBeforeSend = async (): Promise<never> => {
              if (original.exists) {
                try {
                  await runPublishingListDestination(operation, () => abortProviderMutationPlan({ operation }));
                } catch (error) {
                  throw new RetainedDestinationError(error);
                }
              }
              throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
            };
            const list = listSnapshot.data();
            if (!list || (list.rootListId || listId) !== rootId || list.subsplashId !== remoteId)
              return changedBeforeSend();
            if (
              !original.exists &&
              !list.moreSermonsRef &&
              list.overflowBehavior === OverflowBehavior.CREATENEWLIST &&
              !consumeDiscovery(ref, listId, remoteId)
            ) {
              try {
                await preparePublishingContinuation(remoteId, rootId, token, authorize);
              } catch (error) {
                if ((error as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE)
                  throw busy(error);
                throw error;
              }
            }
            const rebuild = () =>
              buildPublishingListDestinationPlan({ db, ref, intent, listId, rootId, remoteId, mediaId, operation });
            // The read is independent of every list. Resolve it once under the
            // media lease before claiming any list. Do not carry it over a handoff.
            const checkedMedia = (mediaCheck ??= timePublishing('list.mediaCheck', () =>
              assertSubsplashMediaItemExists(mediaItem, token)
            ));
            const [planned] = await Promise.all([rebuild(), checkedMedia]).catch((error: unknown) => {
              if (error instanceof Error && error.message === 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT')
                return changedBeforeSend();
              throw error;
            });
            if (!planned.resources.some((r) => r.resourceId === remoteId)) return changedBeforeSend();
            let acquired = false;
            const lockStart = performance.now();
            let enteredAt: number | undefined;
            let completed = false;
            try {
              await withSubsplashLocks(
                planned.resources.map((r) => `list:${r.resourceId}`),
                () =>
                  runPublishingListDestination(operation, async () => {
                    enteredAt = performance.now();
                    recordPublishingTime('list.acquireLease', lockStart, true, ref.jobId);
                    // Plan again now that nothing else can publish to these lists.
                    const [plan] = await Promise.all([
                      timePublishing('list.replan', rebuild),
                      timePublishing('list.authorize', authorize),
                    ]).catch((error: unknown) => {
                      if (error instanceof Error && error.message === 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT')
                        throw new ListChainChangedError();
                      throw error;
                    });
                    if (!sameMutationResources(plan, planned)) throw new ListChainChangedError();
                    await timePublishing('tx.openList', () => beginProviderMutationPlan(plan));
                    acquired = true;
                    try {
                      await timePublishing('list.revalidate', () => assertListDestinationPlanCurrent(plan, rebuild));
                    } catch (error) {
                      // Nothing was sent. A retry reopens this session and checks again.
                      if (isTransientGrpcError(error)) throw error;
                      await abortProviderMutationPlan({ operation });
                      acquired = false;
                      throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
                    }
                    const result = await runWithPublishingListDestinationProjection(
                      {
                        jobId: ref.jobId,
                        operation,
                        sermonId: intent.sermonId,
                        mediaId,
                        destination: { listId, rootId, remoteId },
                      },
                      () =>
                        addPublishingListDestination(
                          remoteId,
                          mediaItem,
                          token,
                          `${prefix}:list-add:${destinationKey}`,
                          () => checkedMedia
                        )
                    );
                    const listItemId = result.listItemId ?? result.actualPlacement?.listItemId;
                    if (!listItemId) throw failure('PUBLISHING_LIST_PARTIAL');
                    // Best effort: without this receipt a failed commit stops for review.
                    await timePublishing('tx.finishList', () =>
                      commitCurrent(async (tx) => {
                        const actual = acknowledgedRequests(await tx.get(session.collection('requests')));
                        if (!actual) return;
                        const finishedProviderWork: FinishedProviderWork = {
                          listId,
                          remoteId,
                          mediaId,
                          listItemId,
                          ...actual,
                        };
                        tx.update(session, { finishedProviderWork });
                      })
                    ).catch(() => {});
                    await settle(listItemId);
                  }),
                { waitTimeoutMs: 0, operationKey: operation }
              );
              completed = true;
            } catch (error) {
              if (enteredAt === undefined) recordPublishingTime('list.acquireLease', lockStart, false, ref.jobId);
              if (acquired) throw new RetainedDestinationError(error);
              if (error instanceof ForeignProviderMutationLockError)
                throw await heldByAnotherTask(db, error.mutationSessionId);
              if ((error as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE)
                throw busy(error);
              throw error;
            } finally {
              if (enteredAt !== undefined)
                recordPublishingTime('list.leaseThroughRelease', enteredAt, completed, ref.jobId);
            }
          }),
          priorityRoots
        );
      },
      { operationKey: `${prefix}:list-add`, waitTimeoutMs: 0 }
    );
  await attempt().catch(async (error: unknown) => {
    // Observe only confirmed, unsent RTDB contention, after all sibling
    // destinations finished and the outer media lease has been released.
    if (error instanceof Error && busyErrors.has(error)) {
      try {
        const { observeBusyList } = await import('../../locks/subsplashLockStore');
        // One shared timeout window. Waking on the first release alone
        // can strand the remaining siblings until another workflow retry.
        await timePublishing('list.waitForOwners', () =>
          Promise.all([...busyKeys].slice(0, 10).map((key) => observeBusyList(key)))
        );
      } catch {
        throw error;
      }
      // One bounded handoff. No lease is held while waiting. Re-enter all
      // fences and recover committed siblings before considering another send.
      await authorize();
      enteredMediaLock = false;
      try {
        await attempt();
        return;
      } catch (retry) {
        if (!enteredMediaLock && (retry as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE)
          throw failure('PUBLISHING_LIST_RESOURCE_BUSY');
        throw retry;
      }
    }
    // The media lease failed before any destination was touched. Never
    // reinterpret a provider error from inside the callback as a safe retry.
    if (!enteredMediaLock && (error as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE)
      throw failure('PUBLISHING_LIST_RESOURCE_BUSY');
    throw error;
  });
}
