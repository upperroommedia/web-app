import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  createRebuild,
  loadRebuildModules,
  parseRebuildArgs,
  rebuildBlocker,
  runRebuild,
} from './temporal-rebuild-search.mjs';

const modules = loadRebuildModules();
const build = 'a'.repeat(40);
const gate = () => ({
  control: {
    schemaVersion: 1,
    releaseId: 'r',
    admission: 'open',
    domains: { search: { owner: 'temporal', admission: 'open' } },
  },
  state: { releaseId: 'r', phase: 'complete', workerBuildId: build },
});
const config = {
  projectId: 'urm-app',
  appId: 'app',
  indexName: 'sermons',
  collectionPath: 'sermons',
  writeKey: 'PRIVATE-KEY-CANARY',
  altObjectId: '',
  transformFunction: '',
};
const options = { projectId: 'urm-app', instanceId: 'sermons-index', apply: false };

/** Only the parts of Firestore this command uses. Transactions commit together. */
function world({ documents = ['a', 'b'], indexed = ['a', 'b'], failures = [] } = {}) {
  const data = new Map([
    ['_control/temporalRelease', gate().control],
    ['_control/temporalReleaseState', gate().state],
    ...documents.map((id) => [`sermons/${id}`, { title: id }]),
    ...failures.map((id) => [
      `_searchSyncFailures/sermons-index:${id}`,
      { instanceId: 'sermons-index', documentId: id },
    ]),
  ]);
  const snapshot = (path) => ({
    id: path.split('/').at(-1),
    exists: data.has(path),
    data: () => data.get(path),
    get: (field) => data.get(path)?.[field],
  });
  const ref = (path) => ({ path, get: async () => snapshot(path) });
  const rows = (name) => [...data.keys()].filter((path) => path.startsWith(`${name}/`));
  const db = {
    doc: ref,
    collection: (name) => ({
      doc: (id) => ref(`${name}/${id}`),
      count: () => ({ get: async () => ({ data: () => ({ count: rows(name).length }) }) }),
      where: () => ({ select: () => ({ get: async () => ({ docs: rows(name).map(snapshot) }) }) }),
    }),
    getAll: async (...refs) => refs.filter((each) => each.path).map((each) => snapshot(each.path)),
    runTransaction: async (run) => {
      const writes = [];
      const put = (each, value) => writes.push([each.path, value]);
      const result = await run({ get: (each) => each.get(), create: put, set: put });
      for (const [path, value] of writes) data.set(path, value);
      return result;
    },
  };
  const hits = indexed.map((objectID) => ({ objectID }));
  const fake = {
    ...modules,
    createAlgoliaSession: () => ({ client: { browse: async () => ({ hits }) }, check() {}, close() {} }),
  };
  const jobs = () => rows('durableJobs').map((path) => data.get(path));
  const run = (patch = {}, workerHasRebuild = () => true) => {
    const input = { ...options, ...patch };
    return runRebuild(input, createRebuild(db, input, config, fake, { workerHasRebuild }));
  };
  return { data, db, jobs, run };
}

test('without --apply it only reports, including how many records would be removed', async () => {
  const w = world({ indexed: ['a', 'b', 'ghost'], failures: ['b'] });
  const before = structuredClone([...w.data]);
  const report = await w.run();
  assert.deepEqual(report, {
    mode: 'dry-run',
    projectId: 'urm-app',
    instanceId: 'sermons-index',
    indexName: 'sermons',
    documents: 2,
    indexed: 3,
    staleRecords: 1,
    staleExamples: ['ghost'],
    failedDocuments: 1,
    removalLimit: 0,
    blocker: 'SEARCH_REBUILD_REMOVALS_NEED_APPROVAL',
  });
  assert.deepEqual([...w.data], before);
  assert.doesNotMatch(JSON.stringify(report), /CANARY/);
  assert.equal((await w.run({ maxRemovals: 1 })).blocker, null);
});
test('--apply admits exactly one SearchRebuild job, and a second one is refused until it ends', async () => {
  const w = world();
  const { job } = await w.run({ apply: true, maxRemovals: 7 });
  const [stored] = w.jobs();
  assert.equal(stored.jobId, job.jobId);
  assert.equal(stored.kind, 'search.backfill');
  assert.equal(stored.state, 'queued');
  assert.deepEqual(w.data.get(`durableJobIntents/${job.jobId}`).payload, {
    instanceId: 'sermons-index',
    maxRemovals: 7,
  });
  assert.deepEqual(w.data.get(`durableJobOutbox/${job.jobId}`).dispatch, {
    ref: job,
    workflowId: `search:urm-app:${job.jobId}`,
    workflowType: 'SearchRebuild',
    taskQueue: 'urm-orchestration',
    startArgs: { ref: job },
  });
  for (const state of ['queued', 'running', 'needs_attention', 'cancel_requested']) {
    stored.state = state;
    await assert.rejects(w.run({ apply: true }), { code: 'SEARCH_REBUILD_ALREADY_ACTIVE' });
  }
  assert.equal(w.jobs().length, 1);
  stored.state = 'cancelled';
  await w.run({ apply: true });
  assert.deepEqual(
    w.jobs().map((each) => each.generation),
    [1, 2]
  );
});
test('too many stale records need an explicit number', async () => {
  const ghosts = Array.from({ length: 60 }, (_, i) => `ghost${i}`);
  const w = world({ indexed: ['a', 'b', ...ghosts] });
  await assert.rejects(w.run({ apply: true }), (error) => {
    assert.equal(error.code, 'SEARCH_REBUILD_REMOVALS_NEED_APPROVAL');
    assert.equal(error.report.staleRecords, 60);
    return true;
  });
  assert.equal(w.jobs().length, 0);
  assert.equal((await w.run({ apply: true, maxRemovals: 60 })).mode, 'started');
});
test('it will not start during a release, for another owner, or on a worker without this workflow', async () => {
  const cases = [
    ['SEARCH_REBUILD_NOT_OWNED_BY_TEMPORAL', (g) => (g.control.domains.search.owner = 'legacy')],
    ['SEARCH_REBUILD_RELEASE_IN_PROGRESS', (g) => (g.control.admission = 'paused')],
    ['SEARCH_REBUILD_RELEASE_IN_PROGRESS', (g) => (g.control.domains.search.admission = 'paused')],
    ['SEARCH_REBUILD_RELEASE_IN_PROGRESS', (g) => (g.state.phase = 'ownership-changed')],
    ['SEARCH_REBUILD_RELEASE_STATE_INVALID', (g) => (g.state.releaseId = 'other')],
    ['SEARCH_REBUILD_RELEASE_STATE_INVALID', (g) => delete g.state.workerBuildId],
  ];
  for (const [code, change] of cases) {
    const g = gate();
    change(g);
    assert.equal(
      rebuildBlocker(g, () => true),
      code
    );
  }
  assert.equal(
    rebuildBlocker(gate(), (commit) => commit !== build),
    'SEARCH_REBUILD_WORKER_TOO_OLD'
  );
  assert.equal(
    rebuildBlocker(gate(), () => true),
    undefined
  );
});
test('a release that begins after the check still stops the rebuild', async () => {
  const w = world();
  const rebuild = createRebuild(w.db, options, config, modules, { workerHasRebuild: () => true });
  w.data.get('_control/temporalRelease').admission = 'paused';
  await assert.rejects(rebuild.start(), { code: 'SEARCH_REBUILD_RELEASE_IN_PROGRESS' });
  assert.equal(w.jobs().length, 0);
});
test('the private index that must stay empty is refused', async () => {
  const rebuild = createRebuild(world().db, options, { ...config, recordPolicy: 'empty-private' }, modules, {});
  await assert.rejects(rebuild.inspect(), { code: 'SEARCH_REBUILD_INDEX_MUST_STAY_EMPTY' });
});
test('arguments: a dry run unless --apply is given, and nothing unexpected is accepted', () => {
  const base = ['--project', 'urm-app', '--index', 'sermons-index', '--config', '/private.json'];
  assert.equal(parseRebuildArgs(base).apply, false);
  assert.equal(parseRebuildArgs([...base, '--approve-removals', '0', '--apply']).maxRemovals, 0);
  for (const args of [
    [],
    base.slice(0, 4),
    [...base, '--force'],
    [...base, '--apply', '--apply'],
    [...base, '--approve-removals', '-1'],
    [...base, '--project', 'urm-app'],
    base.with(1, 'other'),
    base.with(3, '../x'),
  ])
    assert.throws(() => parseRebuildArgs(args), { code: 'SEARCH_REBUILD_OPTIONS_INVALID' });
});
test('the command refuses emulators and a config file that others can read, and prints no key', () => {
  const directory = mkdtempSync(join(tmpdir(), 'search-rebuild-'));
  const file = join(directory, 'instances.json');
  const run = (env = {}) =>
    spawnSync(
      process.execPath,
      [
        fileURLToPath(new URL('./temporal-rebuild-search.mjs', import.meta.url)),
        ...['--project', 'urm-app', '--index', 'sermons-index', '--config', file],
      ],
      { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }
    );
  try {
    writeFileSync(file, '{"writeKey": PRIVATE-KEY-CANARY', { mode: 0o600 });
    assert.match(run({ FIRESTORE_EMULATOR_HOST: '127.0.0.1:1' }).stderr, /^SEARCH_REBUILD_EMULATOR_FORBIDDEN$/m);
    const invalid = run();
    assert.match(invalid.stderr, /^SEARCH_REBUILD_CONFIG_INVALID$/m);
    assert.doesNotMatch(invalid.stderr + invalid.stdout, /CANARY/);
    assert.equal(invalid.status, 1);
    chmodSync(file, 0o640);
    assert.match(run().stderr, /^SEARCH_REBUILD_CONFIG_MUST_BE_PRIVATE$/m);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test('nothing else in the repository can start a rebuild', () => {
  const found = spawnSync(
    'git',
    [
      'grep',
      '-lE',
      "workflowType: '(SearchRebuild|SearchBackfill)'|afterFirstDeploy\\(|afterRedeploy\\(",
      '--',
      '*.ts',
      '*.mjs',
      '*.cjs',
      ':!*test*',
    ],
    { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' }
  )
    .stdout.trim()
    .split('\n')
    .filter(Boolean);
  // The bootstrap is part of a reviewed staging cutover, and it is run by its operator.
  assert.deepEqual(
    found.filter((file) => file !== 'scripts/temporal-rebuild-search.mjs'),
    ['scripts/temporal-bootstrap-search.mjs']
  );
});
