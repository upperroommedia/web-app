const codeOf = (error: unknown) => (error as { code?: unknown } | null | undefined)?.code;

/** Firestore reports gRPC statuses as numbers. These can succeed on another attempt:
 * cancelled, unknown, deadline, exhausted, aborted, internal, unavailable, unauthenticated. */
export const isTransientGrpcError = (error: unknown): boolean =>
  [1, 2, 4, 8, 10, 13, 14, 16].includes(codeOf(error) as number);

/** Firestore refused the data itself, so repeating the same write can never succeed.
 * An expired transaction shares the INVALID_ARGUMENT status but can be retried. */
export function isInvalidWriteError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return codeOf(error) === 3
    ? !/transaction has expired/.test(error.message)
    : /^Value for argument "\w+" is not a valid /.test(error.message);
}

/** Safe to log. Messages can hold document paths, URLs, credentials or content. */
export function describeError(error: unknown): { errorName: string; errorCode?: string | number } {
  const name = error instanceof Error ? error.name : typeof error;
  const code = codeOf(error);
  return {
    errorName: /^\w{1,100}$/.test(name) ? name : 'Error',
    ...(typeof code === 'number' || (typeof code === 'string' && /^[\w/-]{1,100}$/.test(code))
      ? { errorCode: code }
      : {}),
  };
}
