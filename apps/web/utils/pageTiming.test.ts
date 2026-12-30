import { beginVisit, catalogSource, milestone, phase } from './pageTiming';

const mockToken = jest.fn();
jest.mock('firebase/installations', () => ({ getInstallations: () => ({}), getToken: () => mockToken() }));
const mockRecord = jest.fn();
const mockMonitor = { dataCollectionEnabled: false };
const mockInitialize = jest.fn((..._args: unknown[]) => mockMonitor);
const mockReport = jest.fn();
jest.mock('firebase/performance', () => ({
  initializePerformance: (...args: unknown[]) => mockInitialize(...args),
  trace: () => ({ record: mockRecord }),
}));
jest.mock('../firebase/firebase', () => ({
  __esModule: true,
  default: { options: { projectId: 'urm-app-staging' } },
  isEmulatorMode: false,
}));
jest.mock('./reportPageTiming', () => ({ reportPageTiming: (...values: unknown[]) => mockReport(...values) }));

const env = process.env;
const descriptors = new Map(
  ['document', 'location'].map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)])
);
beforeEach(() => {
  jest.clearAllMocks();
  process.env = { ...env, NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'urm-app-staging' };
  Object.defineProperty(globalThis, 'location', {
    configurable: true,
    value: new URL('https://staging.uploader.upperroommedia.org/?q=secret&user=private'),
  });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: false } });
  jest.spyOn(console, 'debug').mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  process.env = env;
  for (const [name, descriptor] of descriptors) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
});

test('one bounded sample per milestone includes phase offsets, outcome and source without arbitrary strings', async () => {
  beginVisit('/', 10);
  phase('auth_restore');
  catalogSource('subtitles', 2);
  catalogSource('latest-list', 1);
  milestone('upload', 'catalog');
  milestone('upload', 'catalog');
  milestone('series', 'ready');
  await new Promise((r) => setImmediate(r));
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(mockReport).toHaveBeenCalledWith(
    expect.objectContaining({
      name: 'urm_upload_catalog',
      attributes: { navigation: 'document', outcome: 'content' },
      metrics: expect.objectContaining({
        entry_ms: 10,
        auth_restore_ms: expect.any(Number),
        category_source: 2,
        destination_source: 1,
      }),
    }),
    expect.any(Function)
  );
  expect(JSON.stringify(mockReport.mock.calls)).not.toMatch(/private|secret|upperroommedia/);
});
test('drops abandoned imports, detail pages, hidden tabs and unknown projects', async () => {
  beginVisit('/');
  milestone('upload', 'form');
  beginVisit('/admin/sermons/private');
  milestone('sermons', 'ready');
  await new Promise((r) => setImmediate(r));
  beginVisit('/');
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  milestone('upload', 'catalog');
  Object.defineProperty(document, 'hidden', { value: false });
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'unknown';
  milestone('upload', 'publishing');
  await new Promise((r) => setImmediate(r));
  expect(mockReport).not.toHaveBeenCalled();
});
test('cancelled installation registration and abandoned visits never start performance monitoring', async () => {
  const { reportPageTiming } = jest.requireActual('./reportPageTiming');
  const sample = { name: 'urm_login_ready', start: 100, duration: 5, metrics: {}, attributes: {} };
  mockToken.mockRejectedValueOnce(new TypeError('Load failed'));
  await reportPageTiming(sample, () => true);
  let active = true;
  const pending = reportPageTiming(sample, () => active);
  active = false;
  await pending;
  expect(mockToken).toHaveBeenCalledTimes(2);
  expect(mockInitialize).not.toHaveBeenCalled();
  expect(mockRecord).not.toHaveBeenCalled();
});
test('native logging is disabled again even if recording fails', async () => {
  const { reportPageTiming } = jest.requireActual('./reportPageTiming');
  mockRecord.mockImplementationOnce(() => {
    expect(mockMonitor.dataCollectionEnabled).toBe(true);
    throw new Error('disabled');
  });
  await expect(
    reportPageTiming({ name: 'urm_login_ready', start: 100, duration: 5, metrics: {}, attributes: {} }, () => true)
  ).rejects.toThrow('disabled');
  expect(mockMonitor.dataCollectionEnabled).toBe(false);
});

test('production submits bounded traces without staging console diagnostics', async () => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'urm-app';
  beginVisit('/');
  milestone('upload', 'form');
  await new Promise((r) => setImmediate(r));
  expect(mockReport).toHaveBeenCalledTimes(1);
  expect(mockReport.mock.calls[0][0].name).toBe('urm_upload_form');
  expect(JSON.stringify(mockReport.mock.calls)).not.toMatch(/secret|private|upperroommedia/);
  expect(console.debug).not.toHaveBeenCalled();
});

test('requires a matching production Firebase app and disables automatic resource tracing', async () => {
  const sample = { name: 'urm_login_ready', start: 100, duration: 5, metrics: {}, attributes: {} };
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'urm-app';
  await jest.isolateModulesAsync(async () => {
    const { reportPageTiming } = jest.requireActual('./reportPageTiming');
    const firebase = jest.requireMock('../firebase/firebase');
    await reportPageTiming(sample, () => true);
    expect(mockToken).not.toHaveBeenCalled();
    firebase.default.options.projectId = 'urm-app';
    firebase.isEmulatorMode = true;
    await reportPageTiming(sample, () => true);
    expect(mockToken).not.toHaveBeenCalled();
    firebase.isEmulatorMode = false;
    await reportPageTiming(sample, () => true);
    expect(mockInitialize).toHaveBeenCalledWith(expect.anything(), {
      instrumentationEnabled: false,
      dataCollectionEnabled: false,
    });
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockMonitor.dataCollectionEnabled).toBe(false);
  });
});

// SDK upgrades must retain URL redaction even when a navigation races remote config.
test('Firebase Performance emits only the origin in both browser SDK builds', () => {
  const { createRequire } = jest.requireActual('node:module');
  const { readFileSync } = jest.requireActual('node:fs');
  const { dirname, join } = jest.requireActual('node:path');
  const sdk = createRequire(require.resolve('firebase/performance'));
  const root = dirname(sdk.resolve('@firebase/performance/package.json'));
  for (const entry of ['dist/esm/index.esm.js', 'dist/index.cjs.js']) {
    const source = readFileSync(join(root, entry), 'utf8');
    expect(source.match(/page_url: .*/g)).toEqual(["page_url: window.location.origin + '/',"]);
  }
});
