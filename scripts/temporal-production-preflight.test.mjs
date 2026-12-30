import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkProductionSnapshot, verifyMerge } from './temporal-production-preflight.mjs';
import { initializeRequestWorkerRoutes, moveRequestWorkerRoutes } from './temporal-release-request-services.mjs';
const base = 'b'.repeat(40),
  head = 'a'.repeat(40),
  tree = 'c'.repeat(40);
test('only a human same-repository staging merge of the approved tree starts preflight', () => {
  const repo = { id: 457572675 };
  const input = {
    actor: 8,
    head,
    base,
    tree,
    sourceTree: tree,
    parents: [base, tree],
    event: { repository: repo, forced: false, after: head, before: base, ref: 'refs/heads/main', sender: { id: 8 } },
    pr: {
      head: { ref: 'staging', sha: tree, repo },
      base: { ref: 'main', repo },
      merged: true,
      merge_commit_sha: head,
      merged_by: { id: 8, type: 'User' },
    },
  };
  verifyMerge(input);
  for (const change of [
    (x) => (x.pr.head.repo = { id: 1 }),
    (x) => (x.pr.merged = false),
    (x) => (x.pr.head.ref = 'other'),
    (x) => (x.event.forced = true),
    (x) => (x.event.before = head),
    (x) => (x.sourceTree = base),
    (x) => (x.parents = [base]),
    (x) => (x.parents = [tree, base]),
    (x) => (x.pr.head.sha = head),
    (x) => (x.actor = 7),
    (x) => (x.pr.merged_by.type = 'Bot'),
  ]) {
    const v = structuredClone(input);
    change(v);
    assert.throws(() => verifyMerge(v));
  }
});
test('legacy jobs cannot deploy from the migration push', () => {
  for (const name of ['main-selective-deploy', 'main-process-audio-deploy']) {
    const s = readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
    assert.match(
      s,
      /detect-changes:\n    #[^\n]*\n    if: github.event_name == 'workflow_dispatch' && github.ref == 'refs\/heads\/main' && vars.PRODUCTION_LEGACY_DEPLOY == 'enabled'/
    );
  }
});
test('initial production routing refuses unknown version state before any mutation', async () => {
  const bad = {
    namespace: 'urm-app.qwejt',
    operationId: randomUUID(),
    from: null,
    to: head,
    guard: async () => {},
    readAttempt: async () => {},
    service: {
      describeWorkerDeployment: async ({ deploymentName }) => ({
        workerDeploymentInfo: {
          name: deploymentName,
          routingConfig: { currentVersion: '__unversioned__' },
          versionSummaries: [],
        },
        conflictToken: Buffer.from('x'),
      }),
    },
  };
  await assert.rejects(initializeRequestWorkerRoutes(bad), /FIRST_DEPLOYMENT/);
  await assert.rejects(initializeRequestWorkerRoutes({ ...bad, from: base }));
  await assert.rejects(moveRequestWorkerRoutes({ ...bad, from: base }));
});
function fixture() {
  const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
  const project = 'projects/urm-app/locations/us-central1/services/';
  const pin = (id) => ({
    name: project + id,
    revision: project + id + '/revisions/' + id + '-001',
    uid: randomUUID(),
    revisionUid: randomUUID(),
    etag: 'e',
    iamEtag: 'p',
  });
  const platform = (env, id, build) => ({
    workerRoles: roles,
    workerHosting: 'cloud-run-request-services',
    schemaVersion: 1,
    environment: env,
    workerImage: 'us-central1-docker.pkg.dev/' + id + '/urm-temporal/worker@sha256:' + '1'.repeat(64),
    workerBuildId: build,
    releaseId: randomUUID(),
    connectionMode: 'temporal-cloud',
    cloudRegion: 'us-central1',
    cloudProvider: 'gcp',
    cloudAddress: 'us-central1.gcp.api.temporal.io:7233',
    cloudAccountId: 'qwejt',
    temporalNamespace: id + '.qwejt',
    firebaseProjectId: id,
    firebaseResources: {
      storageBucket: id + (env === 'production' ? '.appspot.com' : '.firebasestorage.app'),
      imagesBucket: id + '-images',
      databaseUrl: 'https://' + id + '-default-rtdb.firebaseio.com',
    },
  });
  const production = platform('production', 'urm-app', head),
    staging = platform('staging', 'urm-app-staging', base);
  production.workers = roles.map((role) => {
    const id = 'urm-http-' + role + '-' + head.slice(0, 12);
    return { ...pin(id), role, uri: 'https://' + id + '-xyz.a.run.app', planDigest: '0'.repeat(64) };
  });
  staging.workers = Object.fromEntries(
    roles.map((role) => [
      role,
      {
        revision: 'urm-http-' + role + '-' + base.slice(0, 12) + '-001',
        revisionUid: randomUUID(),
        queue: 'urm-' + role,
        account: role + '@urm-app-staging.iam.gserviceaccount.com',
        deploymentName: 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'staging',
      },
    ])
  );
  const router = pin('urm-http-router-' + head.slice(0, 12)),
    dispatcher = pin('urm-dispatch-' + head.slice(0, 20));
  const input = { production, staging, router, dispatcher, previousBuild: 'build-1' };
  const api = async (url) => {
    if (url.endsWith('/traffic'))
      return {
        etag: 'e',
        rolloutPolicy: { disabled: true, codebaseBranch: 'main' },
        current: {
          splits: [
            { build: 'projects/747878690617/locations/us-central1/backends/web-prod/builds/build-1', percent: 100 },
          ],
        },
      };
    if (url.includes('/rollouts?') || url.includes('/tasks?')) return {};
    if (url.includes('/queues/')) return { state: 'PAUSED' };
    if (url.endsWith(':getIamPolicy')) return { etag: 'p' };
    const v = [...production.workers, router, dispatcher].find((p) => url.endsWith(p.name) || url.endsWith(p.revision));
    const containers = [
      {
        image: production.workerImage,
        env: [
          v === dispatcher
            ? { name: 'TEMPORAL_DISPATCH_ADMISSION', value: 'disabled' }
            : { name: 'REQUEST_ENABLED', value: 'false' },
        ],
      },
    ];
    if (url.endsWith(v.revision)) return { uid: v.revisionUid, containers };
    return {
      uid: v.uid,
      etag: v.etag,
      generation: 1,
      observedGeneration: 1,
      latestReadyRevision: v.revision,
      latestCreatedRevision: v.revision,
      terminalCondition: { state: 'CONDITION_SUCCEEDED' },
      trafficStatuses: [{ percent: 100, revision: v.revision.split('/').at(-1) }],
      template: { containers },
    };
  };
  return { input, api };
}
test('the merge check rejects stale service snapshots before contacting Google', async () => {
  const { input, api } = fixture();
  const unexpected = () => assert.fail('unexpected remote read');
  await assert.rejects(checkProductionSnapshot(input, unexpected, ''), /match/);
  await assert.rejects(checkProductionSnapshot(input, unexpected, base), /Stale production/);
  await assert.rejects(checkProductionSnapshot(input, unexpected, head), /Stale staging/);
  input.staging.workerBuildId = head;
  for (const row of Object.values(input.staging.workers))
    row.revision = row.revision.replace(base.slice(0, 12), head.slice(0, 12));
  assert.equal((await checkProductionSnapshot(input, api, head)).build, head);
});
test('preflight checks all eight private services, nine queues and both ends of the freeze', async () => {
  const { input, api } = fixture();
  assert.equal((await checkProductionSnapshot(input, api)).services, 8);
  for (const [match, change] of [
    ['/traffic', (v) => (v.rolloutPolicy.disabled = false)],
    ['/rollouts?', (v) => (v.rollouts = [{ state: 'RUNNING' }])],
    ['/tasks?', (v) => (v.tasks = [{}])],
    [':getIamPolicy', (v) => (v.bindings = [{ members: ['allUsers'] }])],
    ['/revisions/', (v) => (v.uid = randomUUID())],
    ['/services/', (v) => (v.scaling = { minInstanceCount: 1 })],
  ]) {
    await assert.rejects(
      checkProductionSnapshot(input, async (url) => {
        const v = await api(url);
        if (url.includes(match)) change(v);
        return v;
      })
    );
  }
  input.staging.firebaseProjectId = 'urm-app';
  await assert.rejects(checkProductionSnapshot(input, api));
});
test('production ADC restricts GitHub federation to the exact runner token, provider and principal', async () => {
  const { productionFederation } = await import('./temporal-request-production.mjs');
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY_ID: '457572675',
    GITHUB_REPOSITORY_OWNER_ID: '99371882',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_EVENT_NAME: 'push',
    GITHUB_WORKFLOW_REF: 'upperroommedia/web-app/.github/workflows/production-cutover.yml@refs/heads/main',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://pipelines.actions.githubusercontent.com/test?api-version=2',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'fixture',
  };
  const url = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  const audience =
    '//iam.googleapis.com/projects/747878690617/locations/global/workloadIdentityPools/urm-production-release/providers/github';
  url.searchParams.set('audience', 'https:' + audience);
  const json = {
    type: 'external_account',
    audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    credential_source: {
      url: url.href,
      headers: { Authorization: 'Bearer fixture' },
      format: { type: 'json', subject_token_field_name: 'value' },
    },
    service_account_impersonation_url:
      'https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/urm-controlled-release@urm-app.iam.gserviceaccount.com:generateAccessToken',
  };
  assert(productionFederation('urm-app', json, env));
  for (const patch of [
    { audience: 'other' },
    { token_url: 'https://example.org' },
    { service_account_impersonation_url: 'other' },
    { credential_source: { ...json.credential_source, file: '/tmp/source' } },
  ])
    assert(!productionFederation('urm-app', { ...json, ...patch }, env));
  for (const change of [
    { GITHUB_REF: 'refs/heads/staging' },
    { ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'other' },
    { GITHUB_EVENT_NAME: 'pull_request' },
  ])
    assert(!productionFederation('urm-app', json, { ...env, ...change }));
  assert(!productionFederation('urm-app-staging', json, env));
});
