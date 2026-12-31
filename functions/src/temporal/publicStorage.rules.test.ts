import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  initializeTestEnvironment,
  assertFails,
  assertSucceeds,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';

const PUBLIC = [
  'app-images/logo.png',
  'bundles/durable/list/job/file.bin',
  'image-variants/v1/image/1/640.webp',
  'intro-outro-sermons/sermon',
  'intros/default_intro.mp3',
  'outros/default_outro.mp3',
  'processed-sermons/sermon',
  'sermons/sermon',
  'speaker-images/cover.png',
  'speakers/portrait.png',
  'workflow-audio/sermon/request/final.mp3',
];
const PRIVATE = [
  '_ops/report.json',
  'browser-fallback/profile/storage-state.json',
  'firestore-imports/export',
  'firestore-migrations/export',
  'temporal-diagnostics/report.json',
  'transcripts/sermon.json',
  'audio-files/test.mp3',
  'a-folder-added-later/file',
  'file-at-the-top.json',
];
let environment: RulesTestEnvironment;

beforeAll(async () => {
  const storage = (process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? '127.0.0.1:19199').split(':');
  environment = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT ?? 'urm-app',
    storage: {
      host: storage[0],
      port: Number(storage[1]),
      rules: readFileSync(resolve(__dirname, '../../../storage.rules'), 'utf8'),
    },
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    for (const path of [...PUBLIC, ...PRIVATE, 'speaker-request-images/request.png'])
      await context
        .storage()
        .ref(path)
        .put(new Uint8Array([1]));
  });
});
afterAll(async () => {
  await environment.clearStorage();
  await environment.cleanup();
});

const visitors = () => [
  environment.unauthenticatedContext().storage(),
  environment.authenticatedContext('admin', { role: 'admin' }).storage(),
];

it.each(PUBLIC)('%s opens by its exact path', async (path) => {
  for (const storage of visitors()) await assertSucceeds(storage.ref(path).getMetadata());
});

it.each(PRIVATE)('%s stays private', async (path) => {
  for (const storage of visitors()) {
    await assertFails(storage.ref(path).getMetadata());
    await assertFails(storage.ref(path).getDownloadURL());
  }
});

it.each([...new Set([...PUBLIC, ...PRIVATE, 'speaker-request-images/x'].map((path) => path.split('/')[0])), ''])(
  'nobody can list "%s"',
  async (folder) => {
    for (const storage of visitors()) await assertFails(storage.ref(folder).listAll());
  }
);
