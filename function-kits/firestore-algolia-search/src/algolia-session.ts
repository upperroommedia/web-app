import { setTimeout as delay } from 'node:timers/promises';
import { algoliasearch } from 'algoliasearch';
import type { SearchOperation } from './reconcile';

type Client = ReturnType<typeof algoliasearch>;
type Requester = NonNullable<NonNullable<Parameters<typeof algoliasearch>[2]>['requester']>;
type Response = Awaited<ReturnType<Requester['send']>>;
type HostsCache = NonNullable<NonNullable<Parameters<typeof algoliasearch>[2]>['hostsCache']>;

/** A failure that is safe to log: it never carries the provider's response, headers or body. */
export class AlgoliaFailure extends Error {
  constructor(readonly code: string, readonly nonRetryable = false, readonly status?: number) {
    super('Algolia operation could not be confirmed');
  }
}
export function algoliaFailure(error: unknown): AlgoliaFailure {
  if (error instanceof AlgoliaFailure) return error;
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  if (typeof code === 'number') return new AlgoliaFailure('SearchSourceUnavailable'); // A Firestore gRPC code.
  if (typeof status !== 'number')
    return new AlgoliaFailure(
      (error as Error | undefined)?.name === 'RetryError' ? 'SearchProviderUnavailable' : 'SearchSyncFailed'
    );
  if (status === 401 || status === 403) return new AlgoliaFailure('SearchAuthorizationRejected', true, status);
  // 400 can also mean bad credentials, so do not describe it as an invalid record.
  if (status === 400 || status === 422) return new AlgoliaFailure('SearchProviderRequestRejected', true, status);
  return new AlgoliaFailure('SearchProviderUnavailable', false, status);
}

// Which hosts recently failed, kept between sessions so that a retry tries another one.
// Keyed by host name: the SDK saves under a key that includes the status it is changing.
const hostHealth = new Map<string, HostsCache>();
function hostMemory(): HostsCache {
  const hosts = new Map<string, unknown>();
  const name = (key: object | string) => (key as { url: string }).url;
  return {
    get: async <T>(key: object | string, fallback: () => Promise<T>) =>
      hosts.has(name(key)) ? (hosts.get(name(key)) as T) : fallback(),
    set: async (key, value) => (hosts.set(name(key), value), value),
    delete: async (key) => void hosts.delete(name(key)),
    clear: async () => hosts.clear(),
  };
}

/** True only if no connection was made, so the request cannot have been delivered. */
export function neverSent(error: unknown): boolean {
  const cause = (error as { cause?: { code?: string; syscall?: string; errors?: { syscall?: string }[] } })?.cause;
  if (!cause) return false;
  const setup = (syscall?: string) => syscall === 'connect' || syscall === 'getaddrinfo';
  return (
    cause.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    setup(cause.syscall) ||
    (!!cause.errors?.length && cause.errors.every((each) => setup(each.syscall)))
  );
}

/**
 * Algolia access for one attempt, with one absolute time budget.
 *
 * A batch that may have been delivered is never sent again: the SDK would otherwise resend it to
 * another host, and the copy could arrive after newer data. The attempt fails instead, and its
 * retry reads Firestore again.
 */
export function createAlgoliaSession(input: {
  appId: string;
  apiKey: string;
  budgetMs: number;
  cancellation?: AbortSignal;
}) {
  const deadline = new AbortController();
  const deadlineAt = performance.now() + input.budgetMs;
  const remaining = () => Math.max(1, Math.floor(deadlineAt - performance.now()));
  const signal = input.cancellation ? AbortSignal.any([input.cancellation, deadline.signal]) : deadline.signal;
  const check = () => {
    signal.throwIfAborted();
    if (performance.now() >= deadlineAt) throw new AlgoliaFailure('SearchCompletionPending');
  };
  if (!hostHealth.has(input.appId)) hostHealth.set(input.appId, hostMemory());
  let unanswered = false;
  const requester: Requester = {
    async send(request): Promise<Response> {
      check();
      // Only this path writes. Browse is also a POST, but it is a read and may use another host.
      const write = new URL(request.url).pathname.endsWith('/batch');
      if (write && unanswered) throw new AlgoliaFailure('SearchWriteUnconfirmed');
      const timeout = AbortSignal.timeout(Math.min(request.connectTimeout + request.responseTimeout, remaining()));
      try {
        const response = await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.data as string | undefined,
          signal: AbortSignal.any([signal, timeout]),
        });
        const content = await response.text();
        if (write && response.status >= 500) unanswered = true;
        return { status: response.status, content, isTimedOut: false };
      } catch (error) {
        if (write && !neverSent(error)) unanswered = true;
        check(); // Stop the SDK before it tries another host.
        return { status: 0, content: 'No response', isTimedOut: timeout.aborted };
      }
    },
  };
  const client: Client = algoliasearch(input.appId, input.apiKey, {
    timeouts: { connect: 3_000, read: 10_000, write: 10_000 },
    maxRateLimitRetries: 0, // The caller's retry schedule owns 429 backoff.
    hostsCache: hostHealth.get(input.appId)!,
    requester,
  });
  const timer = setTimeout(() => deadline.abort(new AlgoliaFailure('SearchCompletionPending')), input.budgetMs);
  timer.unref();
  return {
    client,
    check,
    async write(indexName: string, requests: SearchOperation[]): Promise<number> {
      check();
      const { taskID } = await client.batch(
        { indexName, batchWriteParams: { requests } },
        { timeouts: { connect: 5_000, write: 60_000 } }
      );
      return taskID;
    },
    async waitPublished(indexName: string, taskID: number): Promise<void> {
      if (!Number.isSafeInteger(taskID) || taskID < 0) throw new AlgoliaFailure('SearchTaskReceiptInvalid', true);
      for (let pause = 500; ; pause = Math.min(5_000, pause * 1.5)) {
        check();
        const { status } = await client.getTask({ indexName, taskID }, { cacheable: false });
        if (status === 'published') return;
        if (status !== 'notPublished') throw new AlgoliaFailure('SearchTaskResponseInvalid');
        try {
          await delay(Math.min(pause, remaining()), undefined, { signal });
        } catch (error) {
          signal.throwIfAborted(); // Report why it stopped, not that the timer was aborted.
          throw error;
        }
      }
    },
    close(): void {
      clearTimeout(timer);
      deadline.abort(new AlgoliaFailure('SearchSessionClosed'));
    },
  };
}
export type AlgoliaSession = ReturnType<typeof createAlgoliaSession>;
