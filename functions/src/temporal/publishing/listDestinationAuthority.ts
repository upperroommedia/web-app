import type { DocumentSnapshot, Firestore, Transaction } from 'firebase-admin/firestore';
import type { DurableJobRef } from '@upperroom/contracts/temporal';
import { PUBLISHING_SOURCE_PROTOCOL } from '../../../../packages/orchestration/src/job-store';
import {
  PROVIDER_MUTATION_SESSIONS,
  providerMutationFingerprint as digest,
  ProviderMutationGuardError,
  providerMutationResourceKey,
  type ProviderMutationResource,
} from './providerMutationGuard';

export const LIST_DESTINATION_LIMIT = 3;
const format = 'subsplash-list-destinations-v1';
export class ListDestinationCapacityError extends Error {
  readonly code = 'PROVIDER_MUTATION_UNRESOLVED';
  constructor(readonly mutationSessionId: string) {
    super('All list destination slots are occupied');
  }
}
const fail = (id?: string): never => {
  throw new ProviderMutationGuardError('PROVIDER_MUTATION_UNRESOLVED', id);
};
const oldScope = (ref: DurableJobRef) => ({
  projectId: ref.projectId,
  jobId: ref.jobId,
  operation: `publishing:${ref.jobId}:lists:publish:all`,
});
const markerRef = (db: Firestore, ref: DurableJobRef) =>
  db.collection(PROVIDER_MUTATION_SESSIONS).doc(digest(oldScope(ref)));
export const listDestinationOperation = (ref: DurableJobRef, listId: string) =>
  `publishing:${ref.jobId}:lists:destination:${digest(listId)}`;

function readMarker(ref: DurableJobRef, snap: DocumentSnapshot) {
  const row = snap.data();
  if (
    !row ||
    row.format !== format ||
    row.projectId !== ref.projectId ||
    row.jobId !== ref.jobId ||
    row.scope !== undefined ||
    row.state !== undefined ||
    !Array.isArray(row.destinations) ||
    row.destinations.length < 2 ||
    row.destinations.length > 500 ||
    !Number.isSafeInteger(row.generation) ||
    typeof row.mediaId !== 'string' ||
    row.destinations.some(
      (d: any) =>
        !d ||
        typeof d.listId !== 'string' ||
        !d.listId ||
        typeof d.rootId !== 'string' ||
        !d.rootId ||
        typeof d.remoteId !== 'string' ||
        !d.remoteId
    ) ||
    new Set(row.destinations.map((d: any) => d.listId)).size !== row.destinations.length ||
    snap.id !== digest(oldScope(ref))
  )
    return fail();
  return row as {
    generation: number;
    mediaId: string;
    destinations: Array<{ listId: string; rootId: string; remoteId: string }>;
  };
}

/** This immutable record occupies the aggregate session's exact address. Old
 * workers reject it as an invalid session before they can send any list PATCH.
 * It deliberately lacks scope/state: session queries cannot mistake a format
 * decision for provider ownership, a completion, or a certified zero-effect abort. */
export async function chooseListDestinationFormat(
  tx: Transaction,
  db: Firestore,
  ref: DurableJobRef,
  input: {
    listIds: string[];
    generation: number;
    mediaId: string;
  }
) {
  const marker = markerRef(db, ref);
  const [prior, intent] = await tx.getAll(marker, db.doc(`durableJobIntents/${ref.jobId}`));
  if (prior.exists && prior.get('format') === undefined && digest(prior.get('scope')) === digest(oldScope(ref))) return;
  if (!prior.exists && intent.get('publishingSourceProtocol') !== PUBLISHING_SOURCE_PROTOCOL) return;
  if (
    intent.get('kind') !== 'sermon.publish' ||
    intent.get('projectId') !== ref.projectId ||
    intent.get('jobId') !== ref.jobId ||
    intent.get('generation') !== input.generation ||
    digest(intent.get('payload.destinations.listIds')) !== digest(input.listIds)
  )
    return fail();
  if (prior.exists) {
    const stored = readMarker(ref, prior);
    if (
      stored.generation !== input.generation ||
      stored.mediaId !== input.mediaId ||
      digest(stored.destinations.map((d) => d.listId)) !== digest(input.listIds)
    )
      return fail();
    return stored.destinations;
  }
  const docs = await tx.getAll(...input.listIds.map((id) => db.collection('lists').doc(id)), {
    fieldMask: ['subsplashId', 'rootListId'],
  });
  // New provider-list allocations retain their historical allocation/repair path.
  if (docs.some((doc) => !doc.exists || typeof doc.get('subsplashId') !== 'string' || !doc.get('subsplashId'))) return;
  const destinations = docs.map((doc) => ({
    listId: doc.id,
    rootId: doc.get('rootListId') || doc.id,
    remoteId: doc.get('subsplashId') as string,
  }));
  tx.create(marker, {
    format,
    projectId: ref.projectId,
    jobId: ref.jobId,
    generation: input.generation,
    mediaId: input.mediaId,
    destinations,
  });
  return destinations;
}

async function slotAuthority(tx: Transaction, db: Firestore, ref: DurableJobRef) {
  const marker = markerRef(db, ref);
  const slots = marker.collection('authority').doc('slots');
  const [markerDoc, slotDoc, intent] = await tx.getAll(marker, slots, db.doc(`durableJobIntents/${ref.jobId}`));
  const data = readMarker(ref, markerDoc);
  if (
    !intent.exists ||
    intent.get('projectId') !== ref.projectId ||
    intent.get('jobId') !== ref.jobId ||
    intent.get('kind') !== 'sermon.publish' ||
    intent.get('publishingSourceProtocol') !== PUBLISHING_SOURCE_PROTOCOL ||
    intent.get('generation') !== data.generation ||
    digest(intent.get('payload.destinations.listIds')) !== digest(data.destinations.map((d) => d.listId))
  )
    return fail();
  const possible = new Map(
    data.destinations.map(({ listId }) => {
      const operation = listDestinationOperation(ref, listId);
      return [digest({ ...oldScope(ref), operation }), operation];
    })
  );
  const held: string[] = slotDoc.exists ? slotDoc.get('sessionIds') : [];
  if (
    !Array.isArray(held) ||
    held.length > LIST_DESTINATION_LIMIT ||
    new Set(held).size !== held.length ||
    held.some((id) => !possible.has(id))
  )
    return fail();
  return { slots, possible, held };
}

/** Called inside the same transaction that creates the provider session and its
 * locks. Reuse a slot only after its previous owner durably committed or aborted. */
export async function prepareListDestinationSlot(
  tx: Transaction,
  db: Firestore,
  ref: DurableJobRef,
  operation: string,
  existing: boolean
) {
  const { slots, possible, held } = await slotAuthority(tx, db, ref);
  const id = digest({ ...oldScope(ref), operation });
  if (possible.get(id) !== operation) return fail();
  const sessions = held.length
    ? await tx.getAll(...held.map((sid) => db.collection(PROVIDER_MUTATION_SESSIONS).doc(sid)))
    : [];
  for (const session of sessions) {
    if (
      !session.exists ||
      digest(session.get('scope')) !== session.id ||
      session.get('scope.operation') !== possible.get(session.id) ||
      !['active', 'committed', 'aborted'].includes(session.get('state'))
    )
      return fail(session.id);
  }
  const active = sessions.filter((s) => s.get('state') === 'active').map((s) => s.id);
  if (existing !== active.includes(id)) return fail(id);
  if (existing) return () => {};
  if (active.length >= LIST_DESTINATION_LIMIT) throw new ListDestinationCapacityError(active[0]);
  return () => tx.set(slots, { sessionIds: [...active, id] });
}

/** Give an interrupted slot owner its lane first when recovering after a crash.
 * The transaction on claim, not this scheduling hint, enforces the bound. */
export async function prioritizedDestinationRoots(
  db: Firestore,
  ref: DurableJobRef,
  destinations: Array<{ listId: string; rootId: string }>
) {
  const slots = await markerRef(db, ref).collection('authority').doc('slots').get();
  const retained = new Set(slots.get('sessionIds') ?? []);
  return new Set(
    destinations
      .filter(({ listId }) =>
        retained.has(digest({ ...oldScope(ref), operation: listDestinationOperation(ref, listId) }))
      )
      .map(({ rootId }) => rootId)
  );
}

/** The producer barrier precedes compilation. A repair may cover only the
 * active sessions enrolled in the immutable destination selection and its slots. */
export async function assertListDestinationRepairSet(
  tx: Transaction,
  db: Firestore,
  ref: DurableJobRef,
  activeIds: string[],
  certifiedIds: string[] = []
) {
  const { possible, held } = await slotAuthority(tx, db, ref);
  if (
    certifiedIds.some((id) => !possible.has(id)) ||
    !activeIds.length ||
    activeIds.length > LIST_DESTINATION_LIMIT ||
    activeIds.some((id) => !possible.has(id) || !held.includes(id))
  )
    return fail();
  const docs = await tx.getAll(...held.map((id) => db.collection(PROVIDER_MUTATION_SESSIONS).doc(id)));
  const resources = new Set<string>();
  for (const doc of docs) {
    if (
      !doc.exists ||
      digest(doc.get('scope')) !== doc.id ||
      doc.get('scope.operation') !== possible.get(doc.id) ||
      !['active', 'committed', 'aborted'].includes(doc.get('state')) ||
      (doc.get('state') === 'active') !== activeIds.includes(doc.id)
    )
      return fail(doc.id);
    if (doc.get('state') === 'active') {
      const keys = doc.get('resourceKeys');
      const planned = doc.get('resources') as ProviderMutationResource[];
      if (
        !Array.isArray(keys) ||
        !Array.isArray(planned) ||
        !keys.length ||
        keys.length !== planned.length ||
        planned.some(
          (r, i) =>
            !r ||
            r.provider !== 'subsplash' ||
            r.account !== 'app:9XTSHD' ||
            r.resourceType !== 'list' ||
            !r.resourceId ||
            providerMutationResourceKey(doc.get('scope'), r) !== keys[i]
        )
      )
        return fail(doc.id);
      for (const key of keys) {
        if (typeof key !== 'string' || resources.has(key)) return fail(doc.id);
        resources.add(key);
      }
    }
  }
}
