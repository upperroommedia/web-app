import type { DocumentSnapshot, Firestore } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { acknowledgeSermon, reportSermonDelay } from './acknowledgement';
import { AlgoliaFailure, algoliaFailure, createAlgoliaSession } from './algolia-session';
import { clearFailures, openFailures, recordFailure } from './failures';
import { reconcile } from './reconcile';
import { extract, stagingRecordPolicy, type RecordConfig } from './records';

export interface DirectConfig extends RecordConfig {
  instanceId: string;
  appId: string;
  apiKey: string;
  indexName: string;
  collectionPath: string;
}

/**
 * Capacity for one index. Each running event has at most one Algolia task outstanding, so this is
 * also the limit on pending tasks. Algolia slows an application down above 100 of them and starts
 * refusing writes between 500 and 5,000 (its pages disagree). 40 keeps any two of the five indexes
 * below 100 and all five at 200. If one confirmation is slow, the other 39 places keep working.
 */
export const DIRECT_OPTIONS = { concurrency: 20, maxInstances: 2, timeoutSeconds: 300 } as const;
/** Production confirmations have taken up to 185s. The rest of the timeout is for recording a failure. */
export const DIRECT_BUDGET_MS = 240_000;

/**
 * Index the current state of one document. Throws if the index could not be confirmed, so that
 * Eventarc delivers the event again.
 */
export async function syncDirect(db: Firestore, config: DirectConfig, documentId: string): Promise<void> {
  if (stagingRecordPolicy(config.projectId, config.collectionPath) === 'empty-private') return;
  const documentPath = `${config.collectionPath}/${documentId}`;
  let failures: DocumentSnapshot[] = [];
  let failure: AlgoliaFailure | undefined;
  let errorType: string | undefined;
  let confirmed: DocumentSnapshot | undefined;
  try {
    if (config.altObjectId || config.transformFunction || config.collectionPath.includes('{'))
      throw new AlgoliaFailure('DirectSyncUnsupported', true);
    failures = await openFailures(db, config.instanceId, [documentId]);
    const session = createAlgoliaSession({ appId: config.appId, apiKey: config.apiKey, budgetMs: DIRECT_BUDGET_MS });
    try {
      const { rejected } = await reconcile([documentId], {
        read: async (ids) => {
          session.check();
          return Promise.all(ids.map((id) => db.collection(config.collectionPath).doc(id).get()));
        },
        extract: (snapshot) => extract(snapshot, config),
        write: (operations) => session.write(config.indexName, operations),
        waitPublished: (taskID) => session.waitPublished(config.indexName, taskID),
        confirmed: (snapshot) => (confirmed = snapshot),
      });
      // Trying again cannot help until the document changes, and that will send a new event.
      if (rejected.length) failure = new AlgoliaFailure('SearchRecordRejected', true);
    } finally {
      session.close();
    }
    if (!failure) {
      if (confirmed) await acknowledgeSermon(db, confirmed);
      await clearFailures(failures);
      logger.info('Search document synchronized', { instanceId: config.instanceId, documentPath });
      return;
    }
  } catch (error) {
    failure = algoliaFailure(error);
    errorType = (error as Error | undefined)?.name; // Never the message: it can hold credentials.
  }
  const { code, status = null } = failure;
  const details = { instanceId: config.instanceId, documentPath, code, status, errorType };
  logger.error('Search document could not be synchronized', details);
  try {
    await recordFailure(db, {
      instanceId: config.instanceId,
      documentId,
      documentPath,
      known: failures.length > 0,
      failure,
    });
  } catch {
    logger.error('Search failure could not be recorded', details);
    throw failure;
  }
  // Only informs people, so it must not change how the failure is handled.
  await reportSermonDelay(db, documentPath).catch(() => logger.warn('Search delay could not be shown', details));
  if (failure.code !== 'SearchRecordRejected') throw failure;
}
