import type { Plugin, UserConfig } from 'vite';
import base from '../../vite.config.mts';

// A production build bound to the closed demo emulators.
Object.assign(process.env, {
  NEXT_PUBLIC_FIREBASE_DEMO_EMULATORS: 'true',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'demo-temporal-ci',
  NEXT_PUBLIC_FIREBASE_API_KEY: 'synthetic-public-browser-test-key',
  NEXT_PUBLIC_FIREBASE_APP_ID: '1:123456789:web:synthetic',
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'demo-temporal-ci.firebaseapp.com',
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: 'demo-temporal-ci.appspot.com',
  NEXT_PUBLIC_FIREBASE_IMAGES_BUCKET: 'demo-temporal-ci-images',
  NEXT_PUBLIC_FIREBASE_DATABASE_URL: 'http://127.0.0.1:19000?ns=demo-temporal-ci',
  NEXT_PUBLIC_FIREBASE_FUNCTIONS_REGION: 'us-central1',
  NEXT_PUBLIC_FIREBASE_FUNCTIONS_URL: 'http://127.0.0.1:5001/demo-temporal-ci/us-central1',
  NEXT_PUBLIC_FIREBASE_AUTH_EMULATOR_PORT: '9100',
  NEXT_PUBLIC_FIREBASE_FIRESTORE_EMULATOR_PORT: '18081',
  NEXT_PUBLIC_FIREBASE_DATABASE_EMULATOR_PORT: '19000',
  NEXT_PUBLIC_FIREBASE_STORAGE_EMULATOR_PORT: '19199',
  NEXT_PUBLIC_FIREBASE_FUNCTIONS_EMULATOR_PORT: '5001',
  NEXT_PUBLIC_ALGOLIA_APP_ID: 'continuity',
  NEXT_PUBLIC_ALGOLIA_SEARCH_ENABLED: 'true',
});

/** Emulator builds use a synchronous mock search client. That skips waiting for
 * the key and losing it, which are the moments under test. Use the shipped path. */
const shippedSearchClient = (): Plugin => ({
  name: 'continuity-shipped-search-client',
  enforce: 'pre',
  transform(code, id) {
    if (!id.endsWith('/context/search/AlgoliaSearchContext.tsx')) return;
    const next = code.replace(
      "import { isEmulatorMode } from '../../firebase/firebase';",
      'const isEmulatorMode = false;'
    );
    if (next === code) throw new Error('The search context no longer imports isEmulatorMode');
    return next;
  },
});

export default (env: { mode: string; command: 'build' | 'serve' }) => {
  const config = (base as unknown as (input: typeof env) => UserConfig)(env);
  return {
    ...config,
    plugins: [shippedSearchClient(), ...(config.plugins ?? [])],
    build: { ...config.build, outDir: '.tmp/continuity/dist', emptyOutDir: true },
  };
};
