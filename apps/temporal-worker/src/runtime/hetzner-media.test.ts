import { createRuntimeYouTubeRender } from './hetzner-media';
import type { Firestore } from 'firebase-admin/firestore';

const original = { ...process.env };
afterEach(() => {
  process.env = { ...original };
});
const setup = (projectId = 'urm-app-staging') =>
  createRuntimeYouTubeRender({
    projectId,
    bucket: {} as never,
    // Any attempt to reach a database before validating the binding must fail.
    firestore: new Proxy(
      {},
      {
        get() {
          throw Error('Unexpected database access');
        },
      }
    ) as Firestore,
    assertCurrent: async () => {
      throw Error('Unexpected admission');
    },
  });
test('ordinary workers never initialize remote authority or transport', () => {
  delete process.env.TEMPORAL_MEDIA_YOUTUBE_ACQUISITION;
  expect(setup()).toBeUndefined();
});
test.each([
  ['hetzner-v1', 'cloud-run', 'urm-app-staging'],
  ['hetzner-render-v1', 'cloud-run', 'urm-app-staging'],
  ['unknown', 'cloud-run', 'urm-app-staging'],
  ['hetzner-v1', 'traditional', 'urm-app-staging'],
  ['hetzner-v1', 'cloud-run', 'urm-app'],
])('invalid explicit binding is fenced before database access (%s/%s/%s)', (mode, hosting, project) => {
  delete process.env.TEMPORAL_MEDIA_YOUTUBE_RENDER_TARGET;
  process.env.TEMPORAL_MEDIA_YOUTUBE_ACQUISITION = mode;
  process.env.TEMPORAL_WORKER_HOSTING = hosting;
  expect(() => setup(project)).toThrow(expect.objectContaining({ type: 'YOUTUBE_ACQUISITION_BINDING_REQUIRED' }));
});
test('explicit binding without an authentic worker witness cannot prepare or send', async () => {
  process.env.TEMPORAL_MEDIA_YOUTUBE_ACQUISITION = 'hetzner-render-v1';
  process.env.TEMPORAL_MEDIA_YOUTUBE_RENDER_TARGET = 'moses';
  process.env.TEMPORAL_MEDIA_YOUTUBE_RENDER_RELEASE_ID = '98f75345-abcd-4e11-8ecd-123456789abc';
  process.env.TEMPORAL_BUILD_ID = 'a'.repeat(40);
  process.env.TEMPORAL_WORKER_HOSTING = 'cloud-run';
  const acquire = setup()!;
  await expect(acquire({} as never, new AbortController().signal)).rejects.toMatchObject({
    type: 'YOUTUBE_ACQUISITION_BINDING_REQUIRED',
  });
  const aborted = new AbortController();
  aborted.abort();
  await expect(acquire({} as never, aborted.signal)).rejects.toMatchObject({ name: 'AbortError' });
});
