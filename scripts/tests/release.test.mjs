import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { commandsFor, deploy } from '../release-deploy.mjs';
import { functionsCommit, google, hostingCommit, recordedCommit, settleLock, workersCommit } from '../release-live.mjs';
import { deploymentOrder, parts, planParts, productionRefusals, releaseEnvironment, repository } from '../release-parts.mjs';
import { choose, promote, recordJob, summary, writeRecord } from '../release-promote.mjs';
import { record } from '../release-record.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const staging = releaseEnvironment('staging');
const production = releaseEnvironment('production');
const everywhere = (commit, changes = {}) =>
  Object.fromEntries(parts.map((p) => [p.id, p.id in changes ? changes[p.id] : { commit }]));
const actions = (plan, action = 'deploy') => plan.filter((p) => p.action === action).map((p) => p.id);
const allFunctions = ['functions-core', 'functions-media', 'functions-image', 'functions-integrations'];

/** A real repository with a remote, so diffs, ancestry and fetching behave as in a run. */
function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'release-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const cwd = join(base, 'work');
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.org', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(base, 'origin')]);
  execFileSync('git', ['init', '-q', '-b', 'main', cwd]);
  git('remote', 'add', 'origin', join(base, 'origin'));
  let n = 0;
  const merge = (subject, ...files) => {
    for (const file of files) {
      mkdirSync(dirname(join(cwd, file)), { recursive: true });
      writeFileSync(join(cwd, file), String(++n));
    }
    git('add', '.');
    git('commit', '-q', '--allow-empty', '-m', subject);
    git('push', '-q', 'origin', 'main');
    return git('rev-parse', 'HEAD');
  };
  return { cwd, git, merge, repo: repository(cwd) };
}
const releasable = (environment) => parts.map((p) => p.id).filter((id) => id !== 'workers' && (id !== 'search' || environment === production));
/** An environment whose parts change only when their deployment command succeeds. */
function running(environment, live, { fail = () => false } = {}) {
  const log = [];
  let commit;
  return {
    live, log,
    deploy: (f, target, options = {}) => {
      commit = target;
      f.git('checkout', '-q', '--detach', target);
      return deploy({
        environment, commit: target, repo: f.repo, clean: () => {}, log: () => {},
        read: async () => structuredClone(live),
        run: (command) => {
          // Only the last command of a part deploys it. The ones before prepare files.
          const text = command.join('\n');
          const id = releasable(environment).find((p) => commandsFor(p, environment, commit).at(-1).join('\n') === text);
          if (!id) return 0;
          log.push(id);
          if (fail(id)) return 1;
          live[id] = { commit };
          return 0;
        },
        ...options,
      });
    },
  };
}

/** The files of the real commits behind the incident of 2026-12-31. */
function incident(t) {
  const f = fixture(t);
  const c406 = f.merge('#406', 'apps/web/main.tsx', 'functions/src/index.ts', 'package.json', 'firestore.rules');
  const c407 = f.merge('#407', 'apps/process-audio/src/a.ts', 'function-kits/firestore-algolia-search/src/index.ts');
  const c408 = f.merge('#408', 'functions/src/temporal/publishing/repair.ts', 'packages/orchestration/src/provider-usage.ts');
  const c410 = f.merge('#410', 'apps/temporal-worker/src/a.ts', 'function-kits/firestore-algolia-search/src/direct.ts', 'docs/PRODUCTION_SETUP.md');
  const live = everywhere(c407, { web: { commit: c406 }, workers: { commit: c406 }, search: { commit: c406 } });
  return { ...f, c406, c407, c408, c410, live };
}

test('#408 and #410 merged 25 seconds apart: the web part of #408 reaches staging', async (t) => {
  const f = incident(t);
  // #410 alone changes nothing that staging deploys. Judged by its own push, web would be lost.
  assert.deepEqual(actions(planParts({ environment: staging, target: f.c410, live: everywhere(f.c408), repo: f.repo })), []);

  // The run for #408 starts after #410 was merged. It deploys #410, which contains it.
  const env = running(staging, f.live);
  const first = await env.deploy(f, f.c410);
  assert.equal(first.failure, undefined);
  assert.deepEqual(first.done, [...allFunctions, 'web']);
  assert.equal(first.live.web, f.c410);
  // The run for #410 finds nothing left to do, and still reports the same state.
  const second = await env.deploy(f, f.c410);
  assert.deepEqual([second.done, second.failure, second.live], [[], undefined, first.live]);
});

test('#408 and #410: whatever stopped the first run, the second one deploys the rest', async (t) => {
  for (const broken of ['functions-core', 'functions-image', 'web']) {
    const f = incident(t);
    let failing = true;
    const env = running(staging, f.live, { fail: (id) => failing && id === broken });
    const first = await env.deploy(f, f.c408);
    assert.match(first.failure, /failed\. Parts after it were not started/);
    assert.equal(env.live.web.commit, f.c406);
    failing = false;
    const second = await env.deploy(f, f.c410);
    assert.equal(second.failure, undefined);
    assert(second.done.includes(broken) && second.done.includes('web'));
    assert.deepEqual(actions(planParts({ environment: staging, target: f.c410, live: env.live, repo: f.repo })), []);
  }
});

test('the staging run picks the newest commit, and an overtaken run succeeds as superseded', (t) => {
  const workflow = parse(readFileSync(join(root, '.github/workflows/deploy-staging.yml'), 'utf8'));
  // GitHub keeps one run waiting and cancels it when a newer one arrives. A running one finishes.
  assert.deepEqual(workflow.concurrency, { group: 'deploy-staging', 'cancel-in-progress': false });
  assert.deepEqual(workflow.on.push, { branches: ['main'] }, 'no path filter may decide what is deployed');
  assert.equal(workflow.jobs.staging.with.commit, '${{ needs.target.outputs.commit }}');
  const cwd = mkdtempSync(join(tmpdir(), 'newest-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const older = 'a'.repeat(40), newest = 'b'.repeat(40);
  const start = (sha, ref = 'refs/heads/main') => {
    writeFileSync(join(cwd, 'out'), '');
    const r = spawnSync('bash', ['-c', `gh() { echo ${newest}; }\n` + workflow.jobs.target.steps[0].run], {
      cwd, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_REPOSITORY: 'o/r', GITHUB_OUTPUT: 'out' },
    });
    return { status: r.status, text: r.stdout, out: readFileSync(join(cwd, 'out'), 'utf8') };
  };
  const overtaken = start(older);
  assert.deepEqual([overtaken.status, overtaken.out], [0, `commit=${newest}\n`]);
  assert.match(overtaken.text, /::notice title=Superseded::aaaaaaaa .* deploys bbbbbbbb/);
  assert.doesNotMatch(start(newest).text, /Superseded/);
  assert.equal(start(newest, 'refs/heads/feature').status, 1);
});

test('a web deployment does not fail because main moved, but refuses other branches and changes', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, 'scripts'));
  cpSync(join(root, 'scripts/deploy-static-web.sh'), join(f.cwd, 'scripts/deploy-static-web.sh'));
  const older = f.merge('script');
  f.merge('newer', 'other');
  const bin = join(f.cwd, '.git/bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'curl'), '#!/bin/sh\necho 000\n');
  chmodSync(join(bin, 'curl'), 0o755);
  const run = () => spawnSync('bash', ['scripts/deploy-static-web.sh', 'staging'], { cwd: f.cwd, encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH } }).stderr;
  f.git('checkout', '-q', older);
  // The stub makes the next check fail, which shows that this one passed.
  assert.match(run(), /protected YouTube status function/);
  writeFileSync(join(f.cwd, 'untracked'), '');
  assert.match(run(), /clean checkout of a commit on origin\/main/);
  rmSync(join(f.cwd, 'untracked'));
  f.git('commit', '-q', '--allow-empty', '-m', 'not on main');
  assert.match(run(), /clean checkout of a commit on origin\/main/);
});

test('each path reaches exactly the parts that use it', (t) => {
  const f = fixture(t);
  const cases = [
    ['firebase.json', ['firestore', 'database', 'storage', ...allFunctions, 'kits']],
    ['.github/actions/setup-backend-deploy/action.yml', ['firestore', 'database', 'storage', ...allFunctions, 'kits']],
    ['firestore.indexes.json', ['firestore']],
    ['config/storage-cors/staging.json', ['storage']],
    ['config/storage-cors/production.json', []],
    ['apps/web/pages/index.tsx', ['web']],
    ['functions-core/index.ts', ['functions-core']],
    ['functions/src/helpers/a.ts', ['workers', ...allFunctions, 'web']],
    ['packages/contracts/src/a.ts', ['workers', ...allFunctions, 'web']],
    ['pnpm-lock.yaml', ['workers', ...allFunctions, 'web']],
    ['apps/temporal-worker/src/a.ts', ['workers']],
    ['apps/process-audio/src/a.ts', ['workers']],
    ['function-kits/firestore-send-email/src/a.ts', ['workers', 'kits']],
    ['function-kits/image-processing-api/source/a.ts', ['kits']],
    ['function-kits/firestore-algolia-search/config-users-index/.env.urm-app-staging', ['search']],
    ['function-kits/firestore-algolia-search/config-users-index/.env.urm-app', []],
    ['functions/src/test/a.test.ts', []],
    ['apps/temporal-worker/src/a.test.ts', []],
    ['function-kits/firestore-algolia-search/README.md', []],
    ['.github/workflows/deploy.yml', []],
  ];
  let before = f.merge('start', 'x');
  for (const [file, expected] of cases) {
    const after = f.merge(file, file);
    const plan = planParts({ environment: staging, target: after, live: everywhere(before), repo: f.repo });
    assert.deepEqual(plan.filter((p) => p.action !== 'none').map((p) => p.id), expected, file);
    before = after;
  }
  const settings = f.merge('p', 'function-kits/firestore-algolia-search/config-users-index/.env.urm-app', 'ops/web-reads/index.ts');
  const plan = planParts({ environment: production, target: settings, live: everywhere(before), repo: f.repo });
  assert.deepEqual(plan.filter((p) => p.action !== 'none').map((p) => p.id), ['search']);
});

test('a missing or unknown environment stops everything', () => {
  for (const name of [undefined, null, '', 'prod', 'Production', 'constructor', '__proto__', ['production']])
    assert.throws(() => releaseEnvironment(name), /Name the environment exactly/);
});

test('every deployment runs through the guard, and the guard can see each Firebase target', async () => {
  const commit = 'a'.repeat(40);
  for (const environment of [staging, production])
    for (const id of releasable(environment)) {
      const commands = commandsFor(id, environment, commit);
      const last = commands.at(-1);
      if (id === 'web') {
        assert.deepEqual(last, ['bash', 'scripts/deploy-static-web.sh', environment.webTarget]);
        continue;
      }
      assert.deepEqual(last.slice(0, 4), ['node', 'scripts/temporal-deploy-guard.mjs', '--project', environment.project]);
      assert(!last.includes('--release'), 'an ordinary deployment cannot enter a controlled release');
      for (const before of commands.slice(0, -1)) assert.doesNotMatch(before.join(' '), /firebase deploy|gcloud/);
      assert.doesNotMatch(last.join(' '), environment === staging ? /urm-app(?!-staging)/ : /urm-app-staging/);
    }
  assert.throws(() => commandsFor('workers', production, commit), /does not release workers/);
  assert.throws(() => commandsFor('search', staging, commit), /controlled release/);
  const child = (id) => { const c = commandsFor(id, production, commit).at(-1); return c.slice(c.indexOf('--') + 1); };
  const core = child('functions-core');
  assert.equal(core[core.indexOf('deploy') - 1], './scripts/firebase-deploy-with-quota-retry.sh');
  assert.equal(core[core.indexOf('--only') + 1], 'functions:core');
  // Present once the sermon trigger check is merged: it must recognise this command and only this one.
  const check = join(root, 'scripts/temporal-sermon-trigger-worker.mjs');
  if (existsSync(check)) {
    const { deploysSermonTrigger } = await import(check);
    const caught = parts.filter((p) => !['workers', 'web'].includes(p.id) && deploysSermonTrigger(child(p.id))).map((p) => p.id);
    assert.deepEqual(caught, ['functions-core']);
  }
});

test('production refuses worker, search and unsafe backward changes instead of skipping them', (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'apps/web/a.tsx', 'functions-core/a.ts');
  const c = f.merge('c', 'apps/temporal-worker/src/a.ts');
  const d = f.merge('d', 'function-kits/firestore-algolia-search/src/a.ts', 'firestore.rules');
  const plan = (target, live, options) => planParts({ environment: production, target, live, repo: f.repo, ...options });
  assert.deepEqual(productionRefusals(plan(b, everywhere(a))), []);
  assert.match(productionRefusals(plan(c, everywhere(b))).join(), /Temporal workers.*temporal-worker-succession/s);
  // The first worker release happens outside this pipeline. Its result is simply the new live state.
  assert.deepEqual(productionRefusals(plan(c, everywhere(a, { workers: { commit: c } }))), []);
  assert.match(productionRefusals(plan(d, everywhere(c, { workers: { commit: d } }))).join(), /search/);
  const withSearch = plan(d, everywhere(c, { workers: { commit: d } }), { search: true });
  assert.deepEqual([productionRefusals(withSearch), actions(withSearch)], [[], ['firestore', 'search']]);
  // Going back: allowed for code when asked, never for rules or workers.
  assert.match(productionRefusals(plan(a, everywhere(b))).join(), /Allow a rollback/);
  assert.deepEqual(productionRefusals(plan(a, everywhere(b)), { allowRollback: true }), []);
  assert.deepEqual(deploymentOrder(plan(a, everywhere(b))).map((p) => p.id), ['web', 'functions-core']);
  assert.match(productionRefusals(plan(c, everywhere(d)), { allowRollback: true }).join(), /rules and indexes: going back is not safe/);
  assert.match(productionRefusals(plan(b, everywhere(c)), { allowRollback: true }).join(), /Temporal workers/);
  // A stopped release leaves a part without one commit. The last attempt still shows the direction.
  const mixed = plan(a, everywhere(a, { 'functions-core': { commit: null, problem: 'mixed' } }), { attempted: b });
  assert.match(productionRefusals(mixed).join(), /Functions: core.*Allow a rollback/);
});

test('a production release stops at the first failure and can continue or go back', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'firestore.rules', 'functions-core/a.ts', 'functions-media/a.ts', 'apps/web/a.tsx');
  const expect = (live, commit) => ({ expected: { commit, live: Object.fromEntries(Object.entries(live).map(([k, v]) => [k, v.commit])) } });
  let broken = 'functions-media';
  const env = running(production, everywhere(a), { fail: (id) => id === broken });
  const stopped = await env.deploy(f, b, expect(env.live, a));
  assert.deepEqual([stopped.done, env.log], [['firestore', 'functions-core'], ['firestore', 'functions-core', 'functions-media']]);
  assert.match(stopped.failure, /Functions: media failed/);
  assert.equal(stopped.live.web, a, 'the browser keeps the old version while the backend is incomplete');
  broken = undefined;
  const again = await env.deploy(f, b, expect(env.live, b));
  assert.deepEqual([again.done, again.failure], [['functions-media', 'web'], undefined]);
});

test('production deploys nothing when it changed after the plan, or without a plan', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'apps/web/a.tsx');
  const env = running(production, everywhere(a));
  const approved = { commit: a, live: Object.fromEntries(parts.map((p) => [p.id, a])) };
  await assert.rejects(env.deploy(f, b), /needs the plan that was approved/);
  await assert.rejects(env.deploy(f, b, { expected: { ...approved, live: { ...approved.live, workers: b } } }), /changed after this plan was made \(workers\)/);
  await assert.rejects(env.deploy(f, b, { expected: approved, force: true }), /only what changed/);
  env.live.workers = { commit: a, problem: 'a worker replacement is in progress' };
  await assert.rejects(env.deploy(f, b, { expected: approved }), /changed after this plan/);
  assert.deepEqual(env.log, []);
});

test('a deployment that reports success but is not live fails', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'apps/web/a.tsx');
  f.git('checkout', '-q', b);
  const result = await deploy({ environment: staging, commit: b, repo: f.repo, clean: () => {}, log: () => {}, run: () => 0, read: async () => everywhere(a) });
  assert.match(result.failure, /Still not live.*Web app/);
});

test('live commits come from the running services', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  const fn = (codebase, commit, state = 'ACTIVE') => ({ name: 'p/f-' + codebase, state, labels: { 'firebase-functions-codebase': codebase }, serviceConfig: { environmentVariables: { TEMPORAL_RELEASE_COMMIT: commit } } });
  assert.deepEqual(functionsCommit([fn('core', a), fn('core', a), fn('media', b)], ['core']), { commit: a });
  assert.match(functionsCommit([fn('core', a), fn('core', b)], ['core']).problem, /stopped halfway/);
  assert.match(functionsCommit([fn('core', a, 'DEPLOYING')], ['core']).problem, /DEPLOYING/);
  assert.match(functionsCommit([], ['core']).problem, /no live function/);

  const release = (type, version, message) => ({ type, message, version: { name: version } });
  assert.deepEqual(hostingCommit([release('DEPLOY', 'v2', b), release('DEPLOY', 'v1', a)]), { commit: b });
  // A rollback in the Firebase console publishes the old version again.
  assert.deepEqual(hostingCommit([release('ROLLBACK', 'v1', 'undo'), release('DEPLOY', 'v2', b), release('DEPLOY', 'v1', a)]), { commit: a });
  assert.deepEqual(hostingCommit([release('DEPLOY', 'v1', 'Controlled release x')], { uiBuild: 'v1', uiCommit: a }), { commit: a });
  assert.match(hostingCommit([release('DEPLOY', 'v2')], { uiBuild: 'v1', uiCommit: a }).problem, /does not name/);

  const control = { releaseId: 'r', admission: 'open' }, state = { releaseId: 'r', phase: 'complete', workerBuildId: a };
  const fleet = { schemaVersion: 1, projectId: 'urm-app', releaseId: 'r', activeBuild: b, draining: [a] };
  const workers = (changes) => workersCommit({ project: 'urm-app', control, state, ...changes });
  assert.deepEqual(workers(), { commit: a });
  assert.deepEqual(workers({ fleet }), { commit: b });
  assert.deepEqual(workers({ fleet: { ...fleet, releaseId: 'older' } }), { commit: a });
  assert.match(workers({ fleet: { ...fleet, operation: { from: a, to: b } } }).problem, /in progress/);
  assert.match(workers({ fleet: { ...fleet, schemaVersion: 2 } }).problem, /shape/);
  assert.match(workers({ state: { ...state, phase: 'ui-frozen' } }).problem, /ui-frozen/);
});

test('rules are marked before they change, so half a deployment is never taken for a whole one', async () => {
  const saved = {};
  const api = { setField: async (path, id, value) => { saved[id] = value; } };
  const commit = 'c'.repeat(40);
  assert.equal(await record({ id: 'storage', commit, api, run: () => 1 }), 1);
  assert.match(recordedCommit(saved.storage).problem, /did not finish/);
  assert.equal(await record({ id: 'storage', commit, api, run: () => 0 }), 0);
  assert.deepEqual(recordedCommit(saved.storage), { commit });
  assert.match(recordedCommit(undefined).problem, /no live commit/);
});

test('Google requests use the project, follow pages and delete only what was inspected', async () => {
  const seen = [];
  const api = google({
    project: 'urm-app-staging', token: () => 't',
    request: async (url, options) => {
      seen.push([options.method, url]);
      const body = url.includes('pageToken=n') ? { functions: [2] } : { functions: [1], nextPageToken: 'n' };
      return new Response(JSON.stringify(body));
    },
  });
  assert.deepEqual(await api.functions(), [1, 2]);
  await api.deleteUnchanged('_control/x', '2026-12-31T00:00:00Z');
  assert.match(seen.at(-1).join(' '), /^DELETE .*urm-app-staging.*_control\/x\?currentDocument\.updateTime=2026-12-31T00%3A00%3A00Z$/);
  const partial = google({ project: 'p', token: () => 't', request: async () => new Response('{"unreachable":["us-central1"]}') });
  await assert.rejects(partial.functions(), /could not list/);
});

test('staging removes a failed run\'s lock only when nothing can still be running', async () => {
  const lock = { action: 'automatic-backend-deploy', operationId: 'o', githubRunId: '5', githubRunAttempt: '1', updateTime: 'u' };
  async function settle(changes = {}, environment = staging) {
    const s = { lock, run: { status: 'completed', updated_at: '2026-01-01T00:00:00Z' }, operations: [], functions: [{ state: 'ACTIVE' }, { state: 'FAILED' }], ...changes };
    let clock = Date.parse('2026-01-01T01:00:00Z'), removed = false;
    await settleLock({
      environment, github: async () => (typeof s.run === 'function' ? s.run() : s.run),
      api: {
        document: async () => (removed ? undefined : s.lock), deleteUnchanged: async (_, time) => { assert.equal(time, 'u'); removed = true; },
        unfinishedOperations: async () => s.operations, functions: async () => s.functions, service: async () => s.service,
      },
      now: () => clock, sleep: async (ms) => { clock += ms; }, log: () => {},
    });
    return removed;
  }
  assert.equal(await settle(), true);
  assert.equal(await settle({ lock: undefined }), false);
  for (const [changes, reason] of [
    [{ lock: { ...lock, action: 'controlled-backend-deploy' } }, /controlled-backend-deploy/],
    [{ lock: { ...lock, githubRunId: undefined } }, /not taken by a GitHub run/],
    [{ run: { status: 'in_progress' } }, /run 5 is in_progress/],
    [{ operations: [{}] }, /1 Cloud Functions operations/],
    [{ functions: [{ name: 'a/f', state: 'DEPLOYING' }] }, /f is DEPLOYING/],
    [{ service: { reconciling: true } }, /web-reads/],
  ]) await assert.rejects(settle(changes), reason);
  // A run that has only just ended is waited for.
  assert.equal(await settle({ run: { status: 'completed', updated_at: '2026-01-01T00:59:30Z' } }), true);
  await assert.rejects(settle({}, production), /holds the production lock/);
});

/** GitHub as the gate sees it. */
function gate(f, { staging: records, production: last, validated = () => true, run = {}, jobs }) {
  const payload = (r, i, creator) => ({ id: i, creator: { id: creator, login: 'x' }, created_at: 'now', payload: { commit: r.commit, run: String(100 + i), live: r.live } });
  return async (path) => {
    if (path.startsWith('deployments?') && path.includes('environment=staging')) return records.map((r, i) => payload(r, i, r.creator ?? 41898282));
    if (path.startsWith('deployments?')) return last ? [payload(last, 9, 1)] : [];
    if (path.includes('/workflows/')) { const sha = path.match(/head_sha=(\w+)/)[1]; return { workflow_runs: [{ head_sha: sha, conclusion: validated(sha) ? 'success' : 'failure' }] }; }
    const record = records[Number(path.match(/runs\/(\d+)/)[1]) - 100];
    if (path.includes('/jobs')) return { jobs: jobs ?? [{ name: 'Staging / ' + recordJob('staging', record.commit), conclusion: 'success' }] };
    return { path: '.github/workflows/deploy-staging.yml', head_branch: 'main', event: 'push', head_repository: { full_name: 'upperroommedia/web-app' }, ...run };
  };
}
const flat = (commit, changes = {}) => Object.fromEntries(parts.map((p) => [p.id, changes[p.id] ?? commit]));

test('only a commit that staging runs in every part, and that passed validation, can be promoted', async (t) => {
  const f = incident(t);
  const pick = (options, requested) => choose({ requested, api: gate(f, options), repo: f.repo }).then((r) => r.commit);
  const good = { commit: f.c410, live: flat(f.c410) };
  assert.equal(await pick({ staging: [good] }), f.c410);
  // Unchanged since its own deployed commit counts as current.
  assert.equal(await pick({ staging: [{ commit: f.c410, live: flat(f.c410, { web: f.c408, firestore: f.c406 }) }] }), f.c410);
  // The incident: everything looked finished, and web was still the version before #408.
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: flat(f.c410, { web: f.c406 }) }] }), /older version of Web app/);
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: flat(f.c410, { workers: f.c406 }) }] }), /older version of Temporal workers/);
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: { ...flat(f.c410), web: null } }] }), /did not know its live commit for Web app/);
  await assert.rejects(pick({ staging: [good], validated: () => false }), /validation has not passed/);
  // The newest qualifying commit is the default. An older one can be named.
  const older = { commit: f.c408, live: flat(f.c408) };
  assert.equal(await pick({ staging: [good, older], validated: (sha) => sha !== f.c410 }), f.c408);
  assert.equal(await pick({ staging: [good, older] }, f.c408), f.c408);
  await assert.rejects(pick({ staging: [good] }, f.c407), /staging has no record of it/);
  await assert.rejects(pick({ staging: [good] }, 'main'), /40-character/);
  // Look-alike records and other branches.
  for (const run of [{ path: '.github/workflows/other.yml' }, { head_branch: 'feature' }, { event: 'pull_request' }, { head_repository: { full_name: 'fork/web-app' } }])
    await assert.rejects(pick({ staging: [good], run }), /not written by the staging workflow/);
  await assert.rejects(pick({ staging: [{ ...good, creator: 7 }] }), /not written by the staging workflow/);
  await assert.rejects(pick({ staging: [good], jobs: [{ name: 'Staging / ' + recordJob('staging', f.c408), conclusion: 'success' }] }), /did not finish it/);
  f.git('checkout', '-q', '-b', 'feature');
  f.git('commit', '-q', '--allow-empty', '-m', 'unmerged');
  const unmerged = f.git('rev-parse', 'HEAD');
  await assert.rejects(pick({ staging: [{ commit: unmerged, live: flat(unmerged) }] }), /not on main/);
});

test('the plan shows what changes, what is left alone, and treats commit titles as plain text', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  f.merge('<img src=x> [link](http://e) `code` @someone', 'apps/web/a.tsx');
  const b = f.merge('b', 'scripts/deploy-process-audio.sh');
  const result = await promote({ api: gate(f, { staging: [{ commit: b, live: flat(b) }], production: { commit: a, live: flat(a) } }), repo: f.repo });
  assert.deepEqual([result.commit, result.changes, result.refusals, result.commits.length], [b, true, [], 2]);
  assert.deepEqual(result.expected, { commit: a, live: flat(a) });
  const text = summary(result);
  assert.match(text, /\| Web app \| .* \| Deploy \|/);
  assert.match(text, /Cloud Run process-audio: left as it is.*1 files changed/);
  assert.doesNotMatch(text, /<img|\]\(http|@someone/);
  const nothing = await promote({ api: gate(f, { staging: [{ commit: b, live: flat(b) }], production: { commit: b, live: flat(b) } }), repo: f.repo });
  assert.equal(nothing.changes, false);
  // A hostile record cannot smuggle text into the approved plan.
  const odd = await promote({ api: gate(f, { staging: [{ commit: b, live: flat(b) }], production: { commit: a, live: flat(a, { web: 'x\ncommit=evil' }) } }), repo: f.repo });
  assert.equal(odd.expected.live.web, null);
  await assert.rejects(promote({ api: gate(f, { staging: [{ commit: b, live: flat(b) }] }), repo: f.repo }), /no release record/);
});

test('a record names the commit, the run and every part', async () => {
  const sent = [], commit = 'a'.repeat(40);
  const api = async (path, body) => (sent.push([path, body]), { id: 3 });
  await writeRecord({ environment: staging, commit, live: flat(commit), run: '7', succeeded: true, api });
  assert.deepEqual([sent[0][1].ref, sent[0][1].environment, sent[0][1].payload.run], [commit, 'staging', '7']);
  assert.equal(sent[1][1].state, 'success');
  await assert.rejects(writeRecord({ environment: staging, commit, live: { web: commit }, run: '7', api }), /did not report/);
});

test('production is reachable only from the release workflow on main, after approval', () => {
  const read = (name) => parse(readFileSync(join(root, '.github/workflows', name), 'utf8'));
  const release = read('release-production.yml'), shared = read('deploy.yml');
  assert.deepEqual(Object.keys(release.on), ['workflow_dispatch']);
  assert.deepEqual(Object.keys(shared.on), ['workflow_call']);
  assert.deepEqual([release.permissions, shared.permissions, read('deploy-staging.yml').permissions], [{}, {}, {}]);
  assert.equal(release.jobs.plan.permissions['id-token'], undefined);
  for (const input of ['environment', 'commit']) {
    assert.equal(shared.on.workflow_call.inputs[input].required, true);
    assert.equal(shared.on.workflow_call.inputs[input].default, undefined);
  }
  assert.equal(read('deploy-staging.yml').jobs.staging.with.environment, 'staging');
  // Each expression must name production explicitly and end in nothing.
  const job = shared.jobs.deploy;
  for (const expression of [job.environment, ...Object.values(job.steps[2].with)])
    assert.match(expression, /^\$\{\{ inputs\.environment == 'production' && '[^']+' \|\| inputs\.environment == 'staging' && '[^']+' \|\| '' \}\}$/);
  const text = readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8');
  assert.match(text, /'temporal-production'/);
  // The files that hold a deployment identity use only pinned actions.
  for (const file of ['workflows/deploy.yml', 'workflows/deploy-staging.yml', 'workflows/release-production.yml', 'actions/setup-backend-deploy/action.yml'])
    for (const [, action] of readFileSync(join(root, '.github', file), 'utf8').matchAll(/uses: (\S+)/g))
      if (!action.startsWith('./')) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`);
});
