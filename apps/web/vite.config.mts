import { defineConfig, loadEnv, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { sentryVitePlugin } from '@sentry/vite-plugin';
import { appendFile, mkdir, rename } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

const web = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(web, '../..');

// Keep the existing Firebase config names across the browser and shared SDK.
// Only these public values may be compiled into the static assets.
const publicKeys = [
  'ALGOLIA_APP_ID',
  'ALGOLIA_SEARCH_ENABLED',
  'FIREBASE_API_KEY',
  'FIREBASE_APP_ID',
  'FIREBASE_AUTH_DOMAIN',
  'FIREBASE_DATABASE_URL',
  'FIREBASE_FUNCTIONS_REGION',
  'FIREBASE_FUNCTIONS_URL',
  'FIREBASE_IMAGES_BUCKET',
  'FIREBASE_MEASUREMENT_ID',
  'FIREBASE_MESSAGING_SENDER_ID',
  'FIREBASE_PROJECT_ID',
  'FIREBASE_STORAGE_BUCKET',
  'FIREBASE_DEMO_EMULATORS',
  'FIREBASE_AUTH_EMULATOR_PORT',
  'FIREBASE_FIRESTORE_EMULATOR_PORT',
  'FIREBASE_DATABASE_EMULATOR_PORT',
  'FIREBASE_STORAGE_EMULATOR_PORT',
  'FIREBASE_FUNCTIONS_EMULATOR_PORT',
  'SENTRY_DSN',
  'SENTRY_ENVIRONMENT',
  'SENTRY_RELEASE',
  'SENTRY_TRACES_SAMPLE_RATE',
  'SENTRY_REPLAYS_SESSION_SAMPLE_RATE',
  'SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE',
  'TRIMMER_DEBUG',
  'TRIMMER_DEBUG_API',
  'NODE_ENV',
].map((key) => 'NEXT_PUBLIC_' + key);

function devTools(): Plugin {
  return {
    name: 'urm-local-trimmer',
    configureServer(server) {
      server.middlewares.use('/api/debug/trimmer', async (req, res) => {
        if (req.method !== 'POST') return void res.writeHead(405, { Allow: 'POST' }).end();
        if (!req.headers['content-type']?.startsWith('application/json')) return void res.writeHead(415).end();
        try {
          let body = '';
          for await (const chunk of req.setEncoding('utf8')) {
            body += chunk;
            if (body.length > 65536) return void res.writeHead(413).end();
          }
          const line = JSON.stringify(JSON.parse(body));
          const dir = resolve(web, 'output/debug');
          await mkdir(dir, { recursive: true });
          await appendFile(resolve(dir, 'trimmer-debug.log'), line + '\n', { mode: 0o600 });
          res.writeHead(204).end();
        } catch {
          res.writeHead(400).end();
        }
      });
    },
  };
}

export default defineConfig(({ mode, command }) => {
  const env = { ...loadEnv(mode, root, 'NEXT_PUBLIC_'), ...loadEnv(mode, web, 'NEXT_PUBLIC_') };
  const target = mode === 'production' && !env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ? 'prod' : mode;
  const project = target === 'staging' ? 'urm-app-staging' : target === 'prod' ? 'urm-app' : undefined;
  if (project) {
    const config = parse(readFileSync(resolve(web, 'apphosting.' + target + '.yaml'), 'utf8'));
    for (const { variable, value } of config.env) {
      if (publicKeys.includes(variable) && value !== undefined) env[variable] = String(value);
    }
    if (env.NEXT_PUBLIC_FIREBASE_PROJECT_ID !== project || env.NEXT_PUBLIC_FIREBASE_DEMO_EMULATORS) {
      throw new Error('Invalid Firebase web build target');
    }
  }
  const token = process.env.SENTRY_AUTH_TOKEN;
  const sha = [
    'SENTRY_GIT_SHA',
    'GITHUB_SHA',
    'COMMIT_SHA',
    'SOURCE_VERSION',
    'GOOGLE_CLOUD_BUILD_SOURCE_VERSION',
    'FIREBASE_GIT_COMMIT_SHA',
  ]
    .map((key) => process.env[key]?.trim())
    .find((value) => value && /^[0-9a-f]{40}$/.test(value));
  const environment = env.NEXT_PUBLIC_SENTRY_ENVIRONMENT;
  const release =
    env.NEXT_PUBLIC_SENTRY_RELEASE ||
    process.env.SENTRY_RELEASE ||
    (sha && environment ? 'web-app@' + environment + '-' + sha : undefined);
  if (release) env.NEXT_PUBLIC_SENTRY_RELEASE = release;
  const upload = Boolean(token && release && command === 'build');
  const browserEnv = Object.fromEntries(
    publicKeys.filter((key) => env[key] !== undefined).map((key) => [key, env[key]])
  );
  const emulatorProject = env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'urm-app';
  return {
    plugins: [
      react(),
      devTools(),
      {
        name: 'private-build-manifest',
        apply: 'build',
        generateBundle(_options, bundle) {
          for (const item of Object.values(bundle)) {
            if (item.type !== 'chunk') continue;
            const serverModule = item.moduleIds.find((id) =>
              /\/(?:firebase-admin|firebase-functions|pages\/api|functions\/src)\//.test(id.replaceAll('\\', '/'))
            );
            if (serverModule) this.error('Server module imported by the browser: ' + serverModule);
          }
        },
        async writeBundle({ dir }) {
          if (!dir) throw new Error('Missing Vite output directory');
          // Hosting's local static server serves dotfiles even when deploy ignores them.
          const metadata = resolve(dir, '../output');
          await mkdir(metadata, { recursive: true });
          await rename(resolve(dir, '.vite/manifest.json'), resolve(metadata, 'vite-manifest.json'));
        },
      },
      upload &&
        sentryVitePlugin({
          org: 'upper-room-media',
          project: 'web-app',
          authToken: token,
          telemetry: false,
          release: { name: release, create: true, finalize: true },
          sourcemaps: { filesToDeleteAfterUpload: ['dist/**/*.map'] },
        }),
    ],
    envPrefix: [],
    define: {
      'process.env': JSON.stringify({ ...browserEnv, NODE_ENV: command === 'build' ? 'production' : 'development' }),
    },
    resolve: {
      alias: {
        '@': web,
        '@upperroom/shared': resolve(root, 'packages/shared'),
        '@upperroom/contracts': resolve(root, 'packages/contracts'),
      },
      extensions: ['.mjs', '.ts', '.tsx', '.js', '.jsx', '.json'],
      dedupe: ['react', 'react-dom', 'firebase'],
    },
    server: {
      port: 3000,
      strictPort: true,
      proxy: {
        '/api/admin/youtube-auth': {
          target: 'http://127.0.0.1:5001',
          rewrite: () => '/' + emulatorProject + '/us-central1/youtubeauthstatus',
        },
      },
    },
    build: { sourcemap: upload ? 'hidden' : false, target: 'es2022', manifest: true },
  };
});
