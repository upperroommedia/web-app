// A release is only a wake hint. The next Temporal attempt still has to
// authorize, acquire every lease and revalidate the sealed provider graph.
export function waitForListRelease(
  subscribe: (notify: (record: unknown) => void, failed: () => void) => () => void,
  timeoutMs = 12000
): Promise<void> {
  return new Promise((resolve) => {
    let finished = false;
    let unsubscribe: (() => void) | undefined;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      unsubscribe?.();
      resolve();
    };
    const timeout = setTimeout(finish, timeoutMs);
    try {
      unsubscribe = subscribe((value) => {
        const expiration = (value as { leaseExpiresAtMs?: number } | null)?.leaseExpiresAtMs;
        if (typeof expiration !== 'number' || !Number.isFinite(expiration) || expiration <= Date.now()) finish();
      }, finish);
      if (finished) unsubscribe();
    } catch {
      finish();
    }
  });
}
