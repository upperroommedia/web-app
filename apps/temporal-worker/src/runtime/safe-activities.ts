import { Context } from '@temporalio/activity';
import { ApplicationFailure, CancelledFailure } from '@temporalio/common';
import { reportWorkerFailure } from './observability';
import { describeError, isInvalidWriteError } from '../../../../functions/src/temporal/publishing/operationErrors';
/** SDK shutdown/time-out reasons carry retry semantics, but never provider details. */
export function safeCancellation(signal: AbortSignal): CancelledFailure {
  const reason = (signal.reason as { message?: unknown } | undefined)?.message;
  return new CancelledFailure(
    typeof reason === 'string' && ['WORKER_SHUTDOWN', 'TIMED_OUT', 'NOT_FOUND'].includes(reason)
      ? reason
      : 'Operation cancelled'
  );
}
/** The sanitized failure hides its cause, so leave one findable line. */
export function logActivityFailure(
  activity: string,
  attempt: number | undefined,
  { type }: ApplicationFailure,
  error: unknown
): void {
  console.warn(JSON.stringify({ event: 'temporal_activity_failed', activity, attempt, type, ...describeError(error) }));
  // This is always a defect in our code, never a provider or network problem.
  if (type === 'OPERATION_INVALID') reportWorkerFailure(type);
}
export interface ActivityFailureProjection {
  name: string;
  args: unknown[];
  failure: ApplicationFailure;
  attempt: number;
  automaticRetry: boolean;
}
/** Errors from HTTP SDKs contain request headers, signed URLs and private content.
 * Every activity passes this boundary before its failure enters event history. */
export function safeActivities<T extends object>(
  activities: T,
  onFailure?: (value: ActivityFailureProjection) => Promise<void>,
  withExecution?: <R>(name: string, args: unknown[], operation: () => Promise<R>) => Promise<R>
): T {
  return Object.fromEntries(
    Object.entries(activities as Record<string, (...args: any[]) => any>).map(([name, run]) => [
      name,
      async (...args: unknown[]) => {
        const context = Context.current();
        if (process.env.FIREBASE_PROJECT_ID === 'urm-app-staging' && context.info?.currentAttemptScheduledTimestampMs) {
          // Per attempt, so retry backoff is not counted as queue wait. No IDs,
          // payloads or provider messages. Log slow starts only.
          const queueWaitMs = Date.now() - context.info.currentAttemptScheduledTimestampMs;
          if (queueWaitMs >= 5000) {
            console.info(
              JSON.stringify({
                event: 'temporal_activity_queue_wait',
                taskQueue: context.info.taskQueue,
                activity: name,
                attempt: context.info.attempt,
                queueWaitMs,
              })
            );
          }
        }
        const beat = () => {
          try {
            context.heartbeat({ activity: name });
          } catch {}
        };
        const timer = context.info?.heartbeatTimeoutMs
          ? setInterval(beat, Math.max(100, Math.min(5000, context.info.heartbeatTimeoutMs / 2)))
          : undefined;
        if (timer) {
          timer.unref();
          beat();
        }
        const invoke = async () => {
          try {
            const result = await run(...args);
            // Cancellation is confirmed only after provider/native work has actually
            // settled and its durable receipt writes have completed.
            if (context.cancellationSignal.aborted) throw safeCancellation(context.cancellationSignal);
            return result;
          } catch (error) {
            if (context.cancellationSignal.aborted || error instanceof CancelledFailure)
              throw safeCancellation(context.cancellationSignal);
            const code = (error as { code?: unknown })?.code;
            const failure =
              error instanceof ApplicationFailure
                ? ApplicationFailure.create({
                    message: 'Operation could not be confirmed',
                    type: /^[A-Za-z0-9_]{1,100}$/.test(error.type ?? '') ? error.type! : 'DOMAIN_FAILURE',
                    nonRetryable: error.nonRetryable ?? false,
                  })
                : [
                    'STALE_GENERATION',
                    'PROJECT_MISMATCH',
                    'PERMISSION_CHANGED',
                    'STALE_EXECUTION',
                    'PROVIDER_ACCOUNT_ISOLATION_REQUIRED',
                    'PROVIDER_MUTATION_UNRESOLVED',
                    'PUBLISHING_CANCEL_MUTATION_REVIEW_REQUIRED',
                    'PROVIDER_MUTATION_RESULT_REPAIR_REQUIRED',
                    'PROVIDER_MUTATION_GRAPH_CHANGED_UNSENT',
                    'PUBLISHING_LIST_DESTINATION_CHANGED_UNSENT',
                    'PUBLISHING_CANONICAL_DELETION_EFFECT_FORBIDDEN',
                    'PUBLISHING_SOURCE_CLAIMS_FROZEN',
                    'PUBLISHING_ALLOCATION_SOURCE_CHANGED',
                    'PUBLISHING_METADATA_DESTINATIONS_CHANGED',
                  ].includes(String(code))
                ? ApplicationFailure.nonRetryable('Operation is no longer eligible', String(code))
                : isInvalidWriteError(error)
                ? ApplicationFailure.nonRetryable('Operation can never succeed as written', 'OPERATION_INVALID')
                : ApplicationFailure.retryable('Operation is temporarily unavailable', 'ACTIVITY_UNAVAILABLE');
            const policy = context.info?.retryPolicy;
            const automaticRetry = Boolean(
              policy &&
                !failure.nonRetryable &&
                !(policy.nonRetryableErrorTypes ?? []).includes(failure.type!) &&
                (!policy.maximumAttempts || context.info.attempt < policy.maximumAttempts)
            );
            if (!automaticRetry) logActivityFailure(name, context.info?.attempt, failure, error);
            // Failure projection is best effort: a Firestore outage must not replace or
            // conceal the original safe Activity failure and its real retry policy.
            try {
              await onFailure?.({ name, args, failure, attempt: context.info?.attempt ?? 1, automaticRetry });
            } catch {}
            throw failure;
          }
        };
        try {
          return await (withExecution ? withExecution(name, args, invoke) : invoke());
        } finally {
          if (timer) clearInterval(timer);
        }
      },
    ])
  ) as T;
}
