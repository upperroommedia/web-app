import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  assertFails,
  initializeTestEnvironment,
  type RulesTestContext,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { imageVariantPath, imageVariantUrl, isPublicImagePath } from '@upperroom/shared/shared/imageVariants';

// These rules decide who can read artwork. The app must never lean on a
// bucket-wide allUsers grant, so read exactly as a signed-out browser does:
// through the Firebase endpoint, with no token.
const bucket = 'urm-app-images';
const host = (process.env.FIREBASE_STORAGE_EMULATOR_HOST ?? '127.0.0.1:19199').replace(/^https?:\/\//, '');
const variant = imageVariantPath('2b4cd964-68fa-4b79-bb02-8e85c0de3045', 1700000000000, 640);
const variantDirectory = variant.slice(0, variant.lastIndexOf('/') + 1);
const privatePaths = [
  'durable-image-sources/owner/request/source',
  'durable-upload-sources/owner/job/source',
  'speaker-request-images/request.png',
];
let environment: RulesTestEnvironment;

const anonymous = (path: string) =>
  fetch(imageVariantUrl(bucket, path).replace('https://firebasestorage.googleapis.com', 'http://' + host));
const storage = (context: RulesTestContext) => context.storage('gs://' + bucket);

beforeAll(async () => {
  const firestore = (process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:18081').split(':');
  const [storageHost, storagePort] = host.split(':');
  environment = await initializeTestEnvironment({
    projectId: process.env.GCLOUD_PROJECT ?? 'urm-app',
    firestore: {
      host: firestore[0],
      port: Number(firestore[1]),
      rules: readFileSync(resolve(__dirname, '../../../../firestore.rules'), 'utf8'),
    },
    storage: {
      host: storageHost,
      port: Number(storagePort),
      rules: readFileSync(resolve(__dirname, '../../../../storage.rules'), 'utf8'),
    },
  });
  await environment.clearFirestore();
  await environment.withSecurityRulesDisabled(async (context) => {
    for (const path of [variant, 'speaker-images/cover-wide.jpeg', ...privatePaths])
      await storage(context)
        .ref(path)
        .put(new Uint8Array([1, 2, 3]), { contentType: 'image/webp' });
  });
});
afterAll(async () => {
  await environment?.withSecurityRulesDisabled(async (context) => {
    for (const path of [variant, 'speaker-images/cover-wide.jpeg', ...privatePaths])
      await storage(context).ref(path).delete();
  });
  await environment?.cleanup();
});

test.each([variant, 'speaker-images/cover-wide.jpeg'])('rules alone let a signed-out browser read %s', async (path) => {
  const response = await anonymous(path);
  expect(response.status).toBe(200);
  expect((await response.arrayBuffer()).byteLength).toBe(3);
});

test.each(privatePaths)('rules keep %s private, so it can never be a variant source', async (path) => {
  expect((await anonymous(path)).status).toBe(403);
  expect(isPublicImagePath(path)).toBe(false);
});

test('no client can create, replace, relabel or delete a variant, even while legacy uploads are open', async () => {
  const clients = [
    environment.unauthenticatedContext(),
    ...['uploader', 'publisher', 'admin'].map((role) => environment.authenticatedContext(role, { role })),
  ];
  for (const client of clients) {
    const files = storage(client);
    const bytes = new Uint8Array([9]);
    await assertFails(
      files
        .ref(variantDirectory + '320.webp')
        .put(bytes, { contentType: 'image/webp' })
        .then()
    );
    await assertFails(files.ref(variant).put(bytes, { contentType: 'image/webp' }).then());
    await assertFails(files.ref(variant).updateMetadata({ cacheControl: 'no-store' }));
    await assertFails(files.ref(variant).delete());
  }
  expect((await anonymous(variant)).status).toBe(200);
});
