import type { LiteClient } from 'algoliasearch/lite';

type SearchClient = Pick<LiteClient, 'search' | 'clearCache'>;

/** One client for the lifetime of a mounted search view. InstantSearch can start
 * before the short-lived key arrives and stay mounted after it expires: searches
 * wait for the next key instead of removing the results already on screen. It
 * never keeps or reuses a detached client. */
export function createResumableSearchClient(onBlocked: () => void) {
  let current: SearchClient | null = null;
  let detached = false;
  let waiting: Array<(client: SearchClient) => void> = [];
  const ready = () => {
    if (current) return Promise.resolve(current);
    if (detached) onBlocked();
    return new Promise<SearchClient>((resolve) => waiting.push(resolve));
  };
  const client = {
    search: (...args: unknown[]) =>
      ready().then((active) => Reflect.apply(active.search, active, args) as Promise<unknown>),
    clearCache: async () => {
      await current?.clearCache();
    },
  } as unknown as SearchClient;
  return {
    client,
    /** True when displayed results predate this client and need a refresh. */
    attach(next: SearchClient | null): boolean {
      const resumed = Boolean(next && detached);
      if (!next && current) detached = true;
      current = next;
      if (!next) return false;
      detached = false;
      const blocked = waiting;
      waiting = [];
      blocked.forEach((resolve) => resolve(next));
      return resumed && blocked.length === 0;
    },
  };
}
