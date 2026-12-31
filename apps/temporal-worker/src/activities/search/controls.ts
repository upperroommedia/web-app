import { createHash } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/common';
import type { SearchActivities, SearchDependencies } from './index';

export type SearchControlActivities = Pick<
  SearchActivities,
  'confirmSearchPage' | 'finishSearch' | 'finishSearchBackfill' | 'finishSearchRebuild'
>;
export function createSearchControlActivities(
  deps: Pick<SearchDependencies, 'firestore' | 'project'>
): SearchControlActivities {
  return {
    async confirmSearchPage(jobs) {
      let allComplete = true;
      for (const job of jobs) {
        let saved = (await deps.firestore.collection('durableJobs').doc(job.jobId).get()).data();
        if (saved?.state === 'superseded') {
          const key = createHash('sha256')
            .update(JSON.stringify([job.projectId, saved.entity.type, saved.entity.id, 'search']))
            .digest('hex');
          const current = (await deps.firestore.collection('durableJobEntities').doc(key).get()).data();
          if (!current?.activeJobId) return false;
          saved = (await deps.firestore.collection('durableJobs').doc(current.activeJobId).get()).data();
        }
        if (['failed', 'cancelled', 'needs_attention'].includes(saved?.state))
          throw ApplicationFailure.nonRetryable('A backfill document requires attention', 'SearchBackfillIncomplete');
        allComplete &&= saved?.state === 'succeeded';
      }
      return allComplete;
    },
    async finishSearch(ref, state) {
      await deps.project(ref, { state, actions: state === 'needs_attention' ? ['resume', 'cancel'] : [] });
    },
    async finishSearchBackfill(ref, count) {
      await deps.project(ref, { state: 'succeeded', result: { count } });
    },
    async finishSearchRebuild(ref, state, result) {
      const actions: ('resume' | 'cancel')[] = state === 'needs_attention' ? ['resume', 'cancel'] : [];
      // A cancel can arrive just after success was saved. The finished job stands.
      const unlessFinished = (error: unknown) => {
        if ((error as { code?: string })?.code !== 'TERMINAL_JOB') throw error;
      };
      try {
        await deps.project(ref, { state, actions, result: { ...result } });
        return true;
      } catch (error) {
        if ((error as { code?: string })?.code === 'STALE_GENERATION')
          await deps.project(ref, { state: 'superseded', actions: [], result: { ...result } }).catch(unlessFinished);
        else unlessFinished(error);
        return false;
      }
    },
  };
}
