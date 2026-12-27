import { beginVisit, catalogSource, milestone, phase } from './pageTiming';

const mockRecord = jest.fn();
const mockMonitor = { dataCollectionEnabled: false };
const mockInitialize = jest.fn(() => mockMonitor);
const mockReport = jest.fn();
jest.mock('firebase/performance', () => ({
  initializePerformance: () => mockInitialize(),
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
    })
  );
  expect(JSON.stringify(mockReport.mock.calls)).not.toMatch(/private|secret|upperroommedia/);
});
test('drops abandoned imports, detail pages, hidden tabs and production uploads', async () => {
  beginVisit('/');
  milestone('upload', 'form');
  beginVisit('/admin/sermons/private');
  milestone('sermons', 'ready');
  await new Promise((r) => setImmediate(r));
  beginVisit('/');
  Object.defineProperty(document, 'hidden', { value: true, configurable: true });
  milestone('upload', 'catalog');
  Object.defineProperty(document, 'hidden', { value: false });
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = 'urm-app';
  milestone('upload', 'publishing');
  await new Promise((r) => setImmediate(r));
  expect(mockReport).not.toHaveBeenCalled();
});
test('native logging is disabled again even if recording fails', () => {
  const { reportPageTiming } = jest.requireActual('./reportPageTiming');
  mockRecord.mockImplementationOnce(() => {
    expect(mockMonitor.dataCollectionEnabled).toBe(true);
    throw new Error('disabled');
  });
  expect(() =>
    reportPageTiming({ name: 'urm_login_ready', start: 100, duration: 5, metrics: {}, attributes: {} })
  ).toThrow('disabled');
  expect(mockMonitor.dataCollectionEnabled).toBe(false);
});
