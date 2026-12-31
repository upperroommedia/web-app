import { Context } from '@temporalio/activity';
import { ApplicationFailure } from '@temporalio/common';
import { FieldPath, type DocumentSnapshot } from 'firebase-admin/firestore';
import type { DurableJobRef } from '../../../../../packages/contracts/temporal';
import { acknowledgeSermon } from '../../../../../function-kits/firestore-algolia-search/src/acknowledgement';
import { reconcile, type ReconcileResult } from '../../../../../function-kits/firestore-algolia-search/src/reconcile';
import { extract } from '../../../../../function-kits/firestore-algolia-search/src/records';
import {
  AlgoliaFailure,
  algoliaFailure,
  createAlgoliaSession,
  type AlgoliaSession,
} from '../../../../../function-kits/firestore-algolia-search/src/algolia-session';
import {
  clearFailures,
  listFailures,
  openFailures,
  recordFailure,
} from '../../../../../function-kits/firestore-algolia-search/src/failures';
import type { SearchDependencies } from './index';
import { findStaleRecords, readDocuments, removalLimit } from './stale-records';

const PAGE = 500;
// Below the ten-minute activity timeout, so an attempt never writes after its retry has begun.
const BUDGET_MS = 480_000;

export interface SearchIdPage {
  ids: string[];
  /** Absent once there is nothing more to list. */
  cursor?: string;
}
export interface SearchRebuildActivities {
  listSearchDocuments(ref: DurableJobRef, cursor?: string): Promise<SearchIdPage>;
  listStaleSearchRecords(ref: DurableJobRef, cursor?: string): Promise<SearchIdPage>;
  reconcileSearchDocuments(ref: DurableJobRef, ids: string[]): Promise<ReconcileResult>;
}

/**
 * Listing and writing are separate activities on purpose. The IDs must be in workflow history
 * before anything is written: if a write is interrupted and its document is then deleted, only a
 * retry with the same IDs can find that record again.
 */
export function createSearchRebuildActivities(
  deps: Pick<SearchDependencies, 'firestore' | 'assertCurrent' | 'loadIntent' | 'configurations' | 'project'>
): SearchRebuildActivities {
  async function begin(ref: DurableJobRef) {
    await deps.assertCurrent(ref);
    const { payload } = await deps.loadIntent(ref);
    const config = deps.configurations[payload.instanceId];
    if (!config || config.projectId !== ref.projectId)
      throw ApplicationFailure.nonRetryable('Search instance is not configured', 'SearchConfigurationInvalid');
    if (config.altObjectId || config.transformFunction || config.collectionPath.includes('{'))
      throw ApplicationFailure.nonRetryable('A rebuild needs document IDs as object IDs', 'SearchRebuildUnsupported');
    try {
      await deps.project(ref, { state: Context.current().info.attempt > 1 ? 'retrying' : 'running' });
    } catch (error) {
      // Cancellation was requested. The workflow is confirming its last page before it stops.
      if ((error as { code?: string })?.code !== 'STALE_REVISION') throw error;
    }
    return { config, instanceId: payload.instanceId, maxRemovals: payload.maxRemovals };
  }
  async function withProvider<T>(
    config: SearchDependencies['configurations'][string],
    run: (session: AlgoliaSession) => Promise<T>
  ): Promise<T> {
    const cancellation = Context.current().cancellationSignal;
    const session = createAlgoliaSession({
      appId: config.appId,
      apiKey: config.writeKey,
      budgetMs: BUDGET_MS,
      cancellation,
    });
    try {
      return await run(session);
    } catch (error) {
      if (cancellation.aborted || error instanceof ApplicationFailure) throw error;
      const failure = algoliaFailure(error);
      throw ApplicationFailure.create({
        message: 'Search rebuild step could not be confirmed',
        type: failure.code,
        nonRetryable: failure.nonRetryable,
      });
    } finally {
      session.close();
    }
  }
  return {
    async listSearchDocuments(ref, cursor) {
      const { config } = await begin(ref);
      if (config.recordPolicy === 'empty-private') return { ids: [] };
      let query = deps.firestore.collection(config.collectionPath).orderBy(FieldPath.documentId()).select().limit(PAGE);
      if (cursor) query = query.startAfter(cursor);
      const ids = (await query.get()).docs.map((doc) => doc.id);
      return { ids, ...(ids.length === PAGE ? { cursor: ids.at(-1)! } : {}) };
    },
    async listStaleSearchRecords(ref, cursor) {
      const { config, instanceId, maxRemovals } = await begin(ref);
      if (config.recordPolicy === 'empty-private') return { ids: [] };
      return withProvider(config, async (session) => {
        const { indexed, stale } = await findStaleRecords(deps.firestore, config, session.client, session.check);
        if (cursor === undefined && stale.length > removalLimit(indexed, maxRemovals)) {
          await deps.project(ref, { result: { staleCount: stale.length } });
          throw ApplicationFailure.nonRetryable(
            'More search records would be removed than allowed',
            'SearchRemovalNeedsApproval'
          );
        }
        // A failed document can be missing from both sides, and then only its row still names it.
        const ids = [...new Set([...stale, ...(await listFailures(deps.firestore, instanceId))])].sort();
        const remaining = cursor === undefined ? ids : ids.filter((id) => id > cursor);
        const page = remaining.slice(0, PAGE);
        return { ids: page, ...(remaining.length > PAGE ? { cursor: page.at(-1)! } : {}) };
      });
    },
    async reconcileSearchDocuments(ref, ids) {
      const { config, instanceId } = await begin(ref);
      if (config.recordPolicy === 'empty-private')
        throw ApplicationFailure.nonRetryable('This search index must stay empty', 'SearchRebuildUnsupported');
      return withProvider(config, async (session) => {
        const failures = await openFailures(deps.firestore, instanceId, ids);
        const pending: DocumentSnapshot[] = [];
        const result = await reconcile(ids, {
          read: async (wanted) => {
            session.check();
            const snapshots = await readDocuments(deps.firestore, config.collectionPath, wanted);
            return snapshots.map((snapshot) => snapshot ?? ({ exists: false } as DocumentSnapshot));
          },
          extract: (snapshot) => extract(snapshot, config),
          write: (requests) => session.write(config.indexName, requests),
          waitPublished: (taskID) => session.waitPublished(config.indexName, taskID),
          confirmed: (snapshot) => {
            if (snapshot.get('searchPending') === true) pending.push(snapshot);
          },
        });
        for (const snapshot of pending) await acknowledgeSermon(deps.firestore, snapshot);
        const listed = (id: string) => failures.find((row) => row.get('documentId') === id);
        await clearFailures(failures.filter((row) => !result.rejected.includes(row.get('documentId'))));
        for (const documentId of result.rejected)
          await recordFailure(deps.firestore, {
            instanceId,
            documentId,
            documentPath: `${config.collectionPath}/${documentId}`,
            known: listed(documentId) !== undefined,
            failure: new AlgoliaFailure('SearchRecordRejected', true),
          });
        return result;
      });
    },
  };
}
