// A documentId IN query can fail for the whole batch when a deleted
// document no longer has an owner. Retry only that batch with exact,
// owner-filtered cursors. Never infer absence from a permission error.
export function subscribeVisibleIds(
  ids: string[],
  ownerScoped: boolean,
  listen: (ids: string[], useCursor: boolean, fail: (error: { code: string }) => void) => () => void,
  onFailure: (ids: string[], error: { code: string }) => void
) {
  const subscriptions: Array<() => void> = [];
  let closed = false;
  const start = (batch: string[]) => {
    const useCursor = ownerScoped && batch.length === 1;
    subscriptions.push(
      listen(batch, useCursor, (error) => {
        if (closed) return;
        if (ownerScoped && !useCursor && error.code === 'permission-denied') {
          batch.forEach((id) => start([id]));
        } else {
          onFailure(batch, error);
        }
      })
    );
  };
  start(ids);
  return () => {
    closed = true;
    subscriptions.forEach((unsubscribe) => unsubscribe());
  };
}
