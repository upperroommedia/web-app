'use strict';
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { resolve } = require('node:path');

const env = { NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'urm-app-staging', STAGING_PROVIDER_MODE: 'sandbox' };
function load(overrides) {
  return spawnSync(
    process.execPath,
    [
      '-e',
      `
    require('./dist/index.cjs');
    console.log(JSON.stringify(Object.keys(require.cache)));
  `,
    ],
    { cwd: __dirname, env: { ...env, ...overrides }, encoding: 'utf8', timeout: 10000 }
  );
}

test('startup needs only the bundle and Node built-ins until a request uses a datastore or throws', () => {
  const result = load({});
  assert.equal(result.status, 0, result.stderr.slice(-600));
  assert.deepEqual(JSON.parse(result.stdout), [resolve(__dirname, 'dist/index.cjs')]);
});

test('production, conflicting projects, emulator variables and non-sandbox bindings fail closed', () => {
  for (const config of [
    { FIREBASE_PROJECT_ID: 'urm-app' },
    { NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'urm-app' },
    { FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9100' },
    { STAGING_PROVIDER_MODE: 'live' },
    { FUNCTIONS_EMULATOR: 'true' },
  ])
    assert.notEqual(load(config).status, 0);
});

test('the generated rewrite is staging-only and preserves all existing routes and headers', () => {
  const original = require('../../firebase.web.json');
  const generated = JSON.parse(
    require('node:child_process').execFileSync(process.execPath, ['./hosting.cjs'], {
      cwd: __dirname,
      encoding: 'utf8',
    })
  );
  assert.deepEqual(generated.hosting.rewrites.shift(), {
    source: '/api/reads/**',
    run: { serviceId: 'web-reads', region: 'us-central1' },
  });
  assert.deepEqual(generated, original);
  assert.ok(!JSON.stringify(original).includes('web-reads'));
});
