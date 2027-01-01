import {
  combineFreshness,
  JobRegistry,
  QUIET_SECONDS,
  RECHECK_SECONDS,
  type JobObserver,
} from '../../context/jobs/jobRegistry';
import type { DurableJob } from '@upperroom/contracts/temporal';
import { sermonStatusType } from '../../types/SermonTypes';
import { getSermonProcessing } from '../../utils/sermonProcessing';

const job = (revision: number, state: DurableJob['state'] = 'running'): DurableJob => ({
  schemaVersion: 1,
  jobId: 'j1',
  projectId: 'urm-test',
  kind: 'audio.process',
  entity: { type: 'sermon', id: 's1' },
  workflowId: 'wf1',
  generation: 1,
  revision,
  requestedBy: 'u1',
  requestId: 'r1',
  state,
  createdAt: 1,
  updatedAt: revision,
  steps: [],
  actions: [],
});

describe('shared durable job observations', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  it('shares one source across many consumers and closes when the last releases', () => {
    const registry = new JobRegistry();
    const stop = jest.fn();
    const source = jest.fn(() => stop);
    const releases = Array.from({ length: 50 }, () => registry.subscribe('uid:scope', source, jest.fn()));
    expect(source).toHaveBeenCalledTimes(1);
    releases.slice(0, 49).forEach((release) => release());
    jest.runOnlyPendingTimers();
    expect(stop).not.toHaveBeenCalled();
    releases[49]();
    jest.runOnlyPendingTimers();
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('does not regress confirmed completion when a delayed cache snapshot arrives', () => {
    const registry = new JobRegistry();
    let next!: JobObserver;
    registry.subscribe(
      'uid:scope',
      (observer) => {
        next = observer;
        return () => undefined;
      },
      jest.fn()
    );
    next([job(9, 'succeeded')], false);
    next([job(3)], true);
    expect(registry.snapshot('uid:scope').jobs[0]).toMatchObject({ revision: 9, state: 'succeeded' });
    expect(registry.snapshot('uid:scope').stale).toBe(true);
    next([], true);
    expect(registry.snapshot('uid:scope').jobs).toHaveLength(1);
    next([], false);
    expect(registry.snapshot('uid:scope').jobs).toHaveLength(0);
  });
  it('keeps confirmed membership during partial cache updates until the server replaces it', () => {
    const registry = new JobRegistry();
    let next!: JobObserver;
    registry.subscribe(
      'mine',
      (observer) => {
        next = observer;
        return () => undefined;
      },
      jest.fn()
    );
    const publish = { ...job(1), kind: 'sermon.publish' as const, jobId: 'publish' };
    next([publish, job(2)], false);
    next([job(3, 'succeeded'), { ...job(1), jobId: 'old' }], true);
    expect(registry.snapshot('mine')).toMatchObject({ stale: true, jobs: [publish, job(3, 'succeeded')] });
    next([job(3, 'succeeded')], false);
    expect(registry.snapshot('mine')).toMatchObject({ stale: false, jobs: [job(3, 'succeeded')] });
  });
  it('preserves outcome on read failure and clears identity data on logout', () => {
    const registry = new JobRegistry();
    let next!: JobObserver;
    let fail!: (message: string) => void;
    const stop = jest.fn();
    registry.subscribe(
      'uid:scope',
      (observer, error) => {
        next = observer;
        fail = error;
        return stop;
      },
      jest.fn()
    );
    next([job(9, 'succeeded')], false);
    fail('Offline');
    expect(registry.snapshot('uid:scope')).toMatchObject({ stale: true, error: 'Offline' });
    expect(registry.snapshot('uid:scope').jobs[0].state).toBe('succeeded');
    registry.clear();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(registry.snapshot('uid:scope').jobs).toHaveLength(0);
  });
  it('preserves a stopped upload alongside an active publishing job until the source is replaced', () => {
    const registry = new JobRegistry();
    let next!: JobObserver;
    registry.subscribe(
      'uid:scope',
      (observer) => {
        next = observer;
        return () => undefined;
      },
      jest.fn()
    );
    const publishing: DurableJob = { ...job(1), jobId: 'publishing', kind: 'sermon.publish', createdAt: 2 };
    const stopped: DurableJob = { ...job(2, 'cancelled'), jobId: 'stopped', kind: 'upload.create' };
    const processing = () =>
      getSermonProcessing(registry.entitySnapshot('uid:scope', stopped.entity).jobs, sermonStatusType.PENDING, false);
    next([publishing, stopped], false);
    expect(processing()).toMatchObject({ stopped: true, pending: false, label: 'Upload stopped' });
    next(
      [
        { ...job(3), jobId: 'replacement', kind: 'upload.create', state: 'awaiting_source', createdAt: 3 },
        publishing,
        stopped,
      ],
      false
    );
    expect(processing()).toMatchObject({ stopped: false, pending: true, label: 'Waiting for file' });
  });

  describe('rechecking a confirmed status', () => {
    const open = () => {
      const registry = new JobRegistry();
      let next!: JobObserver;
      let fail!: (error: string) => void;
      registry.subscribe(
        'mine',
        (observer, onError) => {
          next = observer;
          fail = onError;
          return () => undefined;
        },
        jest.fn()
      );
      return { state: () => registry.snapshot('mine'), next, fail };
    };
    afterEach(() => Reflect.deleteProperty(globalThis, 'document'));

    it('is never claimed before the server has confirmed anything', () => {
      const { state, next } = open();
      next([job(1)], true);
      expect(state()).toMatchObject({ stale: true, rechecking: false });
    });
    it('marks a dropped connection for a limited time, while actions still see it as stale', () => {
      const { state, next } = open();
      next([job(1)], false);
      expect(state()).toMatchObject({ stale: false, rechecking: false });
      next([job(1)], true);
      expect(state()).toMatchObject({ stale: true, rechecking: true });
      jest.advanceTimersByTime((RECHECK_SECONDS - 1) * 1000);
      // Repeated cache snapshots do not extend the limit.
      next([job(1)], true);
      expect(state().rechecking).toBe(true);
      jest.advanceTimersByTime(1000);
      expect(state()).toMatchObject({ stale: true, rechecking: false });
      next([job(2)], false);
      expect(state()).toMatchObject({ stale: false, rechecking: false });
    });
    it('does not count time spent in the background', () => {
      const document = { visibilityState: 'hidden' };
      Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
      const { state, next } = open();
      next([job(1)], false);
      next([job(1)], true);
      jest.advanceTimersByTime(10 * 60_000);
      expect(state().rechecking).toBe(true);
      document.visibilityState = 'visible';
      jest.advanceTimersByTime(RECHECK_SECONDS * 1000);
      expect(state().rechecking).toBe(false);
    });
    it('ends at once when the check fails', () => {
      const { state, next, fail } = open();
      next([job(1)], false);
      next([job(1)], true);
      fail('permission-denied');
      expect(state()).toMatchObject({ stale: true, rechecking: false, error: 'permission-denied' });
    });
    it('covers a combined status only when every unconfirmed part is rechecking', () => {
      const confirmed = { stale: false, rechecking: false, error: null };
      const rechecking = { stale: true, rechecking: true, error: null };
      const unknown = { stale: true, rechecking: false, error: null };
      expect(combineFreshness(confirmed, rechecking)).toEqual(rechecking);
      expect(combineFreshness(rechecking, unknown)).toEqual(unknown);
      expect(combineFreshness(rechecking, { ...unknown, error: 'denied' })).toEqual({ ...unknown, error: 'denied' });
      expect(combineFreshness(confirmed, confirmed)).toEqual(confirmed);
    });
  });

  describe('a connection that dies without a word', () => {
    const watched = async (ask: () => Promise<unknown>) => {
      const registry = new JobRegistry();
      registry.ask = ask;
      let next!: JobObserver;
      const release = registry.subscribe(
        'uid:scope',
        (observer) => {
          next = observer;
          return () => undefined;
        },
        jest.fn()
      );
      next([job(1)], false);
      return { registry, release, next, state: () => registry.snapshot('uid:scope') };
    };
    const network = new EventTarget();
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    beforeEach(() => {
      page.visibilityState = 'visible';
      Object.defineProperty(globalThis, 'window', { configurable: true, value: network });
      Object.defineProperty(globalThis, 'document', { configurable: true, value: page });
    });
    afterEach(() => {
      delete (globalThis as { window?: unknown }).window;
      delete (globalThis as { document?: unknown }).document;
    });
    const seconds = (count: number) => jest.advanceTimersByTimeAsync(count * 1000);

    it('stops an old status being shown as current, and recovers with it', async () => {
      let answer = () => undefined as void;
      const ask = jest.fn(() => new Promise<void>((resolve) => (answer = resolve)));
      const { state, release } = await watched(ask);
      await seconds(QUIET_SECONDS + RECHECK_SECONDS - 1);
      expect(ask).toHaveBeenCalledTimes(1);
      expect(state().stale).toBe(false);
      await seconds(1);
      expect(state()).toMatchObject({ stale: true, rechecking: false });
      expect(state().jobs).toHaveLength(1);
      answer();
      await seconds(0);
      expect(state().stale).toBe(false);
      release();
      await seconds(QUIET_SECONDS * 2);
      expect(ask).toHaveBeenCalledTimes(1);
    });
    it('asks at once when the network changes, and again after each refusal', async () => {
      const ask = jest.fn().mockRejectedValue(new Error('unavailable'));
      const { state, next } = await watched(ask);
      network.dispatchEvent(new Event('offline'));
      // Firestore noticing later does not start another wait.
      await seconds(RECHECK_SECONDS - 2);
      next([], true);
      expect(state()).toMatchObject({ stale: true, rechecking: true });
      await seconds(2);
      expect(state()).toMatchObject({ stale: true, rechecking: false });
      ask.mockResolvedValue(undefined);
      await seconds(1);
      // The connection is back, but this source has not confirmed anything over it yet.
      expect(state().stale).toBe(true);
      next([job(2)], false);
      expect(state().stale).toBe(false);
    });
    it('asks again soon after the connection came back', async () => {
      const ask = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error('unavailable'));
      const { state } = await watched(ask);
      network.dispatchEvent(new Event('online'));
      await seconds(14);
      expect(state().stale).toBe(false);
      await seconds(1);
      expect(state()).toMatchObject({ stale: true, rechecking: false });
    });
    it('changes nothing while the server answers', async () => {
      const ask = jest.fn().mockResolvedValue(undefined);
      const { state } = await watched(ask);
      const before = state();
      await seconds(QUIET_SECONDS * 4);
      expect(ask.mock.calls.length).toBeGreaterThan(2);
      expect(state()).toBe(before);
    });
    describe('when an answer got lost', () => {
      const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
      const online = (onLine: boolean) =>
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine } });
      beforeEach(() => online(true));
      afterEach(() => {
        if (original) Object.defineProperty(globalThis, 'navigator', original);
        else delete (globalThis as { navigator?: unknown }).navigator;
      });
      const query = (registry: JobRegistry) => {
        let seen!: (fromCache: boolean) => void;
        const close = jest.fn();
        const open = jest.fn((report: typeof seen) => {
          seen = report;
          return close;
        });
        const stop = registry.listen(open);
        return { open, close, stop, answer: () => seen(false), lose: () => seen(true) };
      };
      const two = async (ask = jest.fn().mockResolvedValue(undefined)) => {
        const { registry } = await watched(ask);
        const [lost, other] = [query(registry), query(registry)];
        lost.answer();
        other.answer();
        return { registry, ask, lost, other };
      };

      it('opens only that query again, once until every one was confirmed', async () => {
        const { lost, other } = await two();
        lost.lose();
        await seconds(14);
        expect(lost.open).toHaveBeenCalledTimes(1);
        await seconds(2);
        expect(lost.open).toHaveBeenCalledTimes(2);
        expect(lost.close).toHaveBeenCalledTimes(1);
        await seconds(600);
        expect(lost.open).toHaveBeenCalledTimes(2);
        expect(other.open).toHaveBeenCalledTimes(1);

        lost.answer();
        await seconds(1);
        lost.lose();
        await seconds(16);
        expect(lost.open).toHaveBeenCalledTimes(3);
        lost.stop();
        expect(lost.close).toHaveBeenCalledTimes(3);
        await seconds(600);
        expect(lost.open).toHaveBeenCalledTimes(3);
      });
      it('leaves a query alone that is only slow, or that the server refused', async () => {
        const { lost } = await two();
        lost.lose();
        await seconds(12);
        lost.answer();
        await seconds(600);
        expect(lost.open).toHaveBeenCalledTimes(1);
      });
      it.each(['unanswered', 'offline', 'hidden'])('waits while the page is %s', async (state) => {
        const { ask, lost } = await two();
        if (state === 'unanswered') ask.mockRejectedValue(new Error('unavailable'));
        if (state === 'offline') online(false);
        if (state === 'hidden') page.visibilityState = 'hidden';
        lost.lose();
        await seconds(600);
        expect(lost.open).toHaveBeenCalledTimes(1);
      });
      it('counts from the last time the connection may have been replaced', async () => {
        const { lost } = await two();
        lost.lose();
        await seconds(14);
        page.dispatchEvent(new Event('visibilitychange'));
        await seconds(9);
        expect(lost.open).toHaveBeenCalledTimes(1);
        await seconds(2);
        expect(lost.open).toHaveBeenCalledTimes(2);
      });
      it('lets a person reconnect, but not more often than it can work', async () => {
        const { registry } = await two();
        registry.reconnect = jest.fn();
        for (let press = 0; press < 20; press++) registry.retry();
        expect(registry.reconnect).toHaveBeenCalledTimes(1);
        await seconds(RECHECK_SECONDS);
        registry.retry();
        expect(registry.reconnect).toHaveBeenCalledTimes(2);
      });
    });
    it('does not ask from a page nobody sees', async () => {
      page.visibilityState = 'hidden';
      const ask = jest.fn().mockResolvedValue(undefined);
      await watched(ask);
      await seconds(600);
      network.dispatchEvent(new Event('online'));
      await seconds(1);
      expect(ask).not.toHaveBeenCalled();
      page.visibilityState = 'visible';
      page.dispatchEvent(new Event('visibilitychange'));
      expect(ask).toHaveBeenCalledTimes(1);
    });
  });
});
