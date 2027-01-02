import { eventName } from './usage';

const logEvent = jest.fn();
const sdk = {
  isSupported: jest.fn(async () => true),
  initializeAnalytics: jest.fn(() => 'analytics'),
  setDefaultEventParameters: jest.fn(),
  setUserProperties: jest.fn(),
  logEvent,
};
jest.mock('firebase/analytics', () => sdk);
jest.mock('../firebase/firebase', () => ({ __esModule: true, default: { options: { projectId: 'urm-app' } } }));

const settle = () => new Promise((done) => setTimeout(done, 20));
const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
const fresh = async (id: string): Promise<typeof import('./usage')> => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = id;
  Object.assign(globalThis, { window: { location: { origin: 'https://uploader.example' } } });
  jest.resetModules();
  return import('./usage');
};
beforeEach(() => jest.clearAllMocks());
afterAll(() => {
  process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID = project;
  delete (globalThis as { window?: unknown }).window;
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
