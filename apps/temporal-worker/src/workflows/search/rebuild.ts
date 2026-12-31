import {
  ActivityCancellationType,
  ActivityFailure,
  CancellationScope,
  continueAsNew,
  defineSignal,
  isCancellation,
  makeContinueAsNewFunc,
  proxyActivities,
  setHandler,
  workflowInfo,
} from '@temporalio/workflow';
import type { DurableJobRef } from '../../../../../packages/contracts/temporal';
import type { SearchActivities, SearchControlActivities, SearchRebuildCounts } from '../../activities/search';
import { assertAttentionContinuation, waitForAttentionResume } from '../attention';

const shared = {
  taskQueue: 'urm-search',
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  heartbeatTimeout: '30 seconds',
} as const;
const retry = { initialInterval: '10 seconds', maximumInterval: '5 minutes' } as const;
const lists = proxyActivities<Pick<SearchActivities, 'listSearchDocuments' | 'listStaleSearchRecords'>>({
  ...shared,
  startToCloseTimeout: '10 minutes',
  retry: { ...retry, maximumAttempts: 20 },
});
type Writes = Pick<SearchActivities, 'reconcileSearchDocuments'>;
const writes = proxyActivities<Writes>({
  ...shared,
  startToCloseTimeout: '10 minutes',
  retry: { ...retry, maximumAttempts: 20 },
});
const lastWrites = proxyActivities<Writes>({
  ...shared,
  startToCloseTimeout: '10 minutes',
  retry: { ...retry, maximumAttempts: 3 },
});
// Success is saved beside the work, so no other worker has to start. Attention and cancellation
// must still be saved when the search worker is what is broken.
const finishOn = (taskQueue: 'urm-search' | 'urm-controls') =>
  proxyActivities<Pick<SearchControlActivities, 'finishSearchRebuild'>>({
    taskQueue,
    startToCloseTimeout: '2 minutes',
    cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
  }).finishSearchRebuild;

const PAGE = 500;
const MAX_REJECTED = 500;
const resume = defineSignal('search.resume');

export interface SearchRebuildProgress {
  phase: 'check' | 'documents' | 'stale' | 'done';
  cursor?: string;
  /** Listed but not yet confirmed. Always carried forward and never listed again. */
  pending: string[];
  rejected: string[];
  count: number;
  removed: number;
}
export interface SearchRebuildInput {
  ref: DurableJobRef;
  progress?: SearchRebuildProgress;
  attention?: { schemaVersion: 1; waiting: true; resumeRequested: boolean };
}

/** Rebuild one search index: write every document, then remove records that have no document. */
export async function SearchRebuild(input: SearchRebuildInput): Promise<void> {
  assertAttentionContinuation(input.attention);
  const { ref } = input;
  const state: SearchRebuildProgress = input.progress ?? {
    phase: 'check',
    pending: [],
    rejected: [],
    count: 0,
    removed: 0,
  };
  let resumed = input.attention?.resumeRequested ?? false;
  setHandler(resume, () => {
    resumed = true;
  });
  const counts = (): SearchRebuildCounts => ({
    count: state.count,
    removedCount: state.removed,
    rejectedCount: state.rejected.length,
  });
  const waitForResume = async () => {
    await waitForAttentionResume(
      () => resumed,
      () =>
        makeContinueAsNewFunc<typeof SearchRebuild>({ initialVersioningBehavior: 'AUTO_UPGRADE' })({
          ref,
          progress: state,
          attention: { schemaVersion: 1, waiting: true, resumeRequested: resumed },
        })
    );
    resumed = false;
    state.pending.push(...state.rejected.splice(0));
  };
  const writePending = async ({ reconcileSearchDocuments }: Writes) => {
    const result = await reconcileSearchDocuments(ref, state.pending.slice(0, PAGE));
    state.pending.splice(0, PAGE);
    state.count += result.present;
    state.removed += result.absent;
    state.rejected.push(...result.rejected);
  };
  const step = async () => {
    if (state.pending.length) await writePending(writes);
    else if (state.phase === 'check') {
      // Prove the index is readable and the removals are plausible before writing anything.
      await lists.listStaleSearchRecords(ref);
      state.phase = 'documents';
    } else {
      const page =
        state.phase === 'documents'
          ? await lists.listSearchDocuments(ref, state.cursor)
          : await lists.listStaleSearchRecords(ref, state.cursor);
      state.pending = page.ids;
      state.cursor = page.cursor;
      if (!page.cursor) state.phase = state.phase === 'documents' ? 'stale' : 'done';
    }
  };
  const run = async () => {
    if (input.attention) await waitForResume();
    for (let steps = 1; ; steps++) {
      let attention = false;
      if (state.pending.length || state.phase !== 'done') {
        try {
          await step();
        } catch (error) {
          if (isCancellation(error) || !(error instanceof ActivityFailure)) throw error;
          if ((error.cause as { type?: string })?.type === 'STALE_GENERATION') {
            await finishOn('urm-search')(ref, 'superseded', counts());
            return;
          }
          attention = true;
        }
      }
      const finished = !state.pending.length && state.phase === 'done';
      if (finished && !state.rejected.length && !attention) {
        await finishOn('urm-search')(ref, 'succeeded', counts());
        return;
      }
      if (attention || state.rejected.length >= MAX_REJECTED || (finished && state.rejected.length)) {
        if (!(await finishOn('urm-controls')(ref, 'needs_attention', counts()))) return;
        await waitForResume();
      }
      if (steps >= 100 || workflowInfo().continueAsNewSuggested)
        await continueAsNew<typeof SearchRebuild>({ ref, progress: state });
    }
  };
  try {
    await run();
  } catch (error) {
    if (!isCancellation(error)) throw error;
    // An earlier attempt may have written part of this page and then died. Confirm the page once
    // more, because nothing will retry it after this.
    await CancellationScope.nonCancellable(async () => {
      let unconfirmed = false;
      try {
        while (state.pending.length) await writePending(lastWrites);
      } catch {
        unconfirmed = true;
      }
      await finishOn('urm-controls')(ref, 'cancelled', {
        ...counts(),
        ...(unconfirmed ? { status: 'unconfirmed_writes' as const } : {}),
      });
    });
    throw error;
  }
}
