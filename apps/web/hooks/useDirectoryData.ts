import { useCallback, useEffect, useReducer, useState } from 'react';
import type { User } from '../types/User';

interface Entry<T> {
  data?: T[];
  startedAt: number;
  pending?: Promise<T[]>;
}

export function directorySource<T>(load: () => Promise<T[]>) {
  // No directory data in web storage or shared between auth sessions.
  const sessions = new WeakMap<User, Entry<T>>();
  return {
    read(user: User) {
      return sessions.get(user);
    },
    get(user: User) {
      const cached = sessions.get(user);
      if (cached?.pending) return cached.pending;
      if (cached?.data && Date.now() - cached.startedAt < 30_000) return Promise.resolve(cached.data);
      const entry: Entry<T> = { startedAt: Date.now(), data: cached?.data };
      sessions.set(user, entry);
      entry.pending = load()
        .then((data) => {
          entry.data = data;
          entry.pending = undefined;
          return data;
        })
        .catch((error) => {
          if (sessions.get(user) === entry) sessions.delete(user);
          throw error;
        });
      return entry.pending;
    },
    invalidate(user: User) {
      sessions.delete(user);
    },
  };
}

// Reuse a pending read on remount. A mutation invalidates even an in-flight
// snapshot so its late response cannot overwrite the post-mutation result.
export function useDirectoryData<T>(source: ReturnType<typeof directorySource<T>>, user: User, enabled: boolean) {
  const [data, setData] = useState<T[]>(() => source.read(user)?.data ?? []);
  const [loading, setLoading] = useState(enabled && !source.read(user)?.data);
  const [error, setError] = useState<Error>();
  const [generation, reload] = useReducer((n) => n + 1, 0);
  const refresh = useCallback(() => {
    source.invalidate(user);
    reload();
  }, [source, user]);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setError(undefined);
    const request = source.get(user);
    setLoading(Boolean(source.read(user)?.pending));
    void request
      .then(
        (result) => {
          if (active) setData(result);
        },
        (reason) => {
          if (active) setError(reason instanceof Error ? reason : new Error('Directory unavailable'));
        }
      )
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [source, user, enabled, generation]);
  return { data, loading, refresh, error };
}
