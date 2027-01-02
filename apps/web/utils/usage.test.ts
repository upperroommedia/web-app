import { asksFirst, eventName } from './usage';

const logEvent = jest.fn();
const sdk = {
  isSupported: jest.fn(async () => true),
  initializeAnalytics: jest.fn(() => 'analytics'),
  setDefaultEventParameters: jest.fn(),
  setUserProperties: jest.fn(),
  setAnalyticsCollectionEnabled: jest.fn(),
  logEvent,
};
jest.mock('firebase/analytics', () => sdk);
jest.mock('../firebase/firebase', () => ({ __esModule: true, default: { options: { projectId: 'urm-app' } } }));

const settle = () => new Promise((done) => setTimeout(done, 20));
const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
const zone = (timeZone: string) =>
  jest.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({ timeZone } as never);
const fresh = async (id: string): Promise<typeof import('./usage')> => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = id;
  Object.assign(globalThis, {
    window: {
      location: { origin: 'https://uploader.example', hostname: 'uploader.example' },
      matchMedia: () => ({ matches: false }),
    },
    document: { cookie: '' },
  });
  jest.resetModules();
  return import('./usage');
};
beforeEach(() => {
  jest.clearAllMocks();
  zone('America/New_York');
});
afterAll(() => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = project;
  jest.restoreAllMocks();
  delete (globalThis as { window?: unknown }).window;
  delete (globalThis as { document?: unknown }).document;
});

test('names are valid for Google Analytics', () => {
  expect(eventName('sermon.publish')).toBe('sermon_publish');
  expect(eventName('upload_missing_bibleChapter')).toBe('upload_missing_bible_chapter');
  expect(eventName('a'.repeat(60))).toHaveLength(40);
});

test('pages and actions are reported by route, never by the address of a sermon', async () => {
  const usage = await fresh('urm-app');
  usage.trackPage('/admin/sermons/:sermonId');
  usage.track('sermon.publish');
  await settle();
  const at = {
    page_location: 'https://uploader.example/admin/sermons/:sermonId',
    page_title: '/admin/sermons/:sermonId',
    page_referrer: '',
  };
  expect(logEvent.mock.calls).toEqual([
    ['analytics', 'page_view', at],
    ['analytics', 'sermon_publish', at],
  ]);
  expect(sdk.setDefaultEventParameters).toHaveBeenCalledWith(at);
});

test('nothing is measured outside production, and a blocked script is harmless', async () => {
  (await fresh('urm-app-staging')).track('upload');
  await settle();
  expect(sdk.initializeAnalytics).not.toHaveBeenCalled();
  sdk.isSupported.mockRejectedValueOnce(new Error('blocked'));
  (await fresh('urm-app')).track('upload');
  await settle();
  expect(logEvent).not.toHaveBeenCalled();
});

test('people in and around Europe are asked first', () => {
  for (const place of ['Europe/London', 'Europe/Paris', 'Atlantic/Canary', 'Asia/Nicosia', '', 'UTC'])
    expect(asksFirst(place)).toBe(true);
  for (const place of ['America/Toronto', 'Africa/Cairo', 'Australia/Sydney']) expect(asksFirst(place)).toBe(false);
});

test('in Europe nothing loads until it is allowed, then the open page is counted', async () => {
  zone('Europe/London');
  const usage = await fresh('urm-app');
  usage.trackRole('uploader');
  usage.trackPage('/');
  usage.track('upload');
  await settle();
  expect(sdk.initializeAnalytics).not.toHaveBeenCalled();
  usage.chooseUsage('yes');
  await settle();
  expect(logEvent.mock.calls.map(([, name]) => name)).toEqual(['page_view']);
  expect(sdk.setUserProperties).toHaveBeenCalledWith('analytics', { role: 'uploader', installed: 'no' });
});

test('the login page is not measured before a choice, and the first page after it is', async () => {
  const usage = await fresh('urm-app');
  usage.trackPage('/login');
  await settle();
  expect(sdk.initializeAnalytics).not.toHaveBeenCalled();
  usage.trackPage('/admin/sermons');
  await settle();
  expect(logEvent.mock.calls.map(([, , at]) => at.page_title)).toEqual(['/admin/sermons']);
});

test('turning it off stops measurement straight away', async () => {
  const usage = await fresh('urm-app');
  usage.track('upload');
  await settle();
  usage.chooseUsage('no');
  usage.track('sermon.publish');
  await settle();
  expect(logEvent.mock.calls.map(([, name]) => name)).toEqual(['upload']);
  expect(sdk.setAnalyticsCollectionEnabled).toHaveBeenCalledWith('analytics', false);
});
