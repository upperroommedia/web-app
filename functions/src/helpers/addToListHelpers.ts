import {
  markPublishingCritical,
  getPublishingMutationOperation,
  runPublishingProviderMutation,
  isDurablePublishingOperation,
  runDurableTransaction,
  prepareAcknowledgedProjectionPlan,
  publishingMutationRequestFingerprint,
} from '../temporal/publishing/durableOperationContext';
import type { ListDestination } from '../temporal/publishing/listDestinationAuthority';
import type { FrozenListRowBinding, FrozenProjectionWrite } from '../temporal/publishing/criticalAcknowledgedRepair';
import { uploadStatus } from '@upperroom/shared/types/SermonTypes';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Transaction } from 'firebase-admin/firestore';
import type { ProviderMutationResource } from '../temporal/publishing/providerMutationGuard';
import { reserveSubsplashAssociation } from '../temporal/publishing/providerAssociations';
import axios from '../providerSandbox/http';
import { executeProviderCreate, providerPayloadFingerprint } from '../temporal/publishing/providerReceipts';
import { normalizeSubsplashListPatchAck } from './subsplashMutationAck';
import { assertSynchronousProviderMutationCompleted } from '../temporal/publishing/providerMutationCompletion';
import { logger } from 'firebase-functions/v2';
import { HttpsError } from 'firebase-functions/v2/https';
import { createAxiosConfig } from '../subsplashUtils';
import { keepRefusal } from './providerRefusal';
import {
  SubsplashList,
  SubsplashListRow,
  SubsplashMediaType,
  SubsplashPatchPayload,
  SubsplashListRowPatch,
} from '../types/Subsplash';

export const mediaTypes: SubsplashMediaType[] = [
  'media-item',
  'media-series',
  'song',
  'link',
  'rss',
  'list',
  'album',
  'calendar',
  'event',
];

type ExpectedMediaRow = { id?: string; mediaId: string; position: number };
type FrozenListMutationProgram = {
  operation: string;
  step: string;
  listId: string;
  writes: FrozenProjectionWrite[];
  expectedRows: ExpectedMediaRow[];
  selectedRow?: ExpectedMediaRow;
  verificationRows: Record<string, unknown>[];
};
type PendingListCanonicalWrite = { path: string; data: Record<string, unknown>; merge?: boolean };
export interface PreparedListMutation {
  listId: string;
  step: string;
  method: 'PATCH' | 'DELETE';
  target: ProviderMutationResource;
  payload: unknown;
  rows: SubsplashListRow[];
}
export type ListProjectionProgramHook = (
  tx: Transaction,
  request: PreparedListMutation
) => Promise<FrozenProjectionWrite[]>;
const listProjectionHooks = new AsyncLocalStorage<ListProjectionProgramHook>();
/** Trusted domain composition, never activated through callable input flags. */
export const runWithListProjectionProgram = <T>(
  hook: ListProjectionProgramHook,
  operation: () => Promise<T>
): Promise<T> => listProjectionHooks.run(hook, operation);
type PublishingListDestinationProjection = {
  jobId: string;
  operation: string;
  sermonId: string;
  mediaId: string;
  destination: ListDestination;
};
const publishingListDestinationProjection = new AsyncLocalStorage<PublishingListDestinationProjection>();

export const runWithPublishingListDestinationProjection = <T>(
  projection: PublishingListDestinationProjection,
  run: () => Promise<T>
): Promise<T> => publishingListDestinationProjection.run(projection, run);

const plainRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const setField = (record: Record<string, unknown>, field: string, value: unknown): void => {
  const parts = field.split('.');
  let cursor = record;
  for (const part of parts.slice(0, -1)) {
    cursor[part] = { ...plainRecord(cursor[part]) };
    cursor = cursor[part] as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]] = value;
};
/** Capture original desired canonical truth before this exact mutable HTTP claim. */
export async function freezeListMutationProjection(options: {
  listId: string;
  rows: SubsplashListRow[];
  method: 'PATCH' | 'DELETE';
  step: string;
  payload: unknown;
  rowId?: string;
  continuationListId?: string;
  pendingCanonicalWrites?: PendingListCanonicalWrite[];
}): Promise<FrozenListMutationProgram | undefined> {
  if (!isDurablePublishingOperation()) return undefined;
  const operation = getPublishingMutationOperation();
  if (!operation) throw new Error('PROVIDER_MUTATION_PLAN_CONTEXT_REQUIRED');
  const { default: admin } = await import('@upperroom/shared/firebase/firebaseAdmin');
  const db = admin.firestore();
  let writes: FrozenProjectionWrite[] = [];
  let normalWrites: FrozenProjectionWrite[] = [];
  let expectedRows: ExpectedMediaRow[] = [];
  let selectedRow: ExpectedMediaRow | undefined;
  let verificationRows: Record<string, unknown>[] = [];
  await runDurableTransaction(
    db,
    async (tx) => {
      const physicalMatches = await tx.get(db.collection('lists').where('subsplashId', '==', options.listId).limit(2));
      if (physicalMatches.size !== 1) throw new Error('PUBLISHING_LIST_CANONICAL_SCOPE_AMBIGUOUS');
      const physical = physicalMatches.docs[0],
        physicalData = physical.data();
      const rootId = typeof physicalData.rootListId === 'string' ? physicalData.rootListId : physical.id;
      const root = rootId === physical.id ? physical : await tx.get(db.collection('lists').doc(rootId));
      if (!root.exists) throw new Error('PUBLISHING_LIST_CANONICAL_ROOT_MISSING');
      const rootData = root.data()!,
        projection = await tx.get(root.ref.collection('listItems'));
      const continuation = options.continuationListId ?? physicalData.moreSermonsRef;
      const links = continuation
        ? options.rows.filter((row) => row.type === 'list' && row._embedded.list?.id === continuation)
        : [];
      // Deleting a collapsed page can remove its link. Any remaining link must be unique and last.
      if (links.length > 1 || (links.length === 1 && links[0] !== options.rows[options.rows.length - 1]))
        throw new Error('PUBLISHING_LIST_CONTINUATION_INVALID');
      const content = links.length ? options.rows.slice(0, -1) : options.rows;
      const contentCount = content.length,
        rootMembershipData = { ...rootData };
      delete rootMembershipData.count;
      delete rootMembershipData.updatedAtMillis;
      let logicalOffset = 0,
        logicalCount = contentCount,
        current = rootId;
      const visited = new Set<string>();
      while (current) {
        if (visited.has(current)) throw new Error('PUBLISHING_LIST_OVERFLOW_CYCLE');
        visited.add(current);
        const node =
          current === root.id
            ? root
            : current === physical.id
            ? physical
            : await tx.get(db.collection('lists').doc(current));
        if (!node.exists) throw new Error('PUBLISHING_LIST_CANONICAL_GRAPH_CHANGED');
        if (node.id !== physical.id) {
          const count = Number(node.get('count')) || 0;
          logicalCount += count;
          if (!visited.has(physical.id)) logicalOffset += count;
        }
        const next = node.get('moreSermonsRef');
        if (typeof next !== 'string' || !next) break;
        const matches = await tx.get(db.collection('lists').where('subsplashId', '==', next).limit(2));
        if (matches.size !== 1) throw new Error('PUBLISHING_LIST_CANONICAL_SCOPE_AMBIGUOUS');
        current = matches.docs[0].id;
      }
      if (!visited.has(physical.id)) throw new Error('PUBLISHING_LIST_CANONICAL_GRAPH_CHANGED');
      writes = [
        { path: physical.ref.path, expectedFields: { subsplashId: options.listId }, patch: { count: contentCount } },
      ];
      if (rootId === physical.id) writes[0].patch.logicalCount = logicalCount;
      else
        writes.push({
          path: root.ref.path,
          expectedFields: { subsplashId: rootData.subsplashId },
          patch: { logicalCount },
        });
      const byMedia = new Map<string, { id: string; data: Record<string, unknown> }>();
      for (const doc of projection.docs) {
        const remote = doc.get('subsplashId');
        if (typeof remote === 'string') {
          if (byMedia.has(remote)) throw new Error('PUBLISHING_LIST_MEDIA_MAPPING_AMBIGUOUS');
          byMedia.set(remote, { id: doc.id, data: doc.data() });
        }
      }
      const desiredMedia = new Set(
        content
          .filter((row) => row.type === 'media-item')
          .map((row) => row._embedded['media-item']?.id)
          .filter((id): id is string => !!id)
      );
      const rowIds = content.map((row) => row.id).filter((id): id is string => !!id);
      const preservedRowIds = new Set(rowIds);
      if (preservedRowIds.size !== rowIds.length) throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
      expectedRows = [];
      const unresolved = [...desiredMedia].filter((id) => !byMedia.has(id));
      for (let offset = 0; offset < unresolved.length; offset += 10) {
        const sermons = await tx.get(
          db.collection('sermons').where('subsplashId', 'in', unresolved.slice(offset, offset + 10))
        );
        for (const sermon of sermons.docs) {
          const remote = sermon.get('subsplashId');
          if (byMedia.has(remote)) throw new Error('PUBLISHING_LIST_MEDIA_MAPPING_AMBIGUOUS');
          byMedia.set(remote, { id: sermon.id, data: sermon.data() });
        }
      }
      // Keep write order stable for recovery digests. Collect document paths
      // first, then read all preconditions in this same fenced transaction.
      const pendingReads: Array<{
        path: string;
        build: (snapshot: FirebaseFirestore.DocumentSnapshot) => FrozenProjectionWrite;
      }> = [];
      const append = (
        path: string,
        patch: Record<string, unknown>,
        seed: Record<string, unknown>,
        bindings: NonNullable<FrozenProjectionWrite['listRowBindings']>,
        deleteFields?: string[]
      ) => {
        pendingReads.push({
          path,
          build: (snapshot) => {
            const expectedFields: Record<string, unknown> = {};
            if (snapshot.exists) {
              for (const field of ['id', 'subsplashId'] as const) {
                const value = snapshot.get(field);
                if (value !== undefined) expectedFields[field] = value;
              }
            }
            const created = { ...seed };
            for (const [field, value] of Object.entries(patch)) setField(created, field, value);
            return snapshot.exists
              ? {
                  path,
                  expectedFields,
                  patch,
                  listRowBindings: bindings,
                  ...(deleteFields?.length ? { deleteFields } : {}),
                }
              : {
                  path,
                  mode: 'set',
                  expectedExists: false,
                  expectedFields: {},
                  patch: created,
                  listRowBindings: bindings,
                };
          },
        });
      };
      const flushReads = async () => {
        while (pendingReads.length) {
          const chunk = pendingReads.splice(0, 64);
          const snapshots = await tx.getAll(...chunk.map(({ path }) => db.doc(path)));
          chunk.forEach(({ build }, index) => writes.push(build(snapshots[index])));
        }
      };
      const projectedMedia = new Set<string>();
      for (let index = 0; index < content.length; index++) {
        const row = content[index];
        if (row.type !== 'media-item') continue;
        const mediaId = row._embedded['media-item']?.id;
        if (!mediaId) {
          if (row.id) continue;
          throw new Error('PUBLISHING_LIST_ROW_RESOURCE_MISSING');
        }
        const canonical = byMedia.get(mediaId);
        if (!canonical) continue;
        if (projectedMedia.has(mediaId)) throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
        projectedMedia.add(mediaId);
        const placement = {
          firestoreListId: physical.id,
          subsplashListId: options.listId,
          overflowDepth: Number(physicalData.overflowDepth) || 0,
          position: row.position,
        };
        const fields = {
          position: logicalOffset + index + 1,
          'uploadStatus.status': uploadStatus.UPLOADED,
          physicalPlacement: placement,
        };
        const rootRow = projection.docs.find((doc) => doc.id === canonical.id);
        const previous = plainRecord(rootRow?.get('physicalPlacement'));
        if (
          rootRow?.get('position') === fields.position &&
          rootRow.get('uploadStatus.status') === uploadStatus.UPLOADED &&
          row.id &&
          rootRow.get('uploadStatus.listItemId') === row.id &&
          Object.entries(placement).every(([key, value]) => previous[key] === value)
        )
          continue;
        if (row.id && (row.app_key !== '9XTSHD' || row._embedded['source-list']?.id !== options.listId))
          throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
        expectedRows.push({ id: row.id, mediaId, position: row.position });
        const existingId = row.id ? { 'uploadStatus.listItemId': row.id } : {};
        const allocatedId: FrozenListRowBinding = {
          field: 'uploadStatus.listItemId',
          requestStep: options.step,
          listId: options.listId,
          mediaId,
        };
        append(
          `${root.ref.path}/listItems/${canonical.id}`,
          {
            ...fields,
            ...existingId,
            ...(row.id && { physicalPlacement: { ...placement, listItemId: row.id } }),
          },
          canonical.data,
          row.id ? [] : [allocatedId, { ...allocatedId, field: 'physicalPlacement.listItemId' }]
        );
        append(
          `sermons/${canonical.id}/sermonLists/${rootId}`,
          { 'uploadStatus.status': uploadStatus.UPLOADED, ...existingId },
          { ...rootMembershipData, id: rootId },
          row.id ? [] : [allocatedId]
        );
      }
      for (const existing of projection.docs) {
        const remote = existing.get('subsplashId'),
          placement = plainRecord(existing.get('physicalPlacement'));
        if (
          existing.get('uploadStatus.status') !== uploadStatus.UPLOADED ||
          placement.subsplashListId !== options.listId ||
          desiredMedia.has(remote) ||
          preservedRowIds.has(existing.get('uploadStatus.listItemId'))
        )
          continue;
        append(
          existing.ref.path,
          { 'uploadStatus.status': uploadStatus.NOT_UPLOADED },
          {},
          [],
          ['uploadStatus.listItemId', 'physicalPlacement', 'position']
        );
        append(
          `sermons/${existing.id}/sermonLists/${rootId}`,
          { 'uploadStatus.status': uploadStatus.NOT_UPLOADED },
          { ...rootMembershipData, id: rootId },
          [],
          ['uploadStatus.listItemId']
        );
      }
      await flushReads();
      for (const pending of options.pendingCanonicalWrites ?? []) {
        if (!/^lists\/[^/]+$/.test(pending.path)) throw new Error('PUBLISHING_LIST_PENDING_SCOPE_INVALID');
        const snapshot = await tx.get(db.doc(pending.path));
        if (
          (pending.path !== physical.ref.path &&
            (pending.data.rootListId !== rootId ||
              (pending.data.subsplashId ?? snapshot.get('subsplashId')) !== options.continuationListId ||
              (snapshot.exists &&
                (snapshot.get('isMoreSermonsList') !== true ||
                  snapshot.get('isRootList') === true ||
                  snapshot.get('rootListId') !== rootId ||
                  snapshot.get('overflowDepth') !== pending.data.overflowDepth)))) ||
          (pending.path === physical.ref.path && pending.data.moreSermonsRef !== options.continuationListId)
        )
          throw new Error('PUBLISHING_LIST_PENDING_SCOPE_INVALID');
        const patch = { ...pending.data };
        if (pending.path === physical.ref.path) {
          delete patch.count;
          delete patch.logicalCount;
        }
        const expectedFields: Record<string, unknown> = {};
        if (snapshot.exists) {
          for (const field of ['id', 'subsplashId', 'rootListId']) {
            const value = snapshot.get(field);
            if (value !== undefined) expectedFields[field] = value;
          }
        }
        writes.push(
          snapshot.exists
            ? { path: pending.path, expectedFields, patch }
            : { path: pending.path, mode: 'set', expectedExists: false, expectedFields: {}, patch }
        );
      }
      const target = {
        provider: 'subsplash' as const,
        account: 'app:9XTSHD',
        resourceType: options.method === 'DELETE' ? 'list-row' : 'list',
        resourceId: options.rowId ?? options.listId,
      };
      // Parent final writes are frozen now, but its normal execution owns their
      // timing after the nested domain has finished refreshing intermediate state.
      const selected = publishingListDestinationProjection.getStore();
      if (selected && options.method === 'PATCH' && selected.destination.remoteId === options.listId) {
        if (
          operation !== selected.operation ||
          physical.id !== selected.destination.listId ||
          rootId !== selected.destination.rootId
        )
          throw new Error('PUBLISHING_LIST_CANONICAL_GRAPH_CHANGED');
        const matches = content.filter(
          (row) => row.type === 'media-item' && row._embedded['media-item']?.id === selected.mediaId
        );
        if (matches.length > 1) throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
        if (matches.length === 1) {
          const [row] = matches;
          if (row.id && (row.app_key !== '9XTSHD' || row._embedded['source-list']?.id !== options.listId))
            throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
          selectedRow = { id: row.id, mediaId: selected.mediaId, position: row.position };
          if (!expectedRows.some((expected) => expected.mediaId === selected.mediaId)) expectedRows.push(selectedRow);
          const path = `sermons/${selected.sermonId}/sermonLists/${physical.id}`;
          const seed: Record<string, unknown> = { ...physicalData, id: physical.id };
          delete seed.count;
          delete seed.updatedAtMillis;
          // For a selected root this replaces the generic membership write to
          // the same path with the stronger, ACK-bound version.
          writes = writes.filter((write) => write.path !== path);
          append(
            path,
            {
              id: physical.id,
              subsplashId: options.listId,
              _durableMembershipJobId: selected.jobId,
              _durableListDestinationOperation: operation,
              'uploadStatus.status': uploadStatus.UPLOADED,
              ...(row.id ? { 'uploadStatus.listItemId': row.id } : {}),
            },
            seed,
            row.id
              ? []
              : [
                  {
                    field: 'uploadStatus.listItemId',
                    requestStep: options.step,
                    listId: options.listId,
                    mediaId: selected.mediaId,
                  },
                ]
          );
        }
      }
      await flushReads();
      normalWrites = [...writes];
      const hook = listProjectionHooks.getStore();
      if (hook)
        writes.push(
          ...(await hook(tx, {
            listId: options.listId,
            step: options.step,
            method: options.method,
            target,
            payload: options.payload,
            rows: options.rows,
          }))
        );
      const retainedIds = new Set(expectedRows.map((row) => row.id));
      verificationRows = options.rows.map((row) => {
        const retained = Boolean(row.id && retainedIds.has(row.id));
        const embeddedId = row._embedded[row.type]?.id;
        return {
          ...(row.id ? { id: row.id } : {}),
          type: row.type,
          position: row.position,
          ...(retained && { app_key: row.app_key }),
          ...(embeddedId && {
            _embedded: {
              [row.type]: { id: embeddedId },
              ...(retained && { 'source-list': { id: options.listId } }),
            },
          }),
        };
      });
      const providerFields =
        options.method === 'DELETE'
          ? {}
          : {
              id: options.listId,
              app_key: '9XTSHD',
              '_embedded.list-rows': verificationRows,
            };
      const frozen = await prepareAcknowledgedProjectionPlan(tx, {
        operation,
        completesActivity: false,
        requests: [
          {
            step: options.step,
            method: options.method,
            target,
            payload: options.payload,
            fingerprint: publishingMutationRequestFingerprint({
              method: options.method,
              target,
              payload: options.payload,
            }),
          },
        ],
        writes,
        verifications:
          options.method === 'DELETE'
            ? [
                { ...target, resourceType: 'list-row', expectedState: 'absent', expectedProviderFields: {} },
                {
                  provider: 'subsplash',
                  account: 'app:9XTSHD',
                  resourceType: 'list',
                  resourceId: options.listId,
                  expectedProviderFields: {
                    id: options.listId,
                    app_key: '9XTSHD',
                    '_embedded.list-rows': verificationRows,
                  },
                },
              ]
            : [{ ...target, resourceType: 'list', expectedProviderFields: providerFields }],
      });
      frozen.commit();
    },
    'freezeList'
  );
  return {
    operation,
    step: options.step,
    listId: options.listId,
    writes: normalWrites,
    expectedRows,
    selectedRow,
    verificationRows,
  };
}

/** Original ACK remains private even if this original actor can no longer project. */
export async function commitListMutationProjection(
  program: FrozenListMutationProgram | undefined,
  rows: SubsplashListRow[],
  token: string,
  receivedFullAcknowledgement = false
): Promise<void> {
  if (!program) return;
  const { acknowledgedProjectionDigest, bindListRowId, matchesAcknowledgedProviderValue } = await import(
    '../temporal/publishing/criticalAcknowledgedRepair'
  );
  const resolveRowIds = (observed: SubsplashListRow[], complete: boolean): Map<string, string> | undefined => {
    if (
      complete &&
      (!matchesAcknowledgedProviderValue(program.verificationRows, observed) ||
        observed.some((row) => row.app_key !== '9XTSHD' || row._embedded['source-list']?.id !== program.listId))
    )
      return undefined;
    const ids = new Map<string, string>();
    for (const expected of program.expectedRows) {
      const matches = observed.filter(
        (row) => row.type === 'media-item' && row._embedded['media-item']?.id === expected.mediaId
      );
      const row = matches[0];
      if (
        matches.length !== 1 ||
        !row.id ||
        (expected.id && row.id !== expected.id) ||
        observed.filter((item) => item.id === row.id).length !== 1 ||
        row.position !== expected.position ||
        row.app_key !== '9XTSHD' ||
        row._embedded['source-list']?.id !== program.listId
      )
        return undefined;
      ids.set(expected.mediaId, row.id);
    }
    return ids;
  };
  let rowIds = resolveRowIds(rows, receivedFullAcknowledgement);
  if (!rowIds && !receivedFullAcknowledgement)
    rowIds = resolveRowIds(await getFullListRows(program.listId, token), true);
  if (!rowIds) throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
  const { default: admin } = await import('@upperroom/shared/firebase/firebaseAdmin');
  const { FieldValue } = await import('firebase-admin/firestore');
  const db = admin.firestore();
  for (let offset = 0; offset < program.writes.length; offset += 64) {
    const chunk = program.writes.slice(offset, offset + 64);
    await runDurableTransaction(
      db,
      async (tx) => {
        const snapshots = await tx.getAll(...chunk.map((write) => db.doc(write.path)));
        const ready = chunk.map((write, index) => {
          const snapshot = snapshots[index];
          if (
            snapshot.exists !== (write.expectedExists ?? true) ||
            (write.expectedDocumentDigest !== undefined &&
              acknowledgedProjectionDigest(snapshot.data()) !== write.expectedDocumentDigest) ||
            Object.entries(write.expectedFields).some(
              ([field, value]) => providerPayloadFingerprint(snapshot.get(field)) !== providerPayloadFingerprint(value)
            )
          )
            throw new Error('PUBLISHING_LIST_CANONICAL_GRAPH_CHANGED');
          const patch = { ...write.patch };
          for (const binding of write.listRowBindings ?? []) {
            bindListRowId(patch, binding, rowIds.get(binding.mediaId)!, write.mode);
          }
          return { write, patch };
        });
        for (const { write, patch } of ready) {
          for (const field of write.deleteFields ?? []) patch[field] = FieldValue.delete();
          if (write.mode === 'delete') tx.delete(db.doc(write.path));
          else if (write.mode === 'set') tx.set(db.doc(write.path), patch);
          else tx.update(db.doc(write.path), patch);
        }
      },
      'applyList'
    );
  }
}

type SubsplashRequestContext = {
  operation: string;
  url: string;
  method: string;
  listId?: string;
  rowId?: string;
};

const getAxiosStatus = (error: unknown): number | undefined =>
  error && typeof error === 'object' && 'response' in error
    ? (error as { response?: { status?: number } }).response?.status
    : undefined;

const getAxiosData = (error: unknown): unknown =>
  error && typeof error === 'object' && 'response' in error
    ? (error as { response?: { data?: unknown } }).response?.data
    : undefined;

const isTransientSubsplashError = (status?: number): boolean =>
  status === 429 || status === 502 || status === 503 || status === 504;

const sleep = async (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const getConfigUrl = (config: ReturnType<typeof createAxiosConfig>): string => config.url ?? 'unknown-url';

async function runSubsplashRequest<T>(
  config: ReturnType<typeof createAxiosConfig>,
  context: SubsplashRequestContext
): Promise<T> {
  const maxAttempts = context.method === 'GET' ? 3 : 1;
  let attempt = 0;
  let lastError: unknown;

  while (attempt < maxAttempts) {
    attempt += 1;
    try {
      const response = await axios(config);
      return response.data as T;
    } catch (error) {
      lastError = error;
      const upstreamStatus = getAxiosStatus(error);
      const upstream = getAxiosData(error);
      const isRetryable = isTransientSubsplashError(upstreamStatus);

      logger.warn('Subsplash request failed', {
        ...context,
        attempt,
        maxAttempts,
        upstreamStatus,
        upstream,
        isRetryable,
      });

      if (!isRetryable || attempt >= maxAttempts) {
        throw keepRefusal(
          new HttpsError('internal', `Subsplash ${context.operation} failed for list ${context.listId ?? 'unknown'}`, {
            code: 'SUBSPLASH_REQUEST_FAILED',
            operation: context.operation,
            method: context.method,
            url: context.url,
            ...(context.listId ? { listId: context.listId } : {}),
            ...(context.rowId ? { rowId: context.rowId } : {}),
            ...(typeof upstreamStatus === 'number' ? { upstream_status: upstreamStatus } : {}),
            ...(upstream !== undefined ? { upstream } : {}),
          }),
          error
        );
      }

      await sleep(250 * attempt);
    }
  }

  throw lastError;
}

export async function getFullListRows(listId: string, token: string): Promise<SubsplashListRow[]> {
  // Max page size is 200, which is also the list limit, so one call is enough usually.
  // Include unlisted items to get the true total count (unlisted items count toward the 200 limit)
  const listConfig = createAxiosConfig(
    `https://core.subsplash.com/builder/v1/list-rows?filter[app_key]=9XTSHD&filter[source_list]=${listId}&filter[unlisted]=include&page[size]=200&sort=position`,
    token,
    'GET'
  );
  const response = await runSubsplashRequest<{ _embedded: { 'list-rows': SubsplashListRow[] } }>(listConfig, {
    operation: 'getListRows',
    method: 'GET',
    url: getConfigUrl(listConfig),
    listId,
  });
  return response['_embedded']['list-rows'];
}

export async function getFullListRowsWithTotal(
  listId: string,
  token: string
): Promise<{ rows: SubsplashListRow[]; total: number }> {
  // Max page size is 200, which is also the list limit, so one call is enough usually.
  // Include unlisted items to get the true total count (unlisted items count toward the 200 limit)
  const listConfig = createAxiosConfig(
    `https://core.subsplash.com/builder/v1/list-rows?filter[app_key]=9XTSHD&filter[source_list]=${listId}&filter[unlisted]=include&page[size]=200&sort=position`,
    token,
    'GET'
  );
  const response = await runSubsplashRequest<{ _embedded?: { 'list-rows'?: SubsplashListRow[] }; total?: number }>(
    listConfig,
    {
      operation: 'getListRowsWithTotal',
      method: 'GET',
      url: getConfigUrl(listConfig),
      listId,
    }
  );
  const rows = response._embedded?.['list-rows'] || [];
  const total = response.total ?? rows.length;
  return {
    rows,
    total,
  };
}

export type ReconciledSubsplashListState = {
  listDetails: SubsplashList;
  rows: SubsplashListRow[];
  materializedRowCount: number;
  listRowsCount: number;
  enforcedRowCount: number;
  phantomRowCount: number;
  maxItemCount: number;
};

export async function getReconciledListState(
  listId: string,
  token: string,
  auditedRows?: SubsplashListRow[]
): Promise<ReconciledSubsplashListState> {
  const [listDetails, { rows }] = await Promise.all([
    getListDetails(listId, token),
    auditedRows ? { rows: auditedRows } : getFullListRowsWithTotal(listId, token),
  ]);

  const materializedRowCount = rows.length;
  const listRowsCount = Math.max(0, listDetails.list_rows_count ?? 0);
  const enforcedRowCount = Math.max(listRowsCount, materializedRowCount);
  const maxItemCount = listDetails.max_item_count ?? enforcedRowCount;
  const phantomRowCount = Math.max(0, enforcedRowCount - materializedRowCount);

  if (phantomRowCount > 0) {
    logger.warn('Subsplash list count mismatch detected', {
      listId,
      listRowsCount,
      materializedRowCount,
      enforcedRowCount,
      phantomRowCount,
      maxItemCount,
    });
  }

  return {
    listDetails,
    rows,
    materializedRowCount,
    listRowsCount,
    enforcedRowCount,
    phantomRowCount,
    maxItemCount,
  };
}

export async function getListDetails(listId: string, token: string): Promise<SubsplashList> {
  const config = createAxiosConfig(`https://core.subsplash.com/builder/v1/lists/${listId}`, token, 'GET');
  return await runSubsplashRequest<SubsplashList>(config, {
    operation: 'getListDetails',
    method: 'GET',
    url: getConfigUrl(config),
    listId,
  });
}

export async function createNewList(
  title: string,
  token: string,
  subtitle?: string,
  operationKey?: string
): Promise<SubsplashList> {
  const payload: Record<string, unknown> = {
    app_key: '9XTSHD',
    title: title,
    type: 'standard',
    status: 'published',
  };

  if (subtitle) {
    payload.subtitle = subtitle;
  }

  const config = createAxiosConfig(
    `https://core.subsplash.com/builder/v1/lists`,
    token,
    'POST',
    JSON.stringify(payload)
  );

  Object.assign(config, { skipSubsplashEdgeRetry: true });
  const execute = () =>
    runSubsplashRequest<SubsplashList>(config, {
      operation: 'createList',
      method: 'POST',
      url: getConfigUrl(config),
    });
  return operationKey
    ? executeProviderCreate({ operationKey, step: 'overflow-list-create', payload, execute })
    : execute();
}

export function createListRow(
  item: { id: string; type: SubsplashMediaType },
  listId: string,
  position: number
): SubsplashListRow {
  return {
    app_key: '9XTSHD',
    method: 'static',
    position,
    type: item.type,
    _embedded: {
      [item.type]: { id: item.id },
      'source-list': { id: listId },
    },
  };
}

export async function patchListRows(
  listId: string,
  rows: SubsplashListRow[],
  token: string,
  options?: {
    forceFullRows?: boolean;
    /** Server-derived overflow routing; never supplied by a public callable. */
    continuationListId?: string;
    pendingCanonicalWrites?: PendingListCanonicalWrite[];
  }
): Promise<SubsplashListRow[]> {
  logger.log(`Patching list ${listId} with ${rows.length} rows`);

  // Get current list details to preserve display-options and images
  const currentList = await getListDetails(listId, token);

  // Build list-rows array: existing rows use {id, position}, new rows use full object
  // Ensure positions are correct 1..N
  const reindexedRows: SubsplashListRowPatch[] = rows.map((row, index) => {
    const position = index + 1;

    // If row has an ID, it's an existing row - send only {id, position} (matching HAR file)
    if (row.id && !options?.forceFullRows) {
      return {
        id: row.id,
        position,
      };
    }

    // If row doesn't have an ID, it's a new row - send full object
    return {
      ...row,
      position,
    };
  });

  // Build payload matching HAR file structure
  const payload: SubsplashPatchPayload = {
    id: listId,
    list_rows_count: reindexedRows.length,
    _embedded: {
      // Preserve existing display-options if they exist
      ...(currentList._embedded['display-options']
        ? {
            'display-options': currentList._embedded['display-options'].map((opt: { id: string }) => ({
              id: opt.id,
            })),
          }
        : {}),
      // Preserve existing images if they exist
      ...(currentList._embedded.images
        ? {
            images: currentList._embedded.images.map((img: { id: string; type: string }) => ({
              id: img.id,
              type: img.type,
            })),
          }
        : {}),
      'list-rows': reindexedRows,
    },
  };

  const config = createAxiosConfig(`https://core.subsplash.com/builder/v1/lists/${listId}`, token, 'PATCH', payload);

  const associationIds = [listId, ...(currentList._embedded.images ?? []).map((image) => image.id)];
  for (const row of rows) {
    for (const type of ['media-item', 'media-series', 'list'] as const) {
      const embedded = row._embedded?.[type];
      if (embedded?.id) associationIds.push(embedded.id);
    }
  }
  const step = `patch-list-rows:${listId}:${providerPayloadFingerprint(payload)}`;
  const desiredRows = rows.map((row, index) => ({ ...row, position: index + 1 }));
  const program = await freezeListMutationProjection({
    listId,
    rows: desiredRows,
    method: 'PATCH',
    step,
    payload,
    continuationListId: options?.continuationListId,
    pendingCanonicalWrites: options?.pendingCanonicalWrites,
  });
  await markPublishingCritical('PUBLISHING_ASSOCIATION_CRITICAL', {
    provider: 'subsplash',
    resourceType: 'list',
    resourceId: listId,
    accountId: 'app:9XTSHD',
    method: 'PATCH',
    requestFingerprint: providerPayloadFingerprint(payload),
  });
  await reserveSubsplashAssociation(`listrows:${listId}`, associationIds, payload, {
    target: { provider: 'subsplash', kind: 'list', remoteId: listId },
  });
  try {
    Object.assign(config, { skipSubsplashEdgeRetry: true, maxRedirects: 0 });
    const response = await runPublishingProviderMutation<{ _embedded?: { 'list-rows'?: SubsplashListRow[] } } | null>({
      operation: getPublishingMutationOperation() ?? 'legacy-list-mutation',
      step,
      target: { provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId: listId },
      method: 'PATCH',
      payload,
      normalizeAcknowledgement: (result) => {
        const acknowledgement = normalizeSubsplashListPatchAck(result, listId);
        const expected = program?.selectedRow;
        if (acknowledgement && expected) {
          const rows = acknowledgement._embedded['list-rows'];
          const matches = rows.filter(
            (row) => row.type === 'media-item' && row._embedded['media-item']?.id === expected.mediaId
          );
          const [row] = matches;
          if (
            matches.length !== 1 ||
            (expected.id && row.id !== expected.id) ||
            rows.filter((other) => other.id === row.id).length !== 1 ||
            row.position !== expected.position ||
            row._embedded['source-list']?.id !== listId
          )
            throw new Error('PUBLISHING_LIST_ACK_ROW_ID_UNPROVEN');
        }
        return acknowledgement;
      },
      send: async () => {
        const response = await axios(config);
        assertSynchronousProviderMutationCompleted(response);
        return { completion: 'acknowledged', result: response.data };
      },
    });
    const patchedRows = response?._embedded?.['list-rows'];
    if (Array.isArray(patchedRows)) {
      await commitListMutationProjection(program, patchedRows, token, true);
      return patchedRows as SubsplashListRow[];
    }

    const fallback = rows.map((row, index) => ({
      ...row,
      position: index + 1,
    }));
    await commitListMutationProjection(program, [], token);
    return fallback;
  } catch (error: unknown) {
    logger.error(`Failed to patch list ${listId}`, getAxiosData(error) ?? error);
    throw error;
  }
}

export async function deleteListRow(rowId: string, listId: string, token: string): Promise<void> {
  const payload = { id: rowId, listId };
  const step = `delete-list-row:${rowId}:${providerPayloadFingerprint(payload)}`;
  const originalRows = isDurablePublishingOperation() ? await getFullListRows(listId, token) : [];
  const remainingRows = originalRows.filter((row) => row.id !== rowId);
  const program = await freezeListMutationProjection({
    listId,
    rows: remainingRows,
    method: 'DELETE',
    step,
    payload,
    rowId,
  });
  await markPublishingCritical('PUBLISHING_DELETE_CRITICAL', {
    provider: 'subsplash',
    resourceType: 'list-row',
    resourceId: rowId,
    accountId: 'app:9XTSHD',
    method: 'DELETE',
  });
  const config = createAxiosConfig(`https://core.subsplash.com/builder/v1/list-rows/${rowId}`, token, 'DELETE');

  Object.assign(config, { skipSubsplashEdgeRetry: true, maxRedirects: 0 });
  await runPublishingProviderMutation({
    operation: getPublishingMutationOperation() ?? 'legacy-list-mutation',
    step,
    target: { provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list-row', resourceId: rowId },
    method: 'DELETE',
    payload,
    send: async () => {
      assertSynchronousProviderMutationCompleted(await axios(config));
      return { completion: 'acknowledged', result: null };
    },
  });
  await commitListMutationProjection(program, [], token);
}
