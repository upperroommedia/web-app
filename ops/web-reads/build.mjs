import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const local = createRequire(import.meta.url);
const root = fileURLToPath(new URL('../../', import.meta.url));
await build({
  absWorkingDir: root,
  entryPoints: ['ops/web-reads/server.cjs'],
  outfile: 'ops/web-reads/dist/index.cjs',
  tsconfig: 'functions-core/tsconfig.json',
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  // Firebase Functions uses createRequire(import.meta.url) in its ESM build.
  define: { 'import.meta.url': '__filename' },
  minify: true,
  bundle: true,
  plugins: [
    {
      name: 'one-admin-sdk',
      setup(ctx) {
        // Keep error reporting and the Firestore transport off the Auth-only startup path.
        ctx.onResolve({ filter: /[/]handleError$/ }, ({ importer }) => {
          if (
            [
              'listUsers',
              'getUsersByIds',
              'roleRequests/listRoleRequests',
              'speakerRequests/listSpeakerRequests',
              'invites/listInvites',
            ].some((name) => importer === root + 'functions/src/' + name + '.ts')
          ) {
            return { path: local.resolve('./lazyError.ts') };
          }
        });
        ctx.onResolve({ filter: /^firebase-admin[/]firestore$/ }, ({ importer }) => {
          if (importer.endsWith('/shared/firebase/firebaseAdmin.ts'))
            return { path: local.resolve('./lazyFirestore.ts') };
        });
        ctx.onResolve({ filter: /^firebase-admin[/]/ }, ({ path }) => ({ path: local.resolve(path) }));
      },
    },
  ],
  external: ['@google-cloud/firestore', '@google-cloud/storage', '@sentry/node'],
});
