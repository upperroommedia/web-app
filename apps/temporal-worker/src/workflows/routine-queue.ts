import { patched } from '@temporalio/workflow';

type RoutineQueue = 'urm-orchestration' | 'urm-search' | 'urm-images' | 'urm-media';

/**
 * Only the serverless staging topology registers routine projections alongside
 * their work. Pin the decision in history, never derive it from worker env or the synthetic replay queue.
 * Administrative recovery, cross-workflow observers and cancellation still
 * have dedicated control slots even when every provider slot is occupied.
 */
export function useStagingRouting(projectId: string, change: string): boolean {
  return projectId === 'urm-app-staging' && patched(change);
}

export function routineQueue(projectId: string, queue: RoutineQueue) {
  return useStagingRouting(projectId, 'staging-routine-projections-v1') ? queue : 'urm-controls';
}
