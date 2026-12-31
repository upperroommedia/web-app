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
      release?: ReturnType<typeof setTimeout>;
      recheck?: ReturnType<typeof setInterval>;
      selections: Map<string, JobSnapshot>;
    }
  >();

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
          }
        }, 0);
      }
    };
  }

  clear(): void {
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
