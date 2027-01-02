import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { cleanCheckout, commandsFor, deploy, deploymentSteps } from '../release-deploy.mjs';
import { compareFunctions, compareInventories, discoverFunctions, inventory, needsForce } from '../release-functions.mjs';
import { retryingReads } from '../release-github.mjs';
import { functionsCommit, google, hostingCommit, readLive, recordedCommit, settleLock, unlock, workersCommit } from '../release-live.mjs';
import { deploymentOrder, parts, planParts, planRelease, releaseEnvironment, repository } from '../release-parts.mjs';
import { missingAccess, requirements } from '../release-permissions.mjs';
import { functionList, promote, recordJob, stateDigest, summary, writeRecord } from '../release-promote.mjs';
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
const releasable = parts.map((p) => p.id).filter((id) => id !== 'workers');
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
        inspect: async () => ({ added: [], removed: [], retried: [], refusals: [] }),
        run: (command) => {
          // Only the last command of a part deploys it. The ones before prepare files.
          const text = command.join('\n');
          const codebases = command.find((arg) => /^functions:/.test(arg))?.split(',').map((name) => name.replace(':', '-'));
          const ids = codebases ?? releasable.filter((p) => commandsFor(p, environment, commit).at(-1).join('\n') === text);
          if (codebases) assert.equal(commandsFor(ids, environment, commit).at(-1).join('\n'), text);
          // Firebase can finish some codebases of a command and fail on another.
          for (const id of ids) {
            log.push(id);
            if (!fail(id)) live[id] = { commit };
          }
          return ids.some(fail) ? 1 : 0;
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
    assert.match(first.failure, /failed\. Parts after (it|them) were not started/);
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
  // The short form of this request can answer with a tag named main.
  assert.match(workflow.jobs.target.steps[0].run, /git\/ref\/heads\/main" --jq \.object\.sha/);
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
  // A tag with the name of the branch must not stop or redirect a deployment.
  f.git('push', '-q', 'origin', older + '^{commit}:refs/tags/main');
  f.git('checkout', '-q', 'refs/remotes/origin/main');
  assert.match(run(), /protected YouTube status function/);
  f.git('checkout', '-q', older);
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
    ['functions-media/src/temporal/a.ts', ['workers', ...allFunctions]],
    ['functions-media/src/a.ts', ['functions-media']],
    ['apps/process-audio/src/a.ts', ['workers']],
    ['function-kits/firestore-send-email/src/a.ts', ['workers', ...allFunctions, 'kits']],
    ['function-kits/firestore-send-email/config-firestore-send-email/.env', ['kits']],
    ['function-kits/image-processing-api/source/a.ts', ['kits']],
    ['function-kits/firestore-algolia-search/config-users-index/.env.urm-app-staging', ['search']],
    ['function-kits/firestore-algolia-search/config-users-index/.env.urm-app', []],
    ['functions/src/test/a.test.ts', []],
    ['apps/temporal-worker/src/a.test.ts', []],
    ['apps/temporal-worker/src/integration/jest.config.cjs', []],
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

test('every source file that a part is built from counts as a change to it', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'sources-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  // The Functions projects also compile the tests of every codebase, so start from what is deployed.
  const from = (folder, ...entries) => {
    const config = join(scratch, folder.replaceAll('/', '-') + '.json');
    writeFileSync(config, JSON.stringify({ extends: join(root, folder, 'tsconfig.json'), files: entries.map((e) => join(root, folder, e)), include: [] }));
    return config;
  };
  const project = (folder) => join(root, folder, 'tsconfig.json');
  const builds = [
    // A part, its project, and files that it reaches only through other source.
    ['workers', project('apps/temporal-worker'), 'apps/temporal-worker/src/', 'functions/src/temporal/', 'functions-media/src/temporal/', 'packages/'],
    ['functions-core', from('functions-core', 'src/index.ts', 'src/handlers.ts'), 'functions-media/src/temporal/', 'function-kits/firestore-send-email/src/', 'packages/'],
    ['functions-media', from('functions-media', 'src/index.ts'), 'functions-media/src/temporal/', 'functions/src/', 'packages/'],
    ['functions-image', from('functions-image', 'src/index.ts'), 'functions-media/src/temporal/', 'functions/src/', 'packages/'],
    ['functions-integrations', from('functions-integrations', 'src/index.ts'), 'functions/src/', 'packages/'],
    ['kits', project('function-kits/firestore-send-email'), 'function-kits/firestore-send-email/src/'],
    ['kits', project('function-kits/image-processing-api/source'), 'function-kits/image-processing-api/source/src/'],
    ['search', project('function-kits/firestore-algolia-search'), 'function-kits/firestore-algolia-search/src/'],
    ['web', project('apps/web'), 'apps/web/main.tsx', 'packages/shared/', 'packages/contracts/'],
  ];
  assert.deepEqual(new Set(builds.map(([id]) => id)), new Set(parts.map((p) => p.id).filter((id) => !['firestore', 'database', 'storage'].includes(id))));
  for (const [id, config, ...reached] of builds) {
    const listed = execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', config, '--listFilesOnly'], { cwd: root, encoding: 'utf8', maxBuffer: 64 << 20 });
    const files = listed.split('\n').filter((f) => f.startsWith(root) && !/\/(node_modules|lib|dist)\//.test(f)).map((f) => f.slice(root.length).replace(/^\//, ''));
    // Without these the list would be too short to prove anything.
    for (const start of reached) assert(files.some((f) => f.startsWith(start)), `${id}: ${start}`);
    const { paths } = parts.find((p) => p.id === id);
    assert.deepEqual(files.filter((f) => !paths.some((p) => p.test(f))), [], id);
  }
});

test('a missing or unknown environment stops everything', () => {
  for (const name of [undefined, null, '', 'prod', 'Production', 'constructor', '__proto__', ['production']])
    assert.throws(() => releaseEnvironment(name), /Name the environment exactly/);
});

test('every deployment runs through the guard, and the guard can see each Firebase target', async () => {
  const commit = 'a'.repeat(40);
  for (const environment of [staging, production])
    for (const id of releasable) {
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
  assert.throws(() => commandsFor(['functions-core', 'web'], production, commit), /Only Functions codebases/);
  const order = (...ids) => deploymentSteps(ids.map((id) => ({ id }))).map((step) => step.map((p) => p.id));
  assert.deepEqual(order('firestore', ...allFunctions, 'kits', 'search', 'web'), [['firestore'], allFunctions, ['kits'], ['search'], ['web']]);
  assert.deepEqual(order('web', 'functions-media', 'functions-core'), [['web'], ['functions-media', 'functions-core']]);
  const together = commandsFor(allFunctions, production, commit);
  assert.equal(together.length, 3, 'one guarded command deploys all codebases');
  assert(together.at(-1).includes('functions:core,functions:media,functions:image,functions:integrations'));
  assert(commandsFor('search', staging, commit).at(-1).includes('--include-staging-search'));
  assert(!commandsFor('kits', staging, commit).at(-1).includes('--include-staging-search'));
  assert(!commandsFor('search', production, commit).at(-1).includes('--include-staging-search'));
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

/** Production and staging as commits per part, and a commit to release. */
function release(f, target, { live, staging: ran = {}, ...options }) {
  const { plan, refusals } = planRelease({ target, live: everywhere(live[0], live[1]), staging: { ...Object.fromEntries(parts.map((p) => [p.id, target])), ...ran }, repo: f.repo, ...options });
  return { refusals, deploy: deploymentOrder(plan).map((p) => p.id), left: plan.filter((p) => p.action === 'left') };
}

test('gate a, g: a web-only change goes out while staging workers are behind, and the plan names what is left out', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  f.merge('Speed up <b>uploads</b>', 'apps/temporal-worker/src/a.ts');
  const web = f.merge('New colours', 'apps/web/a.tsx');
  const result = release(f, web, { live: [a], staging: { workers: a } });
  assert.deepEqual([result.refusals, result.deploy, result.left.map((p) => p.id)], [[], ['web'], ['workers']]);
  assert.deepEqual(result.left[0].left.map((m) => m.subject), ['Speed up <b>uploads</b>']);
  const records = { staging: [{ commit: web, live: flat(web, { workers: a }) }], production: { commit: a, live: flat(a) } };
  const text = summary(await promote({ api: gate(f, records), repo: f.repo }));
  assert.match(text, /### Left out: Temporal workers\n[^#]*not included:\n\n- \w{8} Speed up [^\n]*uploads/);
  assert.match(text, /Reject this release if a change below needs one of them/);
  assert.match(text, /\| Temporal workers \| .* \| Left out \|/);
});

test('gate b: a merge that changed both is refused by name, also when later merges changed only the web', (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const both = f.merge('Show upload progress', 'apps/web/a.tsx', 'apps/temporal-worker/src/a.ts');
  const later = f.merge('New colours', 'apps/web/b.tsx');
  const result = release(f, later, { live: [a], staging: { workers: a } });
  assert.deepEqual(result.refusals, [`Web app: "Show upload progress" (${both.slice(0, 8)}) also changed Temporal workers, which staging does not run yet.`]);
  // Files that belong to both parts count too.
  const shared = f.merge('Shared types', 'packages/shared/types/a.ts');
  assert.match(release(f, shared, { live: [later], staging: { workers: later } }).refusals.join(), /Web app: "Shared types"/);
});

test('gate c: production must run the workers that staging ran it with, compared by content', (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const b = f.merge('docs only', 'README.md');
  const c = f.merge('worker', 'apps/temporal-worker/src/a.ts');
  const d = f.merge('newer worker', 'apps/temporal-worker/src/a.ts');
  const web = f.merge('web', 'apps/web/a.tsx');
  // Another commit with the same worker files is the same version.
  assert.deepEqual(release(f, web, { live: [a, { workers: { commit: b } }], staging: { workers: a } }).refusals, []);
  assert.match(release(f, web, { live: [a], staging: { workers: c } }).refusals.join(), new RegExp(`production runs ${a.slice(0, 8)}, but staging ran this commit with ${c.slice(0, 8)}`));
  // Staging already runs the newest workers, so production needs them first.
  assert.match(release(f, web, { live: [a] }).refusals.join(), /Temporal workers: .*newer build than production has.*temporal-worker-succession/);
  // A worker release made outside this pipeline is simply the new live state.
  assert.deepEqual(release(f, web, { live: [a, { workers: { commit: d } }] }).refusals, []);
});

test('gate d: a combination that staging never ran is refused, even when each part ran there', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const web1 = f.merge('web one', 'apps/web/a.tsx');
  const worker = f.merge('worker', 'apps/temporal-worker/src/a.ts');
  const web2 = f.merge('web two', 'apps/web/a.tsx');
  const records = [{ commit: web2, live: flat(web2) }, { commit: worker, live: flat(worker) }, { commit: web1, live: flat(web1) }];
  const last = { commit: a, live: flat(a) };
  // web two only ever ran with the new workers. web one ran with the old ones.
  await assert.rejects(async () => { const r = await promote({ requested: web2, api: gate(f, { staging: records, production: last }), repo: f.repo }); if (r.refusals.length) throw new Error(r.refusals.join()); }, /newer build than production has/);
  const chosen = await promote({ api: gate(f, { staging: records, production: last }), repo: f.repo });
  assert.deepEqual([chosen.commit, chosen.refusals, chosen.skipped.map((s) => s.commit)], [web1, [], [web2, worker]]);
  // The same for two parts that are both behind on staging.
  const mixed = release(f, web2, { live: [a, { workers: { commit: worker } }], staging: { workers: a } });
  assert.match(mixed.refusals.join(), /Staging never ran this combination/);
});

test('gate e: search never goes out ahead of the worker build it needs', (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const code = f.merge('search code', 'function-kits/firestore-algolia-search/src/a.ts');
  const direct = f.merge('switch an index', 'function-kits/firestore-algolia-search/config-lists-index/.env.urm-app', 'function-kits/firestore-algolia-search/config-lists-index/.env.urm-app-staging');
  for (const environment of [staging, production]) {
    const search = (target, live) => planParts({ environment, target, live, repo: f.repo }).find((p) => p.id === 'search');
    assert.deepEqual([search(code, everywhere(a)).action, search(code, everywhere(a)).reason], ['waiting', 'it needs a worker build that is not live yet']);
    // Settings alone can rely on an earlier worker change, so they wait for it as well.
    assert.equal(search(direct, everywhere(code, { workers: { commit: a } })).action, 'waiting');
    assert.equal(search(direct, everywhere(a, { workers: { commit: null, problem: 'unreadable' } })).action, 'waiting');
    const ready = search(direct, everywhere(a, { workers: { commit: code } }));
    assert.equal(ready.action, 'deploy');
    assert.match(ready.reason, /operator should compare and rebuild/);
    // Paused, or a controlled release in progress.
    const blocked = search(direct, everywhere(a, { workers: { commit: code }, search: { commit: a, blocked: 'admission is paused' } }));
    assert.deepEqual([blocked.action, blocked.reason], ['waiting', 'admission is paused']);
  }
  // An unrelated worker change that shares a merge with search also counts.
  const together = f.merge('both', 'apps/temporal-worker/src/email.ts', 'function-kits/firestore-algolia-search/config-lists-index/.env.urm-app');
  const p = planParts({ environment: production, target: together, live: everywhere(direct), repo: f.repo }).find((x) => x.id === 'search');
  assert.match(p.reason, /worker change in "both"/);
  // Staging has both, production's workers are older: refused, not skipped.
  assert.match(release(f, code, { live: [a] }).refusals.join(), /Temporal workers.*Function kit: search: it needs a worker build/s);
  // Staging itself waited with search. Production has the same older pair, so it is left out.
  const web = f.merge('web', 'apps/web/a.tsx');
  const result = release(f, web, { live: [direct], staging: { workers: direct, search: direct } });
  assert.deepEqual([result.refusals, result.deploy, result.left.map((x) => x.id)], [[], ['web'], ['workers', 'search']]);
});

test('gate f: missing, unreadable or contradictory state is refused', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const w = f.merge('worker', 'apps/temporal-worker/src/a.ts');
  const web = f.merge('web', 'apps/web/a.tsx');
  for (const unknown of [null, undefined, 'main', 'f'.repeat(40)]) {
    assert.match(release(f, web, { live: [w], staging: { web: unknown } }).refusals.join(), /Web app: it is not known which version staging ran/);
    assert.match(release(f, web, { live: [a], staging: { workers: unknown } }).refusals.join(), /Temporal workers: it is not known/);
  }
  const problem = { commit: w, problem: 'the worker router and the fleet record name different builds' };
  assert.match(release(f, web, { live: [w, { workers: problem }] }).refusals.join(), /name different builds/);
  assert.match(release(f, web, { live: [a, { workers: problem }], staging: { workers: a } }).refusals.join(), /name different builds, and staging ran an older version/);
  // An unknown part may be deployed again, but not next to a part that is left out.
  const halted = { web: { commit: null, problem: 'mixed' } };
  assert.deepEqual(release(f, web, { live: [w, halted] }).refusals, []);
  assert.match(release(f, web, { live: [a, halted], staging: { workers: a } }).refusals.join(), /cannot be shown to be independent of Temporal workers/);
  // A version from a commit that is not part of the release proves nothing.
  f.git('checkout', '-q', '-b', 'side', a);
  const side = f.merge('side', 'apps/temporal-worker/src/a.ts');
  f.git('checkout', '-q', 'main');
  assert.match(release(f, web, { live: [a], staging: { workers: side } }).refusals.join(), /is not part of this commit/);
});

test('going back needs permission, and is refused for rules, search and workers', (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'apps/web/a.tsx', 'functions-core/a.ts');
  const c = f.merge('c', 'firestore.rules');
  const d = f.merge('d', 'apps/temporal-worker/src/a.ts');
  assert.match(release(f, a, { live: [b] }).refusals.join(), /Allow a rollback/);
  const back = release(f, a, { live: [b], allowRollback: true });
  assert.deepEqual([back.refusals, back.deploy], [[], ['web', 'functions-core']]);
  assert.match(release(f, b, { live: [c], allowRollback: true }).refusals.join(), /rules and indexes: going back is not safe/);
  assert.match(release(f, c, { live: [d], allowRollback: true }).refusals.join(), /Temporal workers/);
  // A stopped release leaves a part without one commit. The last attempt still shows the direction.
  const mixed = release(f, a, { live: [a, { 'functions-core': { commit: null, problem: 'mixed' } }], attempted: b });
  assert.match(mixed.refusals.join(), /Functions: core.*Allow a rollback/);
});

/** A codebase as the Firebase CLI finds it in the source, and as Google lists it. */
const source = (functions, more = {}) => ({ endpoints: Object.fromEntries(Object.entries(functions).map(([name, e]) => [name, { platform: 'gcfv2', region: ['REGION_TBD'], ...e }])), ...more });
const deployed = (codebase, name, { retry = false, region = 'us-central1', labels = {}, ...more } = {}) => ({
  name: `projects/p/locations/${region}/functions/${name}`, state: 'ACTIVE', environment: 'GEN_2',
  labels: { 'deployment-tool': 'cli-firebase', 'firebase-functions-codebase': codebase, ...labels },
  ...(retry ? { eventTrigger: { retryPolicy: 'RETRY_POLICY_RETRY' } } : {}), ...more,
});
const retry = { eventTrigger: { retry: true } };

/** Deploys Functions parts against a Firebase CLI that behaves as in a workflow: without --force
 * it refuses new retries and deletions, and the guard then keeps the lock. */
function firebaseWorld(t, { environment = staging, id = 'functions-core', want, functions, list, expected }) {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const { codebases: [codebase] } = parts.find((p) => p.id === id);
  const folder = { 'functions-core': 'functions-core', 'functions-media': 'functions-media', 'functions-image': 'functions-image', search: 'function-kits/firestore-algolia-search' }[id];
  const b = f.merge('change', folder + '/src/a.ts');
  // The kit goes out only after the workers that it needs.
  const live = everywhere(a, { workers: { commit: b } });
  const world = { lock: false, forced: [], ran: 0, functions };
  const current = () => compareFunctions({ want: { [codebase]: want }, functions: world.functions, list });
  world.start = () =>
    deploy({
      environment, commit: b, repo: f.repo, clean() {}, log() {}, read: async () => structuredClone(live),
      expected: expected && { commit: a, live: flat(a, { workers: b }), staging: flat(b), functions: expected },
      inspect: async () => (world.beforeCheck?.(), current()),
      run: (command) => {
        if (!command.includes('--materialize-function-env')) return 0;
        world.ran++;
        const forced = command.includes('--force');
        const { removed, retried } = current();
        if (!forced && (removed.length || retried.length)) return (world.lock = true), 1;
        world.forced.push(forced);
        live[id] = { commit: b };
        return 0;
      },
    });
  return world;
}

test('#415: the first retried trigger in a codebase is deployed with --force and leaves no lock', async (t) => {
  const want = source({ savelist: {}, listonupdate: retry, providersessiononsettle: retry });
  const functions = [deployed('core', 'savelist'), deployed('core', 'listonupdate', { retry: true })];
  const world = firebaseWorld(t, { want, functions });
  const result = await world.start();
  assert.deepEqual([result.failure, world.lock, world.forced], [undefined, false, [true]]);
  const [core] = result.plan.filter((p) => p.functions);
  assert.deepEqual(core.functions, { added: ['providersessiononsettle'], removed: [], retried: ['providersessiononsettle'], refusals: [] });
  assert.match(functionList(result.plan), /- Functions: core, new: providersessiononsettle\n- Functions: core, newly retried after a failure: providersessiononsettle/);
  // An existing function that gets its first retry policy is the same case.
  const existing = firebaseWorld(t, { want: source({ savelist: retry }), functions: [deployed('core', 'savelist')] });
  assert.equal((await existing.start()).failure, undefined);
  assert.deepEqual(existing.forced, [true]);
});

test('--force is left out when nothing needs it, also for media and the kits', async (t) => {
  for (const id of ['functions-core', 'functions-media', 'functions-image', 'search']) {
    const [codebase] = parts.find((p) => p.id === id).codebases;
    const world = firebaseWorld(t, { id, want: source({ one: retry, fresh: {} }), functions: [deployed(codebase, 'one', { retry: true })] });
    assert.equal((await world.start()).failure, undefined);
    assert.deepEqual([world.lock, world.forced], [false, [false]], id);
  }
  for (const id of [...allFunctions, 'kits', 'search']) assert(!commandsFor(id, production, 'a'.repeat(40)).flat().includes('--force'), id);
});

test('an unexpected deletion stops the release before anything is submitted', async (t) => {
  for (const id of ['functions-core', 'functions-media', 'search']) {
    const [codebase] = parts.find((p) => p.id === id).codebases;
    const functions = [deployed(codebase, 'one'), deployed(codebase, 'forgotten')];
    // Also when a new retry needs --force, which would have deleted it silently.
    for (const want of [source({ one: {} }), source({ one: {}, two: retry })]) {
      const world = firebaseWorld(t, { id, want, functions });
      await assert.rejects(world.start(), /Nothing was deployed\.\n.*forgotten is live but not in the source/);
      assert.deepEqual([world.ran, world.lock], [0, false]);
      // Retired in another codebase, or under another name, is not enough.
      const other = firebaseWorld(t, { id, want, functions, list: [{ codebase: 'other', name: 'forgotten' }, { codebase, name: 'forgot' }] });
      await assert.rejects(other.start(), /forgotten is live/);
      const reviewed = firebaseWorld(t, { id, want, functions, list: [{ codebase, name: 'forgotten' }] });
      assert.equal((await reviewed.start()).failure, undefined);
      assert.deepEqual([reviewed.lock, reviewed.forced], [false, [true]]);
    }
  }
});

test('functions that change after the check stop that part without a lock', async (t) => {
  const world = firebaseWorld(t, { want: source({ one: {}, two: retry }), functions: [deployed('core', 'one')] });
  let checks = 0;
  world.beforeCheck = () => ++checks === 2 && world.functions.push(deployed('core', 'appeared'));
  assert.match((await world.start()).failure, /changed after they were checked/);
  assert.deepEqual([world.ran, world.lock], [0, false]);
});

test('production gets only the function changes that the approved plan showed', async (t) => {
  const world = (expected) => firebaseWorld(t, { environment: production, want: source({ one: {}, two: retry }), functions: [deployed('core', 'one')], expected });
  const approved = { added: ['two'], removed: [], retried: ['two'] };
  const seen = world({ 'functions-core': approved });
  assert.equal((await seen.start()).failure, undefined);
  assert.deepEqual(seen.forced, [true]);
  for (const expected of [{}, { 'functions-core': { ...approved, retried: [] } }, { 'functions-media': approved }]) {
    const unseen = world(expected);
    await assert.rejects(unseen.start(), /two would be newly retried, which the approved plan did not show/);
    assert.deepEqual([unseen.ran, unseen.lock], [0, false]);
  }
});

test('whatever else --force would approve silently is refused', () => {
  const check = (endpoint, live, more) => compareFunctions({ want: { core: source({ one: endpoint }, more) }, functions: live ? [live] : [], parameter: (_, name) => ({ PLACE: 'europe-west1' })[name] });
  const refused = (...options) => check(...options).refusals.join();
  assert.equal(refused({}, deployed('core', 'one')), '');
  assert.match(refused({ minInstances: 1 }, deployed('core', 'one')), /minimum instances/);
  assert.match(refused({}, deployed('core', 'one', { environment: 'GEN_1' })), /another generation/);
  assert.match(refused({ platform: 'gcfv1' }), /cannot be read/);
  assert.match(refused({ eventTrigger: { retry: '{{ params.RETRY }}' } }), /cannot be read/);
  assert.match(refused({ region: '{{ params.UNKNOWN }}' }), /cannot be read/);
  // The label that the Firebase CLI puts on the functions of a kit names its roles.
  const roles = ['roles/datastore.user', 'roles/eventarc.eventReceiver', 'roles/run.invoker'];
  const kit = deployed('core', 'one', { labels: { 'firebase-declarative-security-etag': 'tyao-811538z3ifftg1c_on-8m2q3l81' } });
  assert.equal(refused({}, kit, { requiredRoles: roles }), '');
  assert.match(refused({}, kit, { requiredRoles: [...roles, 'roles/owner'] }), /Google permissions of core change/);
  assert.match(refused({}, kit), /Google permissions/);
  assert.match(refused({}, deployed('core', 'one'), { requiredRoles: roles }), /Google permissions/);
  // Moving to another region deletes the function in the old one.
  const moved = check({ region: '{{ params.PLACE }}' }, deployed('core', 'one'));
  assert.deepEqual([moved.added, moved.removed, moved.refusals.length], [['one'], ['one'], 1]);
  // Functions of other codebases, and those that Firebase did not deploy, are never deleted.
  const others = [deployed('core', 'one'), deployed('media', 'theirs'), deployed('core', 'manual', { labels: { 'deployment-tool': 'console' } })];
  assert.equal(needsForce(compareFunctions({ want: { core: source({ one: {} }) }, functions: others })), false);
});

test('the source is built and read by the Firebase CLI, and must contain the expected codebases', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'discover-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const folder of ['scripts', 'functions-core']) mkdirSync(join(cwd, folder));
  cpSync(join(root, 'scripts/create-kit-deploy-config.mjs'), join(cwd, 'scripts/create-kit-deploy-config.mjs'));
  const entry = (codebase) => ({ codebase, source: 'functions-' + codebase, predeploy: ['echo "$RESOURCE_DIR" > built'] });
  writeFileSync(join(cwd, 'firebase.json'), JSON.stringify({ functions: [entry('core'), entry('media')] }));
  writeFileSync(join(cwd, 'functions-core/.env.urm-app'), 'PLACE=europe-west1\n');
  const answer = (codebase) =>
    writeFileSync(
      join(cwd, 'scripts/discover-firebase-functions.cjs'),
      `const fs = require('fs');
      if (!fs.statSync('built').size) process.exit(1);
      fs.writeFileSync('asked', process.argv.slice(2).join(' '));
      fs.copyFileSync('firebase.legacy.json', 'used.json');
      console.log(${JSON.stringify(JSON.stringify({ [codebase]: source({ one: {} }, { params: [{ name: 'OTHER', default: 'x' }] }) }))});`
    );
  const read = () => discoverFunctions({ id: 'functions-core', project: 'urm-app', cwd, env: { PATH: process.env.PATH } });
  answer('core');
  const { want, parameter } = read();
  assert.deepEqual(Object.keys(want.core.endpoints), ['one']);
  assert.deepEqual([parameter('core', 'PLACE'), parameter('core', 'OTHER'), parameter('core', 'NONE')], ['europe-west1', 'x', undefined]);
  assert.equal(readFileSync(join(cwd, 'asked'), 'utf8').trim(), 'urm-app firebase.legacy.json');
  // Only the codebase in question is built and read.
  assert.deepEqual(JSON.parse(readFileSync(join(cwd, 'used.json'))).functions.map((e) => e.codebase), ['core']);
  assert.equal(readFileSync(join(cwd, 'built'), 'utf8').trim(), join(cwd, 'functions-core'));
  answer('other');
  assert.throws(read, /does not contain exactly core/);
});

test('the Firebase CLI signs in before it reads the source, and a failure says why', () => {
  const script = join(root, 'scripts/discover-firebase-functions.cjs');
  // Node loads the real command. Only the sign-in and the reading are replaced.
  const ask = (action) => {
    const stubs = `
      const auth = require(${JSON.stringify(join(root, 'node_modules/firebase-tools/lib/requireAuth.js'))});
      const { command } = require(${JSON.stringify(join(root, 'node_modules/firebase-tools/lib/commands/internaltesting-functions-discover.js'))});
      let signedIn = false;
      Object.defineProperty(auth, 'requireAuth', { value: async () => { signedIn = true; } });
      command.prepare = async () => {};
      command.action(async (options) => { ${action} });`;
    return spawnSync(process.execPath, ['-e', `${stubs}\nprocess.argv = ['node', 'x', 'urm-app', 'f.json'];\nrequire(${JSON.stringify(script)});`], { encoding: 'utf8' });
  };
  const found = ask('return { signedIn, project: options.project, config: options.config };');
  assert.deepEqual(JSON.parse(found.stdout), { signedIn: true, project: 'urm-app', config: 'f.json' });
  const failed = ask("throw new Error('no access');");
  assert.deepEqual([failed.status, failed.stdout], [1, '']);
  assert.match(failed.stderr, /could not read the functions: no access/);
});

test('the production plan lists function changes from the records, and refuses what it cannot see', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const b = f.merge('change', 'functions-core/src/a.ts');
  const planned = (before, after) =>
    promote({ api: gate(f, { staging: [{ commit: b, live: flat(b), functions: after }], production: { commit: a, live: flat(a), functions: before } }), repo: f.repo });
  const core = (members) => listed({ core: members });
  const result = await planned(core({ one: false, two: false }), core({ one: false, two: true, three: true }));
  assert.deepEqual([result.refusals, result.expected.functions], [[], { 'functions-core': { added: ['three'], removed: [], retried: ['two', 'three'] } }]);
  assert.match(summary(result), /### Functions\n\n- Functions: core, new: three\n- Functions: core, newly retried after a failure: two, three\n/);
  const gone = await planned(core({ one: false, old: false }), core({ one: false }));
  assert.match(gone.refusals.join(), /Functions: core: old is live but not in the source of core/);
  assert.match(summary(gone), /\*\*deleted\*\*: old/);
  assert.match((await planned({}, core({ one: false }))).refusals.join(), /production record does not list the functions of core/);
  assert.deepEqual(compareInventories('functions-core', { core: { old: true } }, { core: {} }, [{ codebase: 'core', name: 'old' }]).refusals, []);
  // A record is data: names that are not function names are dropped.
  const odd = await planned(core({ one: false, '<img src=x>': true }), core({ one: false }));
  assert.deepEqual(odd.expected.functions['functions-core'], { added: [], removed: [], retried: [] });
  assert.deepEqual(inventory([deployed('core', 'b', { retry: true }), deployed('core', 'a'), deployed('media', 'c')], ['core']), { core: { a: false, b: true } });
});

test('each part starts without the generated files of the one before', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.cwd, '.gitignore'), 'firebase.kits.json\nfirebase.legacy.json\nnode_modules\n');
  const a = f.merge('a', 'x');
  mkdirSync(join(f.cwd, 'node_modules'));
  for (const file of ['firebase.kits.json', 'firebase.legacy.json', 'x', 'generated', 'node_modules/kept']) writeFileSync(join(f.cwd, file), 'changed');
  cleanCheckout(f.repo, f.cwd, a);
  assert.deepEqual(['firebase.kits.json', 'firebase.legacy.json', 'generated', 'node_modules/kept'].map((p) => existsSync(join(f.cwd, p))), [false, false, false, true]);
  assert.equal(f.git('status', '--porcelain'), '');
});

test('a production release stops at the first failure and can continue or go back', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'firestore.rules', 'functions-core/a.ts', 'functions-media/a.ts', 'apps/web/a.tsx');
  const expect = (live, commit) => ({ expected: { commit, live: Object.fromEntries(Object.entries(live).map(([k, v]) => [k, v.commit])), staging: flat(b) } });
  let broken = 'functions-media';
  const env = running(production, everywhere(a), { fail: (id) => id === broken });
  const stopped = await env.deploy(f, b, expect(env.live, a));
  assert.deepEqual([stopped.done, env.log], [['firestore'], ['firestore', 'functions-core', 'functions-media']]);
  assert.match(stopped.failure, /Functions: core, Functions: media failed/);
  assert.equal(stopped.live['functions-core'], b, 'what Firebase did finish is reported, and not deployed again');
  assert.equal(stopped.live.web, a, 'the browser keeps the old version while the backend is incomplete');
  broken = undefined;
  const again = await env.deploy(f, b, expect(env.live, b));
  assert.deepEqual([again.done, again.failure], [['functions-media', 'web'], undefined]);
});

test('a production release that stopped halfway can continue while workers are left out', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  f.merge('newer workers', 'apps/temporal-worker/src/a.ts');
  const b = f.merge('functions, rules and web', 'functions-core/a.ts', 'firestore.rules', 'apps/web/a.tsx');
  const staged = flat(b, { workers: a });
  const halfway = { commit: null, problem: 'a deployment stopped halfway', commits: [a, b] };
  const either = [a, b].sort();
  for (const id of ['functions-core', 'firestore']) {
    const env = running(production, everywhere(a, { firestore: { commit: b }, [id]: halfway }));
    // The plan is made from the record, and the deployment from production itself.
    const last = { commit: b, live: flat(a, { firestore: b, [id]: null }), unsettled: { [id]: either } };
    last.live[id] = null;
    const plan = await promote({ api: gate(f, { staging: [{ commit: b, live: staged }], production: last }), repo: f.repo });
    assert.deepEqual(plan.refusals, []);
    assert.match(summary(plan), new RegExp(`\\| ${either[0].slice(0, 8)} or ${either[1].slice(0, 8)} \\|`));
    const again = await env.deploy(f, b, { expected: plan.expected });
    assert.equal(again.failure, undefined);
    assert(again.done.includes(id) && again.done.includes('web'));
    // Production moved on since the record: another version joined.
    env.live[id] = { ...halfway, commits: [a] };
    await assert.rejects(env.deploy(f, b, { expected: plan.expected }), /does not match the record/);
  }
  // A merge between any of the versions and the new one still counts.
  const both = f.merge('both', 'functions-core/a.ts', 'apps/temporal-worker/src/a.ts');
  const mixed = { live: [a, { 'functions-core': { ...halfway, commits: [a, both] }, web: { commit: both }, firestore: { commit: both } }], staging: { workers: a } };
  assert.match(release(f, both, mixed).refusals.join(), /Functions: core: "both" .* also changed Temporal workers/);
  // Going back from any of them needs permission.
  assert.match(release(f, a, { live: [a, { 'functions-core': halfway }] }).refusals.join(), /Functions: core.*Allow a rollback/);
  // Commits that cannot be read, or an unknown version, prove nothing.
  for (const commits of [undefined, [a, 'f'.repeat(40)]])
    assert.match(release(f, b, { live: [a, { 'functions-core': { ...halfway, commits } }], staging: { workers: a } }).refusals.join(), /cannot be shown to be independent/);
});

test('repeating an old staging run cannot take staging back', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const b = f.merge('rules', 'firestore.rules', 'apps/web/a.tsx');
  const c = f.merge('stricter rules', 'firestore.rules', 'apps/web/a.tsx');
  const env = running(staging, everywhere(c));
  await assert.rejects(env.deploy(f, b), /Nothing was deployed.*Web app: staging already runs a newer commit of main\. Start "Deploy to staging"/s);
  const halfway = running(staging, everywhere(b, { web: { commit: null, problem: 'halfway', commits: [b, c] } }));
  await assert.rejects(halfway.deploy(f, b), /staging already runs a newer commit/);
  assert.deepEqual([env.log, halfway.log], [[], []]);
  // A version that was never on main does not block the way back to it.
  f.git('checkout', '-q', '-b', 'side', a);
  writeFileSync(join(f.cwd, 'apps-web'), '');
  mkdirSync(join(f.cwd, 'apps/web'), { recursive: true });
  writeFileSync(join(f.cwd, 'apps/web/a.tsx'), 'side');
  f.git('add', '.');
  f.git('commit', '-q', '-m', 'side');
  const side = running(staging, everywhere(c, { web: { commit: f.git('rev-parse', 'HEAD') } }));
  assert.deepEqual((await side.deploy(f, c)).done, ['web']);
});

test('the record of production is written from the newest commit, whatever state single parts are in', (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x'), b = f.merge('b', 'x'), c = f.merge('c', 'x');
  assert.equal(f.repo.newest([b, c, a]), c);
  assert.equal(f.repo.newest([b, 'f'.repeat(40), a]), b);
  assert.equal(f.repo.newest([]), undefined);
});

test('production deploys nothing when it changed after the plan, or without a plan', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  const b = f.merge('b', 'apps/web/a.tsx');
  const env = running(production, everywhere(a));
  const approved = { commit: a, live: flat(a), staging: flat(b) };
  await assert.rejects(env.deploy(f, b), /needs the plan that was approved/);
  await assert.rejects(env.deploy(f, b, { expected: { ...approved, live: { ...approved.live, workers: b } } }), /does not match the record that this plan was based on \(workers\)/);
  await assert.rejects(env.deploy(f, b, { expected: approved, force: true }), /only what changed/);
  env.live.workers = { commit: a, problem: 'a worker replacement is in progress' };
  await assert.rejects(env.deploy(f, b, { expected: approved }), /status --environment production --record \. Then start a new release/);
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
  const halfway = functionsCommit([fn('core', a), fn('core', b)], ['core']);
  assert.match(halfway.problem, /stopped halfway/);
  assert.deepEqual([halfway.commit, halfway.commits], [null, [a, b]]);
  // A failed function serves nothing. One that is still changing can end in either version.
  assert.deepEqual(functionsCommit([fn('core', a), fn('core', b, 'FAILED')], ['core']).commits, [a, b]);
  for (const other of [fn('core', b, 'DEPLOYING'), fn('core', undefined)]) assert.equal(functionsCommit([fn('core', a), other], ['core']).commits, undefined);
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
  const routes = (env) => ({ template: { containers: [{ env: Object.entries(env).map(([name, value]) => ({ name, value })) }] } });
  const router = routes({ REQUEST_BUILD: a, REQUEST_ACTIVE_BUILD: b });
  const workers = (changes) => workersCommit({ project: 'urm-app', control, state, router, ...changes });
  // Staging on 2026-12-31: later builds had replaced the one in the release record.
  assert.deepEqual(workers(), { commit: b });
  assert.deepEqual(workers({ router: routes({ REQUEST_BUILD: a }) }), { commit: a });
  assert.match(workers({ router: undefined }).problem, /router does not name/);
  assert.deepEqual(workers({ fleet }), { commit: b });
  assert.match(workers({ fleet, router: routes({ REQUEST_BUILD: a }) }).problem, /name different builds/);
  assert.deepEqual(workers({ fleet: { ...fleet, releaseId: 'older', activeBuild: a } }), { commit: b });
  assert.match(workers({ fleet: { ...fleet, operation: { from: a, to: b } } }).problem, /in progress/);
  assert.match(workers({ fleet: { ...fleet, schemaVersion: 2 } }).problem, /shape/);
  assert.match(workers({ state: { ...state, phase: 'ui-frozen' } }).problem, /ui-frozen/);
});

test('search is held back while a controlled release is unfinished, paused or not owned by Temporal', async () => {
  const a = 'a'.repeat(40);
  const open = { releaseId: 'r', admission: 'open', domains: { search: { owner: 'temporal', admission: 'open' } } };
  const done = { releaseId: 'r', phase: 'complete', workerBuildId: a };
  const asked = [];
  const blocked = async (control, state) => {
    const documents = { '_control/temporalRelease': control, '_control/temporalReleaseState': state };
    const live = await readLive(production, {
      functions: async () => [], hostingReleases: async () => [], document: async (path) => documents[path], service: async (id) => void asked.push(id),
    });
    return live.search.blocked;
  };
  assert.equal(await blocked(open, done), undefined);
  assert.deepEqual(asked, ['urm-http-router-' + a.slice(0, 12)]);
  assert.match(await blocked(open, { ...done, phase: 'admission-open' }), /not complete/);
  assert.match(await blocked(open, { ...done, releaseId: 'other' }), /not complete/);
  assert.match(await blocked(open, undefined), /not complete/);
  assert.match(await blocked({ ...open, admission: 'paused' }, done), /paused/);
  assert.match(await blocked({ ...open, domains: { search: { owner: 'legacy', admission: 'open' } } }, done), /own search/);
});

test('the approved plan is decided again before anything is deployed', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const both = f.merge('Show upload progress', 'apps/web/a.tsx', 'apps/temporal-worker/src/a.ts');
  const ran = [];
  const attempt = (staged) =>
    deploy({
      environment: production, commit: both, repo: f.repo, log() {}, clean() {}, run: (command) => (ran.push(command), 0), read: async () => everywhere(a),
      expected: { commit: a, live: flat(a), staging: staged },
    });
  await assert.rejects(attempt(flat(both, { workers: a })), /Nothing was deployed.*also changed Temporal workers/s);
  await assert.rejects(attempt(undefined));
  assert.deepEqual(ran, []);
});

test('rules are marked before they change, so half a deployment is never taken for a whole one', async () => {
  const saved = {};
  const api = { document: async () => saved, setField: async (path, id, value) => { saved[id] = value; } };
  const commit = 'c'.repeat(40);
  assert.equal(await record({ id: 'storage', commit, api, run: () => 1 }), 1);
  assert.match(recordedCommit(saved.storage).problem, /did not finish/);
  assert.equal(await record({ id: 'storage', commit, api, run: () => 0 }), 0);
  assert.deepEqual(recordedCommit(saved.storage), { commit });
  assert.match(recordedCommit(undefined).problem, /no live commit/);
  // While it is unfinished, every version that can still be live is known. Without a first one, none is.
  const next = ['d'.repeat(40), 'e'.repeat(40)];
  for (const commit of next) await record({ id: 'storage', commit, api, run: () => 1 });
  assert.deepEqual([recordedCommit(saved.storage).commit, recordedCommit(saved.storage).commits], [null, [commit, ...next]]);
  await record({ id: 'storage', commit: next[1], api, run: () => 0 });
  assert.deepEqual(recordedCommit(saved.storage), { commit: next[1] });
  for (const commit of next) await record({ id: 'firestore', commit, api, run: () => 1 });
  assert.equal(recordedCommit(saved.firestore).commits, undefined);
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

test('an operator sees why a lock has to stay, and removes only the one that was looked at', async () => {
  const lock = { operationId: 'op-1', action: 'automatic-backend-deploy', commit: 'c'.repeat(40), createdAt: 1, githubRunId: '5', githubRunAttempt: '1', updateTime: 'u' };
  const quiet = { lock, run: { status: 'completed', updated_at: '2026-01-01T00:00:00Z' }, indexes: [], records: {} };
  const attempt = async (changes = {}, confirm) => {
    const s = { ...quiet, ...changes }, removed = [], said = [];
    await unlock({
      environment: production, confirm, github: async () => s.run, now: () => Date.parse('2026-01-01T01:00:00Z'), log: (text) => said.push(text),
      api: {
        document: async (path) => (path.endsWith('temporalReleaseOperation') ? s.lock : s.records), deleteUnchanged: async (...args) => removed.push(args),
        unfinishedOperations: async () => [], unfinishedIndexes: async () => s.indexes, functions: async () => [], service: async () => undefined,
      },
    }).catch((error) => said.push('ERROR ' + error.message));
    return { removed, said: said.join('\n') };
  };
  const looked = await attempt({ records: { firestore: { pending: 'a'.repeat(40) }, storage: { pending: 'a'.repeat(40) } } });
  assert.deepEqual(looked.removed, []);
  assert.match(looked.said, /GitHub run 5[^]*Firestore rules[^]*did not finish[^]*cors_config[^]*unlock --environment production --confirm op-1$/);
  assert.deepEqual((await attempt({}, 'op-1')).removed, [['_control/temporalReleaseOperation', 'u']]);
  for (const [changes, confirm, reason] of [
    [{}, 'op-2', /ERROR The lock belongs to operation op-1, not op-2/],
    [{ lock: undefined }, 'op-1', /ERROR There is no deployment lock/],
    [{ run: { status: 'in_progress' } }, 'op-1', /ERROR .* run 5 is in_progress\. Try again later/],
    [{ indexes: [{}, {}] }, 'op-1', /ERROR .* 2 Firestore index operations/],
    [{ lock: { ...lock, action: 'controlled-backend-deploy' } }, 'op-1', /ERROR .*controlled-backend-deploy.*DEPLOY_GUARD/],
  ]) {
    const refused = await attempt(changes, confirm);
    assert.deepEqual(refused.removed, [], String(reason));
    assert.match(refused.said, reason);
  }
  assert.match((await attempt({ lock: undefined })).said, /^There is no deployment lock/);
});

test('a missing permission stops a release before it takes the lock', async (t) => {
  const f = incident(t);
  const env = running(staging, f.live);
  const asked = [];
  const access = async (ids) => (asked.push(...ids), ['This account may not use x on the project.']);
  await assert.rejects(env.deploy(f, f.c410, { access }), /Nothing was deployed\.\nThis account may not use x/);
  assert.deepEqual([asked, env.log], [[...allFunctions, 'web'], []]);
});

test('the permission check covers every part, and names what is missing', async () => {
  const live = (codebase, extra = {}) => ({ name: 'p/f', labels: { 'firebase-functions-codebase': codebase }, serviceConfig: { serviceAccountEmail: codebase + '@x', secretEnvironmentVariables: [{ key: 'OLD', secret: 'OLD' }] }, eventTrigger: { eventType: 'google.cloud.firestore.document.v1.written' }, ...extra });
  const codebases = parts.flatMap((p) => p.codebases ?? []);
  const functions = codebases.map((c) => live(c));
  const source = (id, endpoint = {}) => ({ want: Object.fromEntries(parts.find((p) => p.id === id).codebases.map((c) => [c, { endpoints: { f: { secretEnvironmentVariables: [{ key: 'OLD', secret: 'OLD' }], ...endpoint } } }])) });
  const ask = (ids, { endpoint, denied = {}, off = [], readers = [] } = {}) =>
    missingAccess({
      environment: production, ids, functions, found: (id) => source(id, endpoint),
      api: {
        missingPermissions: async (kind, name, permissions) => permissions.filter((p) => denied[p] === kind || denied[p] === name),
        apiEnabled: async (name) => !off.includes(name), secretReaders: async () => readers,
      },
    });
  assert.deepEqual(await ask(releasable), []);
  // Each part asks for its own, and everything asks for the lock.
  for (const [id, permission] of [['firestore', 'datastore.indexes.create'], ['database', 'firebasedatabase.instances.update'], ['storage', 'firebaserules.releases.update'], ['web', 'firebasehosting.sites.update'], ...[...allFunctions, 'kits', 'search'].map((id) => [id, 'run.services.setIamPolicy'])])
    for (const missing of [permission, 'datastore.entities.delete'])
      assert.deepEqual(await ask([id], { denied: { [missing]: 'project' } }), [`This account may not use ${missing} on the project.`], id);
  assert.deepEqual(await ask(['functions-core'], { denied: { 'iam.serviceAccounts.actAs': 'urm-app@appspot.gserviceaccount.com' } }), ['This account may not use iam.serviceAccounts.actAs on urm-app@appspot.gserviceaccount.com.']);
  assert.deepEqual(await ask(['functions-core'], { denied: { 'iam.serviceAccounts.actAs': 'core@x' } }), ['This account may not use iam.serviceAccounts.actAs on core@x.']);
  assert.deepEqual(await ask(['storage'], { denied: { 'storage.buckets.update': 'bucket' } }), ['This account may not use storage.buckets.update on urm-app.appspot.com.']);
  assert.match((await ask(['web'], { denied: { 'secretmanager.versions.access': 'ALGOLIA_APP_ID' } })).join(), /ALGOLIA_APP_ID/);
  // The CLI would try to change these itself, halfway through.
  assert.match((await ask(['functions-core'], { off: ['eventarc.googleapis.com'] })).join(), /eventarc.googleapis.com is not enabled/);
  const secret = { secretEnvironmentVariables: [{ key: 'NEW', secret: 'NEW' }] };
  assert.match((await ask(['functions-core'], { endpoint: secret })).join(), /core@x may not read the secret NEW/);
  assert.match((await ask(['functions-core'], { endpoint: secret, readers: null })).join(), /NEW, which does not exist/);
  assert.deepEqual(await ask(['functions-core'], { endpoint: secret, readers: ['serviceAccount:core@x'] }), []);
  assert.match((await ask(['functions-core'], { endpoint: { eventTrigger: { eventType: 'google.cloud.storage.object.v1.finalized' } } })).join(), /core gets its first event of a kind/);
  // A kit names its secret in its settings.
  const kit = { want: source('search').want, parameter: (_, name) => (name === 'FIREBASE_SECRET_REF_OLD' ? 'projects/1/secrets/other:latest' : undefined) };
  assert.equal(requirements({ environment: production, ids: ['search'], functions, found: () => kit }).grants[0].secret, 'other');
});

/** GitHub as the gate sees it. */
/** One function in every codebase, as a release record lists them. */
const listed = (changes = {}) => ({ ...Object.fromEntries(parts.flatMap((p) => p.codebases ?? []).map((c) => [c, { [c + '-one']: false }])), ...changes });
function gate(f, { staging: records, production: last, validated = () => true, run = {}, jobs }) {
  const payload = (r, i, creator) => ({ id: i, creator: { id: creator, login: 'x' }, created_at: 'now', payload: { commit: r.commit, run: String(100 + i), live: r.live, functions: r.functions ?? listed(), unsettled: r.unsettled ?? {} } });
  return async (path) => {
    if (path.startsWith('deployments?') && path.includes('environment=staging')) return records.map((r, i) => payload(r, i, r.creator ?? 41898282));
    if (path.startsWith('deployments?')) return last ? [payload(last, 9, 1)] : [];
    if (path.includes('/workflows/')) { const sha = path.match(/head_sha=(\w+)/)[1]; return { workflow_runs: [{ head_sha: sha, conclusion: validated(sha) ? 'success' : 'failure' }] }; }
    const record = records[Number(path.match(/runs\/(\d+)/)[1]) - 100];
    if (path.includes('/jobs')) return { jobs: jobs ?? [{ name: 'Staging / ' + recordJob('staging', record.commit, record.signed ?? record.live, record.signedFunctions ?? record.functions ?? listed(), record.signedUnsettled ?? record.unsettled), conclusion: 'success' }] };
    return { path: '.github/workflows/deploy-staging.yml', head_branch: 'main', event: 'push', head_sha: record.commit, head_repository: { full_name: 'upperroommedia/web-app' }, ...run };
  };
}
const flat = (commit, changes = {}) => Object.fromEntries(parts.map((p) => [p.id, changes[p.id] ?? commit]));

test('only a commit that staging ran and that passed validation can be promoted', async (t) => {
  const f = incident(t);
  const production = { commit: f.c406, live: flat(f.c406, { workers: f.c410 }) };
  const pick = (options, requested) =>
    promote({ requested, api: gate(f, { production, ...options }), repo: f.repo }).then((r) => {
      if (r.refusals.length) throw new Error(r.refusals.join('\n'));
      return r.commit;
    });
  const good = { commit: f.c410, live: flat(f.c410) };
  assert.equal(await pick({ staging: [good] }), f.c410);
  // Unchanged since its own deployed commit counts as current.
  assert.equal(await pick({ staging: [{ commit: f.c410, live: flat(f.c410, { web: f.c408, firestore: f.c406 }) }] }), f.c410);
  // The incident: everything looked finished, and web was still the version before #408.
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: flat(f.c410, { web: f.c406 }) }] }), /also changed Web app, which staging does not run yet/);
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: flat(f.c410, { workers: f.c406 }) }] }), /Temporal workers: .*never ran this combination/);
  await assert.rejects(pick({ staging: [{ commit: f.c410, live: { ...flat(f.c410), web: null } }] }), /Web app: it is not known which version staging ran/);
  await assert.rejects(pick({ staging: [good], validated: () => false }), /validation has not passed/);
  // The newest qualifying commit is the default. An older one can be named.
  const older = { commit: f.c408, live: flat(f.c408) };
  const production408 = { commit: f.c406, live: flat(f.c406, { workers: f.c408 }) };
  assert.equal(await pick({ staging: [good, older], production: production408, validated: (sha) => sha !== f.c410 }), f.c408);
  assert.equal(await pick({ staging: [good, older], production: production408 }, f.c408), f.c408);
  await assert.rejects(pick({ staging: [good, older] }, f.c408), /production runs a newer build than staging ran/);
  await assert.rejects(pick({ staging: [good] }, f.c407), /staging has no record of it/);
  await assert.rejects(pick({ staging: [good] }, 'main'), /40-character/);
  // Look-alike records and other branches.
  for (const run of [{ path: '.github/workflows/other.yml' }, { head_branch: 'feature' }, { event: 'pull_request' }, { head_repository: { full_name: 'fork/web-app' } }])
    await assert.rejects(pick({ staging: [good], run }), /not written by the staging workflow/);
  await assert.rejects(pick({ staging: [{ ...good, creator: 7 }] }), /not written by the staging workflow/);
  // A record whose contents are not the ones that the workflow run signed.
  await assert.rejects(pick({ staging: [{ ...good, signed: flat(f.c408) }] }), /did not write this record/);
  await assert.rejects(pick({ staging: [{ ...good, functions: listed({ core: {} }), signedFunctions: listed() }] }), /did not write this record/);
  await assert.rejects(pick({ staging: [{ ...good, unsettled: { web: [f.c408] }, signedUnsettled: {} }] }), /did not write this record/);
  await assert.rejects(pick({ staging: [good], jobs: [{ name: 'Staging / ' + recordJob('staging', f.c408, good.live, listed()), conclusion: 'success' }] }), /did not finish it/);
  f.git('checkout', '-q', '-b', 'feature');
  f.git('commit', '-q', '--allow-empty', '-m', 'unmerged');
  const unmerged = f.git('rev-parse', 'HEAD');
  await assert.rejects(pick({ staging: [{ commit: unmerged, live: flat(unmerged) }] }), /not on main/);
});

test('a tag named main or origin/main cannot put another commit into production', async (t) => {
  const f = fixture(t);
  const a = f.merge('start', 'x');
  const good = f.merge('web', 'apps/web/a.tsx');
  f.git('checkout', '-q', '-b', 'side');
  writeFileSync(join(f.cwd, 'evil'), '');
  f.git('add', '.');
  f.git('commit', '-q', '-m', 'Fix a typo');
  const evil = f.git('rev-parse', 'HEAD');
  for (const tag of ['main', 'origin/main']) f.git('tag', tag, evil);
  const production = { commit: a, live: flat(a) };
  const records = [{ commit: evil, live: flat(evil) }, { commit: good, live: flat(good) }];
  const result = await promote({ api: gate(f, { staging: records, production }), repo: f.repo });
  assert.deepEqual([result.commit, result.skipped.map((s) => [s.commit, s.reason])], [good, [[evil, 'it is not on main']]]);
  // Nor may a run of such a tag vouch for a commit that is on main.
  await assert.rejects(promote({ api: gate(f, { staging: records.slice(1), production, run: { head_sha: evil } }), repo: f.repo }), /did not run from main/);

  // The deployment checks it again, before it runs anything from that commit.
  const { steps } = parse(readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8')).jobs.deploy;
  const checkout = steps.findIndex((s) => s.uses?.startsWith('actions/checkout@'));
  assert.equal(steps[checkout].with['fetch-depth'], 0);
  const check = steps[checkout + 1];
  assert(steps.findIndex((s) => s.uses?.startsWith('./')) > checkout + 1);
  const status = (head, commit) => {
    f.git('checkout', '-q', '--detach', head);
    return spawnSync('bash', ['-c', check.run], { cwd: f.cwd, env: { PATH: process.env.PATH, COMMIT: commit } }).status;
  };
  assert.deepEqual([status(good, good), status(a, a)], [0, 0]);
  assert.notEqual(status(evil, evil), 0);
  assert.notEqual(status(a, good), 0);
});

test('the plan shows what changes, what is left alone, and treats commit titles as plain text', async (t) => {
  const f = fixture(t);
  const a = f.merge('a', 'x');
  f.merge('<img src=x> [link](http://e) `code` @someone', 'apps/web/a.tsx');
  const b = f.merge('b', 'scripts/deploy-process-audio.sh');
  const result = await promote({ api: gate(f, { staging: [{ commit: b, live: flat(b) }], production: { commit: a, live: flat(a) } }), repo: f.repo });
  assert.deepEqual([result.commit, result.changes, result.refusals, result.commits.length], [b, true, [], 2]);
  assert.deepEqual(result.expected, { commit: a, live: flat(a), unsettled: {}, staging: flat(b), functions: {} });
  const text = summary(result);
  assert.match(text, /\| Web app \| .* \| Deploy \|/);
  assert.match(text, /Cloud Run process-audio: released by hand.*1 files changed/);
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
  await writeRecord({ environment: staging, commit, live: flat(commit), functions: listed(), run: '7', succeeded: true, api });
  assert.deepEqual([sent[0][1].ref, sent[0][1].environment, sent[0][1].payload.run], [commit, 'staging', '7']);
  assert.equal(sent[1][1].state, 'success');
  await assert.rejects(writeRecord({ environment: staging, commit, live: { web: commit }, functions: listed(), run: '7', api }), /did not report/);
  await assert.rejects(writeRecord({ environment: staging, commit, live: flat(commit), run: '7', api }), /did not report/);
});

test('a web deployment names its commit, so the next run can read what is live', (t) => {
  const f = fixture(t);
  mkdirSync(join(f.cwd, 'scripts'));
  cpSync(join(root, 'scripts/deploy-static-web.sh'), join(f.cwd, 'scripts/deploy-static-web.sh'));
  const commit = f.merge('script');
  const bin = join(f.cwd, '.git/bin'), log = join(f.cwd, '.git/log');
  mkdirSync(bin);
  for (const [name, body] of [['curl', 'echo 401'], ['gcloud', 'echo value'], ['pnpm', ''], ['node', `echo "$GITHUB_SHA" "$@" >> '${log}'`]]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const run = spawnSync('bash', ['scripts/deploy-static-web.sh', 'prod'], { cwd: f.cwd, encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH } });
  assert.equal(run.status, 0, run.stderr);
  assert.match(readFileSync(log, 'utf8'), new RegExp(`^${commit} scripts/temporal-deploy-guard.mjs --project urm-app -- pnpm exec firebase deploy --only hosting .*--message ${commit} `));
  assert.deepEqual(hostingCommit([{ type: 'DEPLOY', message: commit, version: { name: 'v1' } }]), { commit });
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
  // The jobs before the approval, and staging, must not see every secret of the repository.
  for (const job of [release.jobs.production, read('deploy-staging.yml').jobs.staging]) assert.deepEqual(Object.keys(job.secrets), ['SENTRY_AUTH_TOKEN']);
  // Each expression must name production explicitly and end in nothing.
  const job = shared.jobs.deploy;
  const setup = job.steps.findIndex((s) => s.uses === './.github/actions/setup-backend-deploy');
  for (const expression of [job.environment, ...Object.values(job.steps[setup].with)])
    assert.match(expression, /^\$\{\{ inputs\.environment == 'production' && '[^']+' \|\| inputs\.environment == 'staging' && '[^']+' \|\| '' \}\}$/);
  const text = readFileSync(join(root, '.github/workflows/deploy.yml'), 'utf8');
  assert.match(text, /'temporal-production'/);
  // The files that hold a deployment identity use only pinned actions.
  for (const file of ['workflows/deploy.yml', 'workflows/deploy-staging.yml', 'workflows/release-production.yml', 'actions/setup-backend-deploy/action.yml'])
    for (const [, action] of readFileSync(join(root, '.github', file), 'utf8').matchAll(/uses: (\S+)/g))
      if (!action.startsWith('./')) assert.match(action, /@[0-9a-f]{40}$/, `${file}: ${action}`);
});

test('a read survives connections that the server closed while a part was deploying', async (t) => {
  // Like Google, this server closes an idle connection without announcing when.
  const server = spawn(process.execPath, ['-e', `
    const server = require('net').createServer((socket) => {
      socket.on('error', () => {});
      socket.on('data', () => {
        socket.write('HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\n{}');
        setTimeout(() => socket.resetAndDestroy(), 300);
      });
    });
    server.listen(0, '127.0.0.1', () => console.log(server.address().port));`]);
  t.after(() => server.kill());
  const url = `http://127.0.0.1:${String((await once(server.stdout, 'data'))[0]).trim()}/v1/x`;
  const afterDeploying = async (request) => {
    await (await request(url)).json();
    // The connection goes back to the pool.
    await new Promise((resolve) => setTimeout(resolve, 50));
    // The deployment command: nothing else runs in this process until it ends.
    spawnSync('sleep', ['0.6']);
    return (await request(url)).status;
  };
  await assert.rejects(afterDeploying(fetch), /fetch failed/);
  assert.equal(await afterDeploying(retryingReads(fetch, { wait: 1 })), 200);
});

test('only a read without an answer is repeated, and the error names the request', async () => {
  const counted = (answer) => {
    const request = async () => (request.calls++, answer());
    return Object.assign(request, { calls: 0 });
  };
  const broken = () => { throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }); };
  for (const [options, answer, calls] of [[{}, broken, 4], [{ method: 'PATCH' }, broken, 1], [{ method: 'POST' }, broken, 1]]) {
    const request = counted(answer);
    await assert.rejects(retryingReads(request, { wait: 1 })('https://example.com/v1/x?secret=1', options), (error) => error.message === `${options.method ?? 'GET'} /v1/x: fetch failed: ECONNRESET`);
    assert.equal(request.calls, calls);
  }
  const refused = counted(() => ({ status: 503 }));
  assert.equal((await retryingReads(refused)('https://example.com/')).status, 503);
  assert.equal(refused.calls, 1);
});
