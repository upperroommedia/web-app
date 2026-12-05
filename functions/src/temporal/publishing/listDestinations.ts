import { type Firestore, type Transaction } from 'firebase-admin/firestore';
import { uploadStatus } from '@upperroom/shared/types/SermonTypes';
import type { SubsplashMediaItem } from '@upperroom/contracts/types/Subsplash';
import { addPublishingListDestination } from '../../addToList';
import { withSubsplashLocks } from '../../locks/withSubsplashLocks';
import { SUBSPLASH_LOCK_BUSY_CODE } from '../../locks/lockTypes';
import { authenticateSubsplash } from '../../subsplashUtils';
import {
  abortProviderMutationPlan,
  beginProviderMutationPlan,
  prepareProviderMutationPlanCommit,
  runPublishingListDestination,
} from './durableOperationContext';
import { buildPublishingListDestinationPlan, assertMutationResourcePlanCurrent } from './mutationResourcePlan';
import {
  ForeignProviderMutationLockError,
  PROVIDER_MUTATION_SESSIONS,
  providerMutationFingerprint,
} from './providerMutationGuard';
import type { PrivatePublishingIntent, PublishingJobRef } from './types';

import {
  LIST_DESTINATION_LIMIT,
  listDestinationOperation,
  prioritizedDestinationRoots,
  ListDestinationCapacityError,
} from './listDestinationAuthority';
const retainedErrors = new WeakSet<object>();
function retainLane(error: unknown): never {
  const cause = error instanceof Error ? error : new Error(String(error));
  retainedErrors.add(cause);
  throw cause;
}
const failure = (code: string, mutationSessionId?: string) =>
  Object.assign(new Error(code), { code, ...(mutationSessionId ? { mutationSessionId } : {}) });

interface Destination {
  listId: string;
  rootId: string;
}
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
          if (error instanceof ListDestinationCapacityError || (error instanceof Error && retainedErrors.has(error)))
            return;
          break;
        }
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LIST_DESTINATION_LIMIT, groups.length) }, worker));
  if (failures.size) {
    const ordered = destinations.filter((d) => failures.has(d.listId)).map((d) => failures.get(d.listId));
    const code = (error: unknown) => (error as { code?: string } | null)?.code;
    throw (
      ordered.find((e) =>
        ['PROVIDER_MUTATION_UNRESOLVED', 'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED'].includes(code(e) ?? '')
      ) ??
      ordered.find((e) => code(e) !== 'PUBLISHING_LIST_RESOURCE_BUSY') ??
      ordered[0]
    );
  }
}

interface Options {
  db: Firestore;
  ref: PublishingJobRef;
  intent: PrivatePublishingIntent;
  destinations: Array<Destination & { remoteId: string }>;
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
  const token = await authenticateSubsplash();
  const priorityRoots = await prioritizedDestinationRoots(db, ref, destinations);
  const mediaItem = { id: mediaId, type: 'media-item' } as SubsplashMediaItem;
  const prefix = `durable:${ref.projectId}:${ref.jobId}:${intent.sermonId}`;
  // Other callers acquire lists before media. While holding media, try list
  // leases without waiting, so an opposing caller can always finish on release.
  await withSubsplashLocks(
    [`media-item:${mediaId}`],
    () =>
      runListDestinationGroups(
        destinations,
        async ({ listId, rootId, remoteId }) => {
          const destinationKey = providerMutationFingerprint(listId);
          const operation = listDestinationOperation(ref, listId);
          const scope = { projectId: ref.projectId, jobId: ref.jobId, operation };
          const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc(providerMutationFingerprint(scope));
          const original = await session.get();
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
            // A lost response or a crash before canonical settlement requires the
            // original claim. Fresh provider state cannot authorize another request.
            if (!claims.empty) retainLane(failure('PROVIDER_MUTATION_UNRESOLVED', session.id));
          }
          const listRef = db.collection('lists').doc(listId);
          const list = (await listRef.get()).data();
          if (!list || (list.rootListId || listId) !== rootId || list.subsplashId !== remoteId)
            throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
          const listData = { ...list, id: listId, subsplashId: remoteId };
          const rebuild = () =>
            buildPublishingListDestinationPlan({ db, ref, intent, listId, rootId, remoteId, mediaId, operation });
          const plan = await rebuild().catch((error: unknown) => {
            if (error instanceof Error && error.message === 'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT')
              throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
            throw error;
          });
          if (!plan.resources.some((r) => r.resourceId === remoteId))
            throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
          let acquired = false;
          try {
            await withSubsplashLocks(
              plan.resources.map((r) => `list:${r.resourceId}`),
              () =>
                runPublishingListDestination(operation, async () => {
                  await authorize();
                  await beginProviderMutationPlan(plan);
                  acquired = true;
                  try {
                    await assertMutationResourcePlanCurrent(plan, rebuild);
                  } catch {
                    await abortProviderMutationPlan({ operation });
                    acquired = false;
                    throw failure('PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT');
                  }
                  const result = await addPublishingListDestination(
                    remoteId,
                    mediaItem,
                    token,
                    `${prefix}:list-add:${destinationKey}`
                  );
                  const listItemId = result.listItemId ?? result.actualPlacement?.listItemId;
                  if (!listItemId) throw failure('PUBLISHING_LIST_PARTIAL');
                  await commitCurrent(async (tx) => {
                    const settlement = await prepareProviderMutationPlanCommit(tx, { operation });
                    if (settlement.alreadyCommitted) throw failure('PROVIDER_MUTATION_UNRESOLVED', session.id);
                    tx.set(
                      db.collection('sermons').doc(intent.sermonId).collection('sermonLists').doc(listId),
                      {
                        ...listData,
                        _durableMembershipJobId: ref.jobId,
                        uploadStatus: { status: uploadStatus.UPLOADED, listItemId },
                      },
                      { merge: true }
                    );
                    settlement.commit();
                    tx.update(session, { publishedDestinationId: listId, publishedMediaId: mediaId });
                  });
                }),
              { waitTimeoutMs: 0, operationKey: operation }
            );
          } catch (error) {
            if (acquired) retainLane(error);
            if (error instanceof ForeignProviderMutationLockError)
              throw failure('PUBLISHING_LIST_RESOURCE_BUSY', error.mutationSessionId);
            if ((error as { details?: { code?: string } })?.details?.code === SUBSPLASH_LOCK_BUSY_CODE)
              throw failure('PUBLISHING_LIST_RESOURCE_BUSY');
            throw error;
          }
        },
        priorityRoots
      ),
    { operationKey: `${prefix}:list-add` }
  );
}
