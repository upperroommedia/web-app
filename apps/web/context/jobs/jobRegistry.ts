import { isDurableJobTerminal, type DurableJob, type DurableEntityRef } from '@upperroom/contracts/temporal';

export interface JobSnapshot {
  jobs: readonly DurableJob[];
  loading: boolean;
  stale: boolean;
  /** Stale, but server-confirmed on this subscription moments ago. Display only: actions must use `stale`. */
  rechecking: boolean;
  error: string | null;
}
/** Seconds of running, visible time before a known status is shown as unconfirmed. */
export const RECHECK_SECONDS = 10;
/** Seconds of visible silence before the server is asked whether it can still be reached. */
export const QUIET_SECONDS = 20;
/** The same after returning or a network change: a connection that just came back can go again. */
const SETTLING_SECONDS = 5;
type Freshness = Pick<JobSnapshot, 'stale' | 'rechecking' | 'error'>;
/** A combined view is only rechecking if every stale part of it is. */
export function combineFreshness(...parts: Freshness[]): Freshness {
  const error = parts.find((part) => part.error)?.error ?? null;
  const unconfirmed = parts.filter((part) => part.stale);
  return {
    stale: unconfirmed.length > 0,
    rechecking: !error && unconfirmed.length > 0 && unconfirmed.every((part) => part.rechecking),
    error,
  };
}

export type JobObserver = (jobs: DurableJob[], fromCache: boolean) => void;
export type JobSource = (next: JobObserver, fail: (error: string) => void) => () => void;
const INITIAL: JobSnapshot = { jobs: [], loading: true, stale: true, rechecking: false, error: null };

/** One bounded transport subscription per scope, irrespective of mounted consumers. */
export class JobRegistry {
  private entries = new Map<
    string,
    {
      snapshot: JobSnapshot;
      listeners: Set<() => void>;
      stop?: () => void;
      /** Whether the source's latest answer came from the server. */
      confirmed?: boolean;
      release?: ReturnType<typeof setTimeout>;
      recheck?: ReturnType<typeof setInterval>;
      selections: Map<string, JobSnapshot>;
    }
  >();
  /** Set while anything is shown. */
  private stopWatching?: () => void;

  /** Resolves once the server has answered over the same connection as the sources. */
  ask?: () => Promise<unknown>;
  /** Closes that connection and opens it again. */
  reconnect?: () => void;
  private reconnectedAt = -Infinity;
  private queries = new Set<{ confirmed: boolean; open: () => void; close: () => void }>();

  /**
   * Keeps a live query open until the returned function is called, and opens it again if its answer
   * got lost. `open` reports for each answer whether it came from the cache, and a refusal as `false`.
   */
  listen(open: (seen: (fromCache: boolean) => void) => () => void): () => void {
    const live = {
      confirmed: false,
      open: () => void (live.close = open((fromCache) => (live.confirmed = !fromCache))),
      close: () => undefined as void,
    };
    this.queries.add(live);
    live.open();
    return () => {
      this.queries.delete(live);
      live.close();
    };
  }
  /** A person's own retry. Pressing again before it can have worked does nothing. */
  retry(): void {
    if (Date.now() - this.reconnectedAt < RECHECK_SECONDS * 1000) return;
    this.reconnectedAt = Date.now();
    this.reconnect?.();
  }

  /**
   * A source that has nothing new to report is silent, and so is one whose connection died:
   * Firestore may take minutes to notice, and the browser does not always say so. Ask the server
   * after a silence, on returning to the page and when the network changes. Without an answer,
   * no status is shown as current for longer than RECHECK_SECONDS.
   *
   * An answer can also get lost while a connection is replaced. Nobody asks for it again, and what
   * depends on it would stay unconfirmed until a reload. If the server answers this question and a
   * query is still unconfirmed RECHECK_SECONDS later, open that query again: once, until every one
   * has been confirmed.
   */
  private watch(ask: () => Promise<unknown>): () => void {
    let quiet = 0;
    let unanswered = 0;
    let checking = false;
    let asked = false;
    let settling = false;
    let waited = 0;
    let heard = false;
    let reopened = false;
    const lost = () => [...this.queries].filter((live) => !live.confirmed);
    const recover = () => {
      const queries = lost();
      if (!queries.length) {
        waited = 0;
        heard = false;
        reopened = false;
        return;
      }
      if (reopened || (heard && checking) || globalThis.navigator?.onLine === false) return;
      waited++;
      if (!heard) {
        if (waited >= SETTLING_SECONDS) check();
      } else if (waited >= RECHECK_SECONDS) {
        reopened = true;
        // All are closed first: Firestore asks only once for equal queries.
        queries.forEach((live) => live.close());
        queries.forEach((live) => live.open());
      }
    };
    const answered = () => {
      if (!heard && lost().length) {
        heard = true;
        waited = 0;
      }
      quiet = settling ? QUIET_SECONDS - SETTLING_SECONDS : 0;
      settling = false;
      unanswered = 0;
      checking = false;
      this.entries.forEach((entry) => {
        if (!entry.confirmed || !entry.snapshot.stale || entry.snapshot.error) return;
        entry.snapshot = { ...entry.snapshot, stale: false };
        entry.listeners.forEach((notify) => notify());
      });
    };
    const hidden = () => globalThis.document?.visibilityState === 'hidden';
    const check = () => {
      checking = true;
      if (asked || hidden()) return;
      asked = true;
      ask()
        .then(answered, () => undefined) // Asked again on the next tick.
        .finally(() => (asked = false));
    };
    const timer = setInterval(() => {
      // Ticks, not clock time, for the same reason as below.
      if (hidden()) return;
      recover();
      if (!checking) {
        if (++quiet >= QUIET_SECONDS) check();
        return;
      }
      check();
      if (++unanswered !== RECHECK_SECONDS) return;
      this.entries.forEach((entry) => {
        clearInterval(entry.recheck);
        entry.recheck = undefined;
        if (entry.snapshot.loading || (entry.snapshot.stale && !entry.snapshot.rechecking)) return;
        entry.snapshot = { ...entry.snapshot, stale: true, rechecking: false };
        entry.listeners.forEach((notify) => notify());
      });
    }, 1000);
    const onChange = () => {
      settling = true;
      // The connection may have been replaced, with everything asked for again.
      waited = 0;
      heard = false;
      check();
    };
    const onVisible = () => {
      if (!hidden()) onChange();
    };
    globalThis.window?.addEventListener('online', onChange);
    globalThis.window?.addEventListener('offline', onChange);
    globalThis.document?.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      globalThis.window?.removeEventListener('online', onChange);
      globalThis.window?.removeEventListener('offline', onChange);
      globalThis.document?.removeEventListener('visibilitychange', onVisible);
    };
  }

  snapshot(key: string): JobSnapshot {
    return this.entries.get(key)?.snapshot ?? INITIAL;
  }

  entitySnapshot(key: string, entity: DurableEntityRef): JobSnapshot {
    const entry = this.entries.get(key);
    if (!entry) return INITIAL;
    const selectionKey = `${entity.type}:${entity.id}`;
    const matches = entry.snapshot.jobs.filter((job) => job.entity.type === entity.type && job.entity.id === entity.id);
    const job = matches.find((candidate) => !isDurableJobTerminal(candidate.state)) ?? matches[0];
    const media = [];
    if (entity.type === 'sermon') {
      const audio = matches.find(
        (candidate) => candidate.kind === 'audio.process' && !isDurableJobTerminal(candidate.state)
      );
      const upload =
        matches.find((candidate) => candidate.kind === 'upload.create' && !isDurableJobTerminal(candidate.state)) ??
        matches.find((candidate) => candidate.kind === 'upload.create');
      for (const candidate of [audio, upload]) {
        if (candidate && candidate !== job) media.push(candidate);
      }
    }
    const selected = job ? [job, ...media] : media;
    const previous = entry.selections.get(selectionKey);
    if (
      previous &&
      previous.jobs.length === selected.length &&
      previous.jobs.every((candidate, index) => candidate === selected[index]) &&
      previous.loading === entry.snapshot.loading &&
      previous.stale === entry.snapshot.stale &&
      previous.rechecking === entry.snapshot.rechecking &&
      previous.error === entry.snapshot.error
    )
      return previous;
    const next = { ...entry.snapshot, jobs: selected };
    if (entry.selections.size >= 1_000) entry.selections.delete(entry.selections.keys().next().value!);
    entry.selections.set(selectionKey, next);
    return next;
  }

  subscribe(key: string, source: JobSource, listener: () => void): () => void {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { snapshot: INITIAL, listeners: new Set(), selections: new Map() };
      this.entries.set(key, entry);
    }
    if (this.ask) this.stopWatching ??= this.watch(this.ask);
    if (entry.release) clearTimeout(entry.release);
    entry.listeners.add(listener);
    if (!entry.stop) {
      const current = entry;
      let confirmed = false;
      current.stop = source(
        (incoming, fromCache) => {
          // Only a server snapshot can replace confirmed query membership and order.
          // Cached windows can be partial. Keep the subscription bounded while reconnecting.
          const previous = current.snapshot.jobs;
          const preserveWindow = fromCache && (confirmed || incoming.length === 0);
          const window = preserveWindow ? previous : incoming;
          const other = new Map((preserveWindow ? incoming : previous).map((job) => [job.jobId, job]));
          const jobs = window.map((job) => {
            const match = other.get(job.jobId);
            if (!match) return job;
            const prior = preserveWindow ? job : match;
            const next = preserveWindow ? match : job;
            return prior.revision >= next.revision ? prior : next;
          });
          current.confirmed = !fromCache;
          if (!fromCache) {
            confirmed = true;
            clearInterval(current.recheck);
            current.recheck = undefined;
          } else if (confirmed && !current.snapshot.stale) {
            // Count ticks, not clock time: a phone suspends this page for minutes,
            // then needs a moment after resuming to reconnect.
            let remaining = RECHECK_SECONDS;
            current.recheck = setInterval(() => {
              if (globalThis.document?.visibilityState === 'hidden' || --remaining > 0) return;
              clearInterval(current.recheck);
              current.recheck = undefined;
              current.snapshot = { ...current.snapshot, rechecking: false };
              current.listeners.forEach((notify) => notify());
            }, 1000);
          }
          current.snapshot = {
            jobs,
            loading: false,
            stale: fromCache,
            rechecking: current.recheck !== undefined,
            error: null,
          };
          current.listeners.forEach((notify) => notify());
        },
        (error) => {
          clearInterval(current.recheck);
          current.recheck = undefined;
          current.snapshot = { ...current.snapshot, loading: false, stale: true, rechecking: false, error };
          current.listeners.forEach((notify) => notify());
        }
      );
    }
    return () => {
      entry!.listeners.delete(listener);
      if (entry!.listeners.size === 0) {
        // Survive React strict-mode remount; idle stores do not retain identity data.
        entry!.release = setTimeout(() => {
          if (entry!.listeners.size === 0) {
            entry!.stop?.();
            clearInterval(entry!.recheck);
            this.entries.delete(key);
            if (!this.entries.size) this.unwatch();
          }
        }, 0);
      }
    };
  }

  private unwatch(): void {
    this.stopWatching?.();
    this.stopWatching = undefined;
  }

  clear(): void {
    this.unwatch();
    this.entries.forEach((entry) => {
      if (entry.release) clearTimeout(entry.release);
      clearInterval(entry.recheck);
      entry.stop?.();
      entry.snapshot = INITIAL;
      entry.selections.clear();
      entry.listeners.forEach((notify) => notify());
    });
    this.entries.clear();
  }
}
export const jobRegistry = new JobRegistry();
