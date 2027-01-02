#!/usr/bin/env node
// Operator command for scripts/temporal-succession.mjs. Procedure and expected
// output: ops/temporal/request-workers/README.md, "Replace the workers of a live release".
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { followNewestKey, mediaLimits, prepare as productionPlans, reporting, scratchDisk } from '../ops/temporal/request-workers/production.mjs';
import { createSuccession, roles } from './temporal-succession.mjs';
import { assertAcceptedUsed, checkWorkerContract, verifyTree } from './temporal-worker-contract.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const program = (name) => readFileSync(resolve(root, 'ops/temporal/request-workers/' + name + '.cjs'), 'utf8');
const BUILD = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const area = (projectId) => 'https://run.googleapis.com/v2/projects/' + projectId + '/locations/us-central1/services/';
const databases = {
  'urm-app': 'https://urm-app-default-rtdb.firebaseio.com',
  'urm-app-staging': 'https://urm-app-staging-default-rtdb.firebaseio.com',
};
export const commands = {
  // name: [needs --apply, must run from the new build's commit]
  check: [false, true],
  begin: [true, true],
  prepare: [true, true],
  register: [true, true],
  switch: [true, true],
  status: [false, false],
  assess: [false, false],
  'plan-rollback': [false, false],
  rollback: [true, false],
  abandon: [true, false],
  retire: [true, false],
};

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if (!Object.hasOwn(commands, command)) throw new Error('Usage: temporal-worker-succession.mjs ' + Object.keys(commands).join('|') + ' --config <file> [--apply]');
  const options = { command, apply: false };
  const names = { '--config': 'config', '--operation': 'operationId', '--build': 'build', '--acknowledge-waiting': 'acknowledged' };
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--apply') options.apply = true;
    else {
      const name = names[rest[i]];
      const value = rest[++i];
      if (!name || options[name] !== undefined || !value || value.startsWith('--')) throw new Error('Unknown, repeated or empty option ' + rest[i - 1]);
      options[name] = value;
    }
  }
  if (!options.config) throw new Error('--config is required');
  if (commands[command][0] && !options.apply) throw new Error('This command changes the running system; add --apply');
  if (['rollback', 'plan-rollback', 'assess', 'retire'].includes(command) && !BUILD.test(options.build ?? '')) throw new Error('--build <full commit> is required');
  // Named by the operator, so that a retry after a crash resumes the same operation.
  if (['begin', 'rollback', 'retire'].includes(command) && !UUID.test(options.operationId ?? ''))
    throw new Error('--operation <uuid> is required; reuse it to resume. A new one: ' + randomUUID());
  return options;
}

export function validateConfig(config) {
  const keys = ['projectId', 'releaseId', 'to', 'image', 'anchors', 'trees', 'accepted', 'secretVersions'];
  for (const key of Object.keys(config)) if (!keys.includes(key)) throw new Error('Unknown configuration field ' + key);
  assert(Object.hasOwn(databases, config.projectId), 'projectId');
  assert.match(config.releaseId, UUID);
  assert.match(config.to, BUILD);
  assert.match(config.image, new RegExp('^us-central1-docker[.]pkg[.]dev/' + config.projectId + '/urm-temporal/worker@sha256:[a-f0-9]{64}$'));
  assert.deepEqual(Object.keys(config.anchors).sort(), ['dispatcher', 'router']);
  for (const id of [...Object.values(config.anchors), ...Object.keys(config.trees)]) assert.match(id, BUILD);
  assert(Array.isArray(config.accepted ?? []));
  if (config.projectId === 'urm-app') assert(config.secretVersions, 'secretVersions');
  // Staging keeps the secrets of its running services. Only failure reporting can be added.
  else for (const name of Object.keys(config.secretVersions ?? {})) assert(Object.values(reporting).includes(name), 'secretVersions');
  for (const version of Object.values(config.secretVersions ?? {})) assert.match(version, /^[1-9][0-9]*$/, 'secretVersions');
  return config;
}

/** Staging was assembled in steps, so a new build starts from the one that is running:
 * the same accounts, limits and secret versions, with only the build replaced, the
 * audio limits and scratch disk that production has, and failure reporting added when
 * the configuration pins its secret. */
export function plansFromRunning({ api, projectId, releaseId, secretVersions = {}, source = program('service') }) {
  return ({ buildId, image, from }) =>
    Promise.all(
      roles.map(async (role) => {
        const live = await api(area(projectId) + 'urm-http-' + role + '-' + from.slice(0, 12));
        const template = JSON.parse(JSON.stringify(live.template));
        for (const key of ['revision', 'client', 'clientVersion']) delete template[key];
        followNewestKey(template);
        const [c] = template.containers;
        const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
        assert.equal(env.TEMPORAL_BUILD_ID, from, 'The running ' + role + ' service has another build');
        c.image = image;
        c.command = ['node'];
        c.args = ['-e', source];
        const media = role === 'media';
        if (media) {
          assert.equal(template.volumes.filter((v) => v.name === scratchDisk.name).length, 1, 'scratch');
          template.volumes = template.volumes.map((v) => (v.name === scratchDisk.name ? structuredClone(scratchDisk) : v));
        }
        const values = { TEMPORAL_BUILD_ID: buildId, TEMPORAL_WORKER_IMAGE: image, REQUEST_RELEASE_ID: releaseId, REQUEST_ENABLED: 'false', ...(media ? mediaLimits : {}) };
        c.env = c.env.map((e) => (Object.hasOwn(values, e.name) ? { name: e.name, value: values[e.name] } : e));
        for (const name of Object.keys(values)) assert.equal(c.env.filter((e) => e.name === name).length, 1, name);
        for (const [name, secret] of Object.entries(reporting)) {
          if (!secretVersions[secret]) continue;
          c.env = c.env.filter((e) => e.name !== name);
          c.env.push({ name, valueSource: { secretKeyRef: { secret, version: secretVersions[secret] } } });
        }
        return {
          id: 'urm-http-' + role + '-' + buildId.slice(0, 12),
          body: {
            labels: { purpose: live.labels.purpose, 'urm-role': role },
            ingress: live.ingress,
            scaling: { minInstanceCount: 0, maxInstanceCount: 1 },
            template,
          },
        };
      })
    );
}
/** Firestore is written with one sign-in and Cloud Run with the other. */
export function requireSameAccount(operator) {
  assert(operator?.adcAndGcloudAccountMatch === true, 'Sign in to gcloud and its application default credentials with the same account');
}
/** This account may wake every worker, so production names the one that must run the router. */
export function routerAccountOf({ projectId, router, accounts }) {
  const account = router.template.serviceAccount;
  if (projectId === 'urm-app') assert.equal(account, accounts.router.email, 'The router runs as another account');
  return account;
}
/** Cloud Run starts no instance of a service whose account cannot read one of its
 * secrets. Find that before anything is recorded. This reads access, never a value,
 * and grants nothing: the operator decides on the commands it prints. */
export async function checkSecretAccess({ api, projectId, plans }) {
  const readers = new Map();
  for (const { body } of plans) {
    const { containers: [c], volumes = [], serviceAccount } = body.template;
    const used = [
      ...c.env.flatMap((e) => (e.valueSource?.secretKeyRef ? [[e.valueSource.secretKeyRef.secret, e.valueSource.secretKeyRef.version]] : [])),
      ...volumes.flatMap((v) => (v.secret?.items ?? []).map((i) => [v.secret.secret, i.version])),
    ];
    for (const [name, version] of used) {
      const secret = name.split('/').at(-1);
      const entry = readers.get(secret) ?? { versions: new Set(), members: new Set() };
      entry.versions.add(version);
      entry.members.add('serviceAccount:' + serviceAccount);
      readers.set(secret, entry);
    }
  }
  const problems = [];
  for (const [secret, { versions, members }] of [...readers].sort(([a], [b]) => a.localeCompare(b))) {
    const url = 'https://secretmanager.googleapis.com/v1/projects/' + projectId + '/secrets/' + secret;
    for (const version of versions) {
      const state = await api(url + '/versions/' + version).then((v) => v.state, (e) => { if (e.status !== 404) throw e; return 'MISSING'; });
      if (state !== 'ENABLED') problems.push('Version ' + version + ' of ' + secret + ' is ' + state);
    }
    const policy = await api(url + ':getIamPolicy').catch((e) => { if (e.status !== 404) throw e; return {}; });
    const granted = new Set((policy.bindings ?? []).filter((b) => b.role === 'roles/secretmanager.secretAccessor' && !b.condition).flatMap((b) => b.members));
    for (const member of [...members].sort())
      if (!granted.has(member))
        problems.push('gcloud secrets add-iam-policy-binding ' + secret + ' --project=' + projectId + ' --member=' + member + ' --role=roles/secretmanager.secretAccessor');
  }
  if (problems.length) throw Object.assign(new Error('The new workers could not start. Needed first:\n' + problems.join('\n')), { code: 'SECRET_ACCESS_MISSING' });
  return [...readers.keys()].sort();
}
/** No Temporal call outlives the time that a rollback waits for one. */
export function boundedService(connection, timeout = 20_000) {
  return new Proxy(connection.workflowService, {
    get: (target, name) =>
      typeof target[name] === 'function' ? (request) => connection.withDeadline(Date.now() + timeout, () => target[name](request)) : target[name],
  });
}
export const operatorIdentityToken = () =>
  execFileSync('gcloud', ['auth', 'print-identity-token'], { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export function createTransport({ identityToken, request = fetch }) {
  const post = async (url, authenticated, timeout) => {
    const response = await request(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      headers: authenticated ? { Authorization: 'Bearer ' + identityToken() } : {},
    });
    await response.body?.cancel();
    return response.status;
  };
  return {
    async probe(uri) {
      assert.equal(await post(uri + '/check', false, 90_000), 403, 'The service answered without authentication');
      assert.equal(await post(uri + '/check', true, 180_000), 204, 'The service did not pass its own check');
    },
    async reconcile(uri) {
      // An unreachable router and a failing one mean the same: work may wait unseen.
      return post(uri + '/reconcile', true, 60_000).catch(() => 0);
    },
    async wake(uri) {
      assert.equal(await post(uri + '/wake', true, 300_000), 204, 'The service did not finish its wake');
    },
  };
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  const config = validateConfig(JSON.parse(readFileSync(options.config, 'utf8')));
  const { projectId, releaseId, to } = config;
  if (commands[options.command][1]) verifyTree(root, to);
  // The YouTube computer keeps the release's first build for as long as the release lives.
  const contracts = (from, first) => {
    const receipts = [...new Set([...from, first])].map((build) => {
      assert(config.trees[build], 'The configuration names no source tree for the running build ' + build);
      return checkWorkerContract({ from: build, to, fromRoot: resolve(config.trees[build]), toRoot: root, accepted: config.accepted, messagesOnly: !from.includes(build) });
    });
    assertAcceptedUsed(config.accepted ?? [], receipts);
    return receipts;
  };

  const { firebaseAdmin } = await import('./temporal-release-lib.mjs');
  const { prepareLocalReleaseADC, verifyReleaseOperator } = await import('./temporal-release-runtime.mjs');
  const { createReleaseApi } = await import('./temporal-release-api.mjs');
  const require = createRequire(resolve(root, 'apps/temporal-worker/package.json'));
  const { Connection } = require('@temporalio/client');
  const gcloud = (...args) => execFileSync('gcloud', args, { encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const adc = prepareLocalReleaseADC(root, projectId);
  let connection, resources, succession;
  try {
    resources = firebaseAdmin(projectId, databases[projectId]);
    assert.equal(resources.credential, adc.credential);
    requireSameAccount(await verifyReleaseOperator({ runtimeRoot: root }, resources.credential));
    const api = createReleaseApi({ getAccessToken: async () => (await resources.credential.getAccessToken()).access_token });
    const apiKey = gcloud('secrets', 'versions', 'access', 'latest', '--secret=TEMPORAL_OPERATOR_API_KEY', '--project=' + projectId);
    const namespace = projectId + '.qwejt';
    connection = await Connection.connect({
      address: 'us-central1.gcp.api.temporal.io:7233',
      tls: true,
      apiKey,
      metadata: { 'temporal-namespace': namespace },
      interceptors: [],
      channelArgs: { 'grpc.enable_retries': 0 },
    });
    const accounts = JSON.parse(readFileSync(resolve(root, 'ops/temporal/request-workers/production-identities.json'), 'utf8'));
    const router = await api(area(projectId) + 'urm-http-router-' + config.anchors.router.slice(0, 12));
    const routerAccount = routerAccountOf({ projectId, router, accounts });
    const plansFor =
      projectId === 'urm-app'
        ? async ({ buildId, image }) => productionPlans({ buildId, image, releaseId, versions: config.secretVersions, accounts }).workers
        : plansFromRunning({ api, projectId, releaseId, secretVersions: config.secretVersions });
    const secretsFor = async (from) => checkSecretAccess({ api, projectId, plans: await plansFor({ buildId: to, image: config.image, from }) });
    succession = createSuccession({
      db: resources.firestore,
      projectId,
      releaseId,
      api,
      temporal: { namespace, service: boundedService(connection) },
      plansFor,
      routerAccount,
      routerProgram: program('router'),
      ...createTransport({ identityToken: operatorIdentityToken }),
      holder: randomUUID(),
      log: (line) => console.error(new Date().toISOString() + ' ' + line),
    });
    const firstBuild = async () => (await resources.firestore.doc('_control/temporalReleaseState').get()).get('compatibilityCommit');
    const show = (value) => console.log(JSON.stringify(value, null, 2));
    switch (options.command) {
      case 'check': {
        const fleet = await succession.readFleet();
        const seen = fleet ?? (await succession.observeFleet(config.anchors));
        await succession.requireTraffic(seen.anchors ?? config.anchors);
        const running = [seen.activeBuild, ...seen.draining];
        show({ running, target: to, contracts: contracts(running, await firstBuild()), secrets: await secretsFor(seen.activeBuild) });
        break;
      }
      case 'begin': {
        const fleet = await succession.readFleet();
        const seen = fleet ?? (await succession.observeFleet(config.anchors));
        if (fleet?.operation?.id !== options.operationId) await secretsFor(seen.activeBuild);
        show(
          await succession.begin({
            operationId: options.operationId,
            to,
            image: config.image,
            anchors: config.anchors,
            contracts: fleet?.operation?.id === options.operationId ? [] : contracts([seen.activeBuild, ...seen.draining], await firstBuild()),
          })
        );
        break;
      }
      case 'prepare':
      case 'register':
        show(await succession[options.command]());
        break;
      case 'switch':
        await succession.switchOver();
        break;
      case 'assess':
        // Any build, also one that this procedure never recorded.
        show(await succession.assess(options.build));
        break;
      case 'plan-rollback':
        show(await succession.planReturn(options.build));
        break;
      case 'rollback':
        await succession.rollback({ operationId: options.operationId, to: options.build, acknowledged: options.acknowledged });
        break;
      case 'abandon':
        await succession.abandon();
        break;
      case 'retire':
        await succession.retire({ operationId: options.operationId, build: options.build });
        break;
    }
    if (options.command === 'status' || commands[options.command][0]) show(await succession.status());
  } finally {
    if (commands[options.command][0]) await succession?.release().catch(() => {});
    await connection?.close();
    await resources?.close?.();
    adc.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error((error.code ? error.code + ' ' : '') + error.message);
    process.exitCode = 1;
  });
