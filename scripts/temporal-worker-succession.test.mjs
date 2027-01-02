import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { followNewestKey, mediaLimits, prepare } from '../ops/temporal/request-workers/production.mjs';
import { releasePrograms } from './temporal-request-activation.mjs';
import { verifyRequestWorkers } from './temporal-release-request-services.mjs';
import { boundedService, checkSecretAccess, commands, createTransport, parseArguments, plansFromRunning, requireSameAccount, routerAccountOf, validateConfig } from './temporal-worker-succession.mjs';
import { A, B, createWorld, imageOf, plansFor, releaseId } from './tests/temporal-succession-fixture.mjs';

const operation = '11111111-1111-4111-8111-111111111111';
test('commands that change anything need --apply, and resumable ones need a named operation', () => {
  for (const [name, [writes]] of Object.entries(commands)) {
    const args = [name, '--config', 'c.json', '--operation', operation, '--build', B];
    if (writes) assert.throws(() => parseArguments(args), /--apply/, name);
    assert.equal(parseArguments([...args, '--apply']).command, name);
  }
  assert.throws(() => parseArguments(['begin', '--config', 'c', '--apply']), /reuse it to resume/);
  assert.throws(() => parseArguments(['retire', '--config', 'c', '--apply', '--operation', operation]), /--build/);
  assert.throws(() => parseArguments(['retire', '--config', 'c', '--build', B.slice(0, 12)]), /--apply|--build/);
  for (const bad of [['delete'], [], ['status'], ['status', '--config', 'a', '--config', 'b'], ['status', '--config'], ['status', '--force', 'x']])
    assert.throws(() => parseArguments(bad));
});
test('the configuration names one exact image, project and set of builds', () => {
  const good = { projectId: 'urm-app', releaseId, to: B, image: imageOf(B), anchors: { router: A, dispatcher: A }, trees: { [A]: '/a' }, secretVersions: {} };
  validateConfig(good);
  for (const change of [
    { projectId: 'other' },
    { to: B.slice(0, 12) },
    { image: imageOf(B).replace('urm-app', 'urm-app-staging') },
    { image: imageOf(B).replace(/@.*/, ':latest') },
    { anchors: { router: A } },
    { trees: { main: '/a' } },
    { secretVersions: undefined },
    { secretVersions: { FUNCTIONS_SENTRY_DSN: 'latest' } },
    { unknown: 1 },
  ])
    assert.throws(() => validateConfig({ ...good, ...change }), JSON.stringify(change));
  const { secretVersions, ...staging } = { ...good, projectId: 'urm-app-staging', image: good.image.replace('urm-app', 'urm-app-staging') };
  validateConfig(staging);
  validateConfig({ ...staging, secretVersions: { FUNCTIONS_SENTRY_DSN: '1' } });
  // Staging keeps the versions of its running services.
  assert.throws(() => validateConfig({ ...staging, secretVersions: { SUBSPLASH_EMAIL: '1' } }), /secretVersions/);
});
test('a command that creates a build runs only from the exact checkout of that build', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'succession-command-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const config = join(folder, 'c.json');
  const trees = { [A]: folder };
  writeFileSync(config, JSON.stringify({ projectId: 'urm-app-staging', releaseId, to: B, image: imageOf(B).replace('urm-app', 'urm-app-staging'), anchors: { router: A, dispatcher: A }, trees }));
  // Only git can be found, and no account: nothing here can reach a cloud service.
  const bin = join(folder, 'bin');
  mkdirSync(bin);
  symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git'));
  for (const command of Object.keys(commands).filter((name) => commands[name][1])) {
    const args = [command, '--config', config, ...(commands[command][0] ? ['--apply'] : []), ...(command === 'begin' ? ['--operation', operation] : [])];
    const { status, stderr } = spawnSync(process.execPath, [fileURLToPath(new URL('temporal-worker-succession.mjs', import.meta.url)), ...args], { encoding: 'utf8', env: { PATH: bin, HOME: folder } });
    assert.equal(status, 1);
    assert.match(stderr, /The source tree is not the commit of build b{40}/, command);
  }
});
test('a staging plan changes only the build of the service that is running', async () => {
  const world = await createWorld();
  // Give the running services the shape of staging.
  const name = (v) => JSON.parse(JSON.stringify(v).replaceAll('projects/urm-app/', 'projects/urm-app-staging/'));
  const api = async (url) => {
    const s = name(world.services.get(url.split('/').at(-1)));
    s.labels = { purpose: 'staging-request-worker', 'urm-role': 'x' };
    s.ingress = 'INGRESS_TRAFFIC_ALL';
    s.template.containers[0].env.push({ name: 'STAGING_PROVIDER_MODE', value: 'sandbox' });
    // Staging started with more room than it needs.
    for (const v of s.template.volumes) if (v.name === 'scratch') v.emptyDir.sizeLimit = '100Gi';
    for (const e of s.template.containers[0].env) if (/^TEMPORAL_MEDIA_.*_BYTES$/.test(e.name)) e.value = '21474836480';
    return s;
  };
  const image = imageOf(B).replace('urm-app', 'urm-app-staging');
  const plans = await plansFromRunning({ api, projectId: 'urm-app-staging', releaseId, source: 'program' })({ buildId: B, image, from: A });
  assert.equal(plans.length, 6);
  for (const { id, body } of plans) {
    const role = body.labels['urm-role'];
    assert.equal(id, 'urm-http-' + role + '-' + B.slice(0, 12));
    const before = (await api('x/urm-http-' + role + '-' + A.slice(0, 12))).template;
    const env = Object.fromEntries(body.template.containers[0].env.map((e) => [e.name, e.value]));
    assert.equal(env.TEMPORAL_BUILD_ID, B);
    assert.equal(env.REQUEST_ENABLED, 'false');
    assert.equal(body.template.serviceAccount, before.serviceAccount);
    const volumes = followNewestKey(before).volumes;
    if (role === 'media') {
      volumes.find((v) => v.name === 'scratch').emptyDir.sizeLimit = '10Gi';
      for (const [limit, value] of Object.entries(mediaLimits)) assert.equal(env[limit], value);
    }
    assert.deepEqual(body.template.volumes, volumes);
    assert.deepEqual(body.template.containers[0].resources, before.containers[0].resources);
    assert.equal(body.template.containers[0].env.length, before.containers[0].env.length);
  }
  // Failure reporting is added to what runs, also over an earlier pin, and changes nothing else.
  const reporting = (version) => ({ name: 'TEMPORAL_SENTRY_DSN', valueSource: { secretKeyRef: { secret: 'FUNCTIONS_SENTRY_DSN', version } } });
  const older = async (url) => {
    const s = await api(url);
    s.template.containers[0].env.unshift(reporting('1'));
    return s;
  };
  for (const source of [api, older]) {
    const reported = await plansFromRunning({ api: source, projectId: 'urm-app-staging', releaseId, secretVersions: { FUNCTIONS_SENTRY_DSN: '2' }, source: 'program' })({ buildId: B, image, from: A });
    const expected = structuredClone(plans);
    for (const { body } of expected) body.template.containers[0].env.push(reporting('2'));
    assert.deepEqual(reported, expected);
  }
  await assert.rejects(plansFromRunning({ api, projectId: 'urm-app-staging', releaseId, source: 'p' })({ buildId: B, image, from: A.replace(/.$/, 'b') }), /another build/);
});
test('secrets that the new workers cannot read are found before anything starts, and never granted', async () => {
  const plans = await plansFor({ buildId: B, image: imageOf(B) });
  const everyone = plans.map((p) => 'serviceAccount:' + p.body.template.serviceAccount);
  const media = 'serviceAccount:' + plans.find((p) => p.body.labels['urm-role'] === 'media').body.template.serviceAccount;
  const accessor = 'roles/secretmanager.secretAccessor';
  const calls = [];
  const access = (change = {}) => {
    const api = async (url, method) => {
      calls.push([url, method]);
      const [, secret, version] = /^https:..secretmanager.googleapis.com.v1.projects.urm-app.secrets.([\w-]+)(?:.versions.(\d+|latest)|:getIamPolicy)$/.exec(url);
      const changed = secret === 'FUNCTIONS_SENTRY_DSN' ? change : {};
      if (!version) return { bindings: changed.bindings ?? [{ role: accessor, members: everyone }] };
      if (changed.state === 404) throw Object.assign(new Error('404'), { status: 404 });
      return { state: changed.state ?? 'ENABLED' };
    };
    return checkSecretAccess({ api, projectId: 'urm-app', plans });
  };
  const secrets = await access();
  assert(['FUNCTIONS_SENTRY_DSN', 'TEMPORAL_WORKER_API_KEY', 'TEMPORAL_EMAIL_EGRESS_DESCRIPTOR', 'SUBSPLASH_EMAIL'].every((s) => secrets.includes(s)));
  const refused = (change, ...expected) =>
    assert.rejects(access(change), (e) => {
      assert.equal(e.code, 'SECRET_ACCESS_MISSING');
      assert.deepEqual(e.message.split('\n').slice(1), expected);
      return true;
    });
  const grant = (member) => 'gcloud secrets add-iam-policy-binding FUNCTIONS_SENTRY_DSN --project=urm-app --member=' + member + ' --role=' + accessor;
  await refused({ bindings: [{ role: accessor, members: everyone.filter((m) => m !== media) }] }, grant(media));
  // Another role or a conditional grant is not enough.
  for (const binding of [{ role: 'roles/secretmanager.viewer', members: everyone }, { role: accessor, members: everyone, condition: { title: 'soon' } }])
    await refused({ bindings: [binding] }, ...[...everyone].sort().map(grant));
  await refused({ state: 'DISABLED' }, 'Version 1 of FUNCTIONS_SENTRY_DSN is DISABLED');
  await refused({ state: 404 }, 'Version 1 of FUNCTIONS_SENTRY_DSN is MISSING');
  // Only reads, and never of a value.
  for (const [url, method] of calls) assert(method === undefined && !url.includes(':access'));
});
test('both sign-ins must be one account, and production knows the account of its router', () => {
  requireSameAccount({ adcAndGcloudAccountMatch: true });
  for (const operator of [{ adcAndGcloudAccountMatch: false }, {}, undefined]) assert.throws(() => requireSameAccount(operator), /with the same account/);
  const accounts = { router: { email: 'router@urm-app' } };
  const router = (serviceAccount) => ({ template: { serviceAccount } });
  assert.equal(routerAccountOf({ projectId: 'urm-app', router: router('router@urm-app'), accounts }), 'router@urm-app');
  assert.throws(() => routerAccountOf({ projectId: 'urm-app', router: router('other@urm-app'), accounts }), /another account/);
  assert.equal(routerAccountOf({ projectId: 'urm-app-staging', router: router('tr@urm-app-staging'), accounts }), 'tr@urm-app-staging');
});
test('a service must refuse strangers and pass its own check', async () => {
  const calls = [];
  const transport = (answers) =>
    createTransport({
      identityToken: () => 'token',
      request: async (url, { headers }) => {
        calls.push([url, Boolean(headers.Authorization)]);
        return { status: answers[headers.Authorization ? 1 : 0] };
      },
    });
  await transport([403, 204]).probe('https://s');
  assert.deepEqual(calls, [['https://s/check', false], ['https://s/check', true]]);
  await assert.rejects(transport([204, 204]).probe('https://s'), /without authentication/);
  await assert.rejects(transport([403, 503]).probe('https://s'), /own check/);
  await assert.rejects(transport([403, 503]).wake('https://s'), /did not finish/);
});
test('every Temporal call has a deadline shorter than the rollback wait', async () => {
  const seen = [];
  const connection = {
    workflowService: { ping: async (v) => v },
    withDeadline: (at, fn) => (seen.push(at - Date.now()), fn()),
  };
  assert.equal(await boundedService(connection).ping('x'), 'x');
  assert(seen[0] > 0 && seen[0] <= 20_000);
});
test('a release is compared with the programs of its own commit, not of this checkout', async () => {
  const asked = [];
  const programs = releasePrograms(A, (path) => (asked.push(path), 'original ' + path));
  assert.deepEqual(asked, ['ops/temporal/request-workers/service.cjs', 'ops/temporal/request-workers/router.cjs']);
  assert.throws(() => releasePrograms('main', () => ''));
  const world = await createWorld();
  assert(world);
  const { default: accounts } = await import('../ops/temporal/request-workers/production-identities.json', { with: { type: 'json' } });
  const secrets = new Proxy({}, { get: () => '1' });
  const plans = prepare({ accounts, versions: secrets, releaseId, buildId: A, image: imageOf(A), programs });
  for (const { body } of plans.workers) assert.equal(body.template.containers[0].args[1], programs.service);
  const targets = Object.fromEntries(plans.workers.map((w) => [w.body.labels['urm-role'], 'https://' + w.id + '-x-uc.a.run.app']));
  assert.equal(plans.router(targets).body.template.containers[0].args[1], programs.router);
  // A new build never inherits them: its workers must run this checkout's program.
  const [first] = await plansFor({ buildId: B, image: imageOf(B) });
  assert.notEqual(first.body.template.containers[0].args[1], programs.service);
  assert.equal(typeof verifyRequestWorkers, 'function');
});
