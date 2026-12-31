// Exercise effect setup/cleanup without a DOM or an external Firebase session.
const mockStates: unknown[] = [];
const mockEffects: Array<{ deps?: unknown[]; cleanup?: () => void }> = [];
let mockStateCursor = 0;
let mockEffectCursor = 0;
let mockPendingEffects: Array<() => void> = [];
let mockUser:
  | { uid: string; role: string; canUpload: () => boolean; isAdmin: () => boolean; getIdToken: jest.Mock }
  | undefined;
const mockGenerate = jest.fn();
const mockVendor = jest.fn((_app: string, key: string) => ({
  key,
  search: jest.fn(function (this: { key: string }, request: unknown) {
    return { key: this.key, request };
  }),
  clearCache: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('react', () => ({
  ...jest.requireActual('react'),
  useRef: (initial: unknown) => {
    const slot = mockStateCursor++;
    if (!(slot in mockStates)) mockStates[slot] = { current: initial };
    return mockStates[slot];
  },
  useState: (initial: unknown) => {
    const slot = mockStateCursor++;
    if (!(slot in mockStates)) mockStates[slot] = initial;
    return [
      mockStates[slot],
      (next: unknown) => {
        mockStates[slot] = typeof next === 'function' ? next(mockStates[slot]) : next;
      },
    ];
  },
  useMemo: (get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useEffect: (effect: () => (() => void) | undefined, deps: unknown[]) => {
    const slot = mockEffectCursor++;
    const old = mockEffects[slot];
    if (!old || deps.some((dep, i) => !Object.is(dep, old.deps?.[i]))) {
      mockPendingEffects.push(() => {
        old?.cleanup?.();
        mockEffects[slot] = { deps, cleanup: effect() };
      });
    }
  },
}));
jest.mock('algoliasearch/lite', () => ({ liteClient: (...args: [string, string]) => mockVendor(...args) }));
jest.mock('../../firebase/firebase', () => ({ isDevelopment: false }));
jest.mock('../../utils/mockAlgoliaSearchClient', () => ({ createMockAlgoliaSearchClient: jest.fn() }));
jest.mock('../../utils/createFunction', () => ({ createFunction: () => mockGenerate }));
jest.mock('../user/UserContext', () => ({ __esModule: true, default: () => ({ user: mockUser }) }));

process.env.NEXT_PUBLIC_ALGOLIA_APP_ID = 'test-app';
process.env.NEXT_PUBLIC_ALGOLIA_SEARCH_ENABLED = 'true';
import { AlgoliaSearchProvider } from './AlgoliaSearchContext';

const render = () => {
  mockStateCursor = 0;
  mockEffectCursor = 0;
  const element = AlgoliaSearchProvider({ children: null });
  const value = element.props.value;
  const effects = mockPendingEffects;
  mockPendingEffects = [];
  effects.forEach((run) => run());
  return value;
};
const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return render();
};
const credentials = () => ({
  apiKey: 'sermon-secured',
  sharedApiKey: 'shared-secured',
  expiresAt: Date.now() + 5 * 60_000,
  sermonIndices: ['sermons'],
  sharedIndices: ['speakers'],
});

let unsubscribe: () => void;
const stayActiveUntilRenewal = async () => {
  await jest.advanceTimersByTimeAsync(3 * 60_000);
  window.dispatchEvent(new Event('keydown'));
  await jest.advanceTimersByTimeAsync(60_000);
};

beforeEach(() => {
  jest.useFakeTimers().setSystemTime(new Date('2026-10-13T00:00:00Z'));
  mockStates.length = 0;
  mockEffects.length = 0;
  mockPendingEffects = [];
  mockUser = {
    uid: 'real-user',
    role: 'admin',
    isAdmin: () => true,
    canUpload: () => true,
    getIdToken: jest.fn().mockResolvedValue('token'),
  };
  mockGenerate.mockReset().mockImplementation(async () => credentials());
  mockVendor.mockClear();
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
  });
  unsubscribe = render().subscribe();
});
afterEach(() => {
  mockEffects.forEach((effect) => effect.cleanup?.());
  jest.useRealTimers();
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
});

test('admin obtains both scoped clients through the authenticated callable with no caller UID', async () => {
  render();
  const state = await settle();
  expect(mockGenerate).toHaveBeenCalledWith({});
  expect(mockVendor.mock.calls).toEqual([
    ['test-app', 'sermon-secured'],
    ['test-app', 'shared-secured'],
  ]);
  expect(state.searchClient).toBeTruthy();
  expect(state.sharedSearchClient).toBeTruthy();
});

test('logout drops existing clients in the first render and ignores an in-flight key response', async () => {
  let resolve!: (value: ReturnType<typeof credentials>) => void;
  mockGenerate.mockImplementation(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  render();
  mockUser = undefined;
  expect(render().searchClient).toBeNull();
  resolve(credentials());
  expect((await settle()).sharedSearchClient).toBeNull();
  expect(mockVendor).not.toHaveBeenCalled();
});

test('logout and account switches synchronously discard already-issued clients', async () => {
  render();
  expect((await settle()).searchClient).toBeTruthy();
  mockUser = { ...mockUser!, uid: 'different-user' };
  expect(render().searchClient).toBeNull();
  await settle();
  mockUser = undefined;
  expect(render().sharedSearchClient).toBeNull();
  expect((await settle()).searchClient).toBeNull();
});

test('role change clears clients immediately, including mutation of the same user object', async () => {
  render();
  expect((await settle()).searchClient).toBeTruthy();
  mockUser!.role = 'user';
  mockUser!.canUpload = () => false;
  expect(render().searchClient).toBeNull();
  expect((await settle()).sharedSearchClient).toBeNull();
});

test('renews before expiry; refresh failure drops credentials and retries rather than reusing expired cache', async () => {
  render();
  expect((await settle()).searchClient).toBeTruthy();
  mockGenerate.mockRejectedValue(new Error('offline'));
  await stayActiveUntilRenewal();
  render();
  const failed = await settle();
  expect(failed.searchClient).toBeNull();
  expect(failed.sharedSearchClient).toBeNull();
  expect(failed.error).toBe('offline');
  mockGenerate.mockImplementation(async () => credentials());
  await jest.advanceTimersByTimeAsync(30_000);
  render();
  expect((await settle()).searchClient).toBeTruthy();
  expect(mockGenerate).toHaveBeenCalledTimes(3);
});

test('rejects an already expired response and refreshes token once for an unauthenticated callable', async () => {
  mockGenerate
    .mockRejectedValueOnce({ code: 'functions/unauthenticated' })
    .mockResolvedValueOnce({ ...credentials(), expiresAt: Date.now() - 1 });
  render();
  const state = await settle();
  expect(mockUser!.getIdToken).toHaveBeenCalledWith(true);
  expect(state.searchClient).toBeNull();
  expect(state.error).toContain('expired');
});

test.each(['automatic', 'focus', 'visibility'])(
  '%s renewal preserves the clients that own selector query/results and InstantSearch state',
  async (trigger) => {
    render();
    const initial = await settle();
    const originalClient = initial.sharedSearchClient;
    // Selectors reset on client identity changes. Retaining this reference keeps
    // their typed query/results and selection intact throughout key renewal.
    const { search } = originalClient;
    const request = { requests: [{ indexName: 'images', query: 'holy week' }] };
    let resolve!: (value: ReturnType<typeof credentials>) => void;
    mockGenerate.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    if (trigger === 'automatic') await stayActiveUntilRenewal();
    if (trigger === 'focus' || trigger === 'visibility') {
      await jest.advanceTimersByTimeAsync(4 * 60_000);
      expect(mockGenerate).toHaveBeenCalledTimes(1);
    }
    if (trigger === 'focus') window.dispatchEvent(new Event('focus'));
    if (trigger === 'visibility') document.dispatchEvent(new Event('visibilitychange'));
    render();
    expect(render().sharedSearchClient).toBe(originalClient);
    expect(render().loading).toBe(false);
    expect(search(request)).toEqual({ key: 'shared-secured', request });
    resolve({ ...credentials(), apiKey: 'renewed-sermons', sharedApiKey: 'renewed-shared' });
    const renewed = await settle();
    expect(renewed.sharedSearchClient).toBe(originalClient);
    expect(renewed.searchClient).toBe(initial.searchClient);
    // Even a destructured method resolves the current key and binds its SDK client.
    expect(search(request)).toEqual({ key: 'renewed-shared', request });
  }
);

test('retained credentials expire while renewal is still pending', async () => {
  render();
  expect((await settle()).sharedSearchClient).toBeTruthy();
  mockGenerate.mockImplementationOnce(() => new Promise(() => {}));
  await stayActiveUntilRenewal();
  render();
  expect(render().sharedSearchClient).toBeTruthy();
  await jest.advanceTimersByTimeAsync(60_000);
  expect(render().sharedSearchClient).toBeNull();
});

test('no client is provisioned without a consumer, and the last unmount stops renewals', async () => {
  unsubscribe();
  render();
  expect(mockGenerate).not.toHaveBeenCalled();
  const release = render().subscribe();
  render();
  await settle();
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  release();
  render();
  await stayActiveUntilRenewal();
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

test('idle tabs expire without polling, then resume once on the next interaction', async () => {
  render();
  await settle();
  await jest.advanceTimersByTimeAsync(30 * 60_000);
  expect(render().searchClient).toBeNull();
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  window.dispatchEvent(new Event('pointerdown'));
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect((await settle()).searchClient).toBeTruthy();
  expect(mockGenerate).toHaveBeenCalledTimes(2);
  window.dispatchEvent(new Event('focus'));
  expect(mockGenerate).toHaveBeenCalledTimes(2);
});

test('explicit resume after idle expiry requests one fresh key and ignores repeat activations', async () => {
  render();
  await settle();
  await jest.advanceTimersByTimeAsync(6 * 60_000);
  const idle = render();
  expect(idle.searchClient).toBeNull();
  expect(idle.loading).toBe(false);
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  idle.resume();
  idle.resume();
  expect((await settle()).searchClient).toBeTruthy();
  expect(mockGenerate).toHaveBeenCalledTimes(2);
  unsubscribe();
  render();
  idle.resume();
  expect(mockGenerate).toHaveBeenCalledTimes(2);
});

test('background tabs defer their first fetch and all renewals until visible', async () => {
  Object.assign(document, { visibilityState: 'hidden' });
  render();
  await settle();
  expect(mockGenerate).not.toHaveBeenCalled();
  Object.assign(document, { visibilityState: 'visible' });
  document.dispatchEvent(new Event('visibilitychange'));
  expect((await settle()).sharedSearchClient).toBeTruthy();
  await jest.advanceTimersByTimeAsync(3 * 60_000);
  window.dispatchEvent(new Event('keydown'));
  Object.assign(document, { visibilityState: 'hidden' });
  await jest.advanceTimersByTimeAsync(2 * 60_000);
  expect(render().sharedSearchClient).toBeNull();
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

test('a Firebase token refresh for the same account does not start another search lookup', async () => {
  render();
  const original = await settle();
  mockUser = { ...mockUser! };
  render();
  expect((await settle()).sharedSearchClient).toBe(original.sharedSearchClient);
  expect(mockGenerate).toHaveBeenCalledTimes(1);
});

test('returning during the same session reuses authorization but rebuilds both search caches', async () => {
  render();
  const original = await settle();
  unsubscribe();
  render();
  expect((await settle()).searchClient).toBeNull();
  await jest.advanceTimersByTimeAsync(45_000);
  render().subscribe();
  render();
  const next = await settle();
  expect(next.searchClient).toBeTruthy();
  expect(next.searchClient).not.toBe(original.searchClient);
  expect(next.sharedSearchClient).not.toBe(original.sharedSearchClient);
  expect(mockGenerate).toHaveBeenCalledTimes(1);
  expect(mockVendor).toHaveBeenCalledTimes(4);
  await jest.advanceTimersByTimeAsync(180_000);
  window.dispatchEvent(new Event('keydown'));
  await jest.advanceTimersByTimeAsync(15_000);
  expect(mockGenerate).toHaveBeenCalledTimes(2);
});

test.each(['logout', 'switch', 'role', 'expiry', 'near renewal'])(
  'inactive authorization cannot survive %s',
  async (change) => {
    render();
    await settle();
    unsubscribe();
    render();
    const original = mockUser!;
    if (change === 'logout') {
      mockUser = undefined;
      render();
      mockUser = original;
    } else if (change === 'switch') mockUser = { ...original, uid: 'other' };
    else if (change === 'role') mockUser = { ...original, role: 'publisher', isAdmin: () => false };
    else await jest.advanceTimersByTimeAsync(change === 'expiry' ? 310_000 : 245_000);
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    render().subscribe();
    render();
    await settle();
    expect(mockGenerate).toHaveBeenCalledTimes(2);
  }
);

test('reports refused access, but not a network failure, so only a refusal hides loaded rows', async () => {
  // A failed request is not repeated for 30 seconds.
  const retry = async () => {
    await jest.advanceTimersByTimeAsync(30_000);
    render().resume();
  };
  mockGenerate.mockRejectedValue(Object.assign(new Error('offline'), { code: 'functions/unavailable' }));
  await settle();
  expect(render()).toMatchObject({ searchClient: null, accessDenied: false });
  mockGenerate.mockRejectedValue(Object.assign(new Error('refused'), { code: 'functions/permission-denied' }));
  await retry();
  await settle();
  expect(render()).toMatchObject({ searchClient: null, accessDenied: true });
  mockGenerate.mockResolvedValue(credentials());
  await retry();
  await settle();
  expect(render().accessDenied).toBe(false);
});

test('a failed request waits, unless a person retries or the connection returns', async () => {
  mockGenerate.mockRejectedValue(Object.assign(new Error('offline'), { code: 'functions/unavailable' }));
  await settle();
  const before = mockGenerate.mock.calls.length;
  render().resume();
  await settle();
  expect(mockGenerate).toHaveBeenCalledTimes(before);
  render().resume(true);
  await settle();
  expect(mockGenerate).toHaveBeenCalledTimes(before + 1);
  window.dispatchEvent(new Event('online'));
  await settle();
  expect(mockGenerate).toHaveBeenCalledTimes(before + 2);
  // A working key is not renewed early by either.
  mockGenerate.mockResolvedValue(credentials());
  render().resume(true);
  await settle();
  window.dispatchEvent(new Event('online'));
  render().resume(true);
  await settle();
  expect(mockGenerate).toHaveBeenCalledTimes(before + 3);
});
