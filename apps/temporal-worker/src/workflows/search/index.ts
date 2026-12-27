import { routineQueue } from '../routine-queue';
import {
  ActivityCancellationType,
  CancellationScope,
  defineSignal,
  isCancellation,
  setHandler,
  continueAsNew,
  makeContinueAsNewFunc,
  patched,
  proxyActivities,
  sleep,
  workflowInfo,
} from '@temporalio/workflow';
import { assertAttentionContinuation, waitForAttentionResume } from '../attention';
import type { DurableJobRef } from '../../../../../packages/contracts/temporal';
import type { SearchActivities, SearchControlActivities } from '../../activities/search';
const activities = proxyActivities<Pick<SearchActivities, 'syncSearchDocument' | 'searchBackfillPage'>>({
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  taskQueue: 'urm-search',
  startToCloseTimeout: '4 minutes',
  heartbeatTimeout: '30 seconds',
  retry: { initialInterval: '10 seconds', maximumInterval: '5 minutes', maximumAttempts: 20 },
});
const projectionsOn = (taskQueue: string) =>
  proxyActivities<SearchControlActivities>({
    taskQueue,
    startToCloseTimeout: '2 minutes',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  });
const controls = projectionsOn('urm-controls');
const routine = (projectId: string) => projectionsOn(routineQueue(projectId, 'urm-search'));
export const searchResume = defineSignal('search.resume');
interface SearchAttentionContinuation {
  schemaVersion: 1;
  waiting: true;
  resumeRequested: boolean;
}
export async function SearchDocument(ref: DurableJobRef, attention?: SearchAttentionContinuation): Promise<void> {
  assertAttentionContinuation(attention);
  let resumed = attention?.resumeRequested ?? false;
  setHandler(searchResume, () => {
    resumed = true;
  });
  const wait = async () => {
    try {
      await waitForAttentionResume(
        () => resumed,
        () =>
          makeContinueAsNewFunc<typeof SearchDocument>({ initialVersioningBehavior: 'AUTO_UPGRADE' })(ref, {
            schemaVersion: 1,
            waiting: true,
            resumeRequested: resumed,
          })
      );
    } catch (error) {
      if (isCancellation(error)) await CancellationScope.nonCancellable(() => controls.finishSearch(ref, 'cancelled'));
      throw error;
    }
  };
  if (attention?.waiting) {
    await wait();
    resumed = false;
  }
  while (true) {
    try {
      await activities.syncSearchDocument(ref);
      return;
    } catch (error) {
      if (isCancellation(error)) {
        await CancellationScope.nonCancellable(() => controls.finishSearch(ref, 'cancelled'));
        throw error;
      }
      if (
        (error as { cause?: { type?: string } })?.cause?.type === 'STALE_GENERATION' &&
        patched('search-document-superseded-v1')
      ) {
        await routine(ref.projectId).finishSearch(ref, 'superseded');
        return;
      }
      await controls.finishSearch(ref, 'needs_attention');
      await wait();
      resumed = false;
    }
  }
}
export async function SearchBackfill(input: {
  ref: DurableJobRef;
  cursor?: string;
  count?: number;
  attention?: SearchAttentionContinuation;
}): Promise<void> {
  assertAttentionContinuation(input.attention);
  if (
    input.attention &&
    ((input.cursor !== undefined && typeof input.cursor !== 'string') ||
      (input.count !== undefined && (!Number.isSafeInteger(input.count) || input.count < 0)))
  )
    throw new Error('Invalid search backfill attention cursor');
  let resumed = input.attention?.resumeRequested ?? false;
  setHandler(searchResume, () => {
    resumed = true;
  });
  let cursor = input.cursor;
  let count = input.count ?? 0;
  let pages = 0;
  const wait = async () => {
    try {
      await waitForAttentionResume(
        () => resumed,
        () =>
          makeContinueAsNewFunc<typeof SearchBackfill>({ initialVersioningBehavior: 'AUTO_UPGRADE' })({
            ref: input.ref,
            cursor,
            count,
            attention: { schemaVersion: 1, waiting: true, resumeRequested: resumed },
          })
      );
    } catch (error) {
      if (isCancellation(error))
        await CancellationScope.nonCancellable(() => controls.finishSearch(input.ref, 'cancelled'));
      throw error;
    }
  };
  if (input.attention?.waiting) {
    await wait();
    resumed = false;
  }
  while (true) {
    try {
      const page = await activities.searchBackfillPage(input.ref, cursor);
      while (page.jobs.length && !(await routine(input.ref.projectId).confirmSearchPage(page.jobs)))
        await sleep('5 seconds');
      count += page.jobs.length;
      cursor = page.cursor;
      if (page.complete) {
        await routine(input.ref.projectId).finishSearchBackfill(input.ref, count);
        return;
      }
      pages++;
    } catch (error) {
      if ((error as { cause?: { type?: string } })?.cause?.type === 'STALE_GENERATION') {
        await routine(input.ref.projectId).finishSearch(input.ref, 'superseded');
        return;
      }
      if (isCancellation(error)) {
        await CancellationScope.nonCancellable(() => controls.finishSearch(input.ref, 'cancelled'));
        throw error;
      }
      await controls.finishSearch(input.ref, 'needs_attention');
      await wait();
      resumed = false;
    }
    if (pages >= 100 || workflowInfo().continueAsNewSuggested)
      await continueAsNew<typeof SearchBackfill>({ ref: input.ref, cursor, count });
  }
}
