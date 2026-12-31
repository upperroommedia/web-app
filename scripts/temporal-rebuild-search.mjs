#!/usr/bin/env node
// Operator only. Compares one search index with Firestore, and with --apply starts one rebuild of it.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { lstatSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const sha = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code) => Object.assign(new Error(code), { code });
const FINISHED = ['succeeded', 'failed', 'cancelled', 'superseded'];
const usage =
  'Usage: temporal-rebuild-search.mjs --project PROJECT --index INSTANCE --config PRIVATE_FILE [--approve-removals COUNT] [--apply]';

export function parseRebuildArgs(args) {
  const values = {};
  const flags = ['--project', '--index', '--config', '--approve-removals'];
  const input = args.filter((arg) => arg !== '--apply');
  for (let i = 0; i < input.length; i += 2) {
    if (!flags.includes(input[i]) || !input[i + 1] || values[input[i]]) throw fail('SEARCH_REBUILD_OPTIONS_INVALID');
    values[input[i]] = input[i + 1];
  }
  const approved = values['--approve-removals'];
  if (
    !['urm-app', 'urm-app-staging'].includes(values['--project']) ||
    !/^[a-z]+-index$/.test(values['--index'] ?? '') ||
    !values['--config'] ||
    (approved !== undefined && !/^\d{1,6}$/.test(approved)) ||
    args.length - input.length > 1
  )
    throw fail('SEARCH_REBUILD_OPTIONS_INVALID');
  return {
    projectId: values['--project'],
    instanceId: values['--index'],
    configPath: values['--config'],
    ...(approved === undefined ? {} : { maxRemovals: Number(approved) }),
    apply: args.includes('--apply'),
  };
}

/** The same code the worker uses, so that the dry run counts what a rebuild would do. */
export function loadRebuildModules() {
  const load = createRequire(resolve(root, 'package.json'));
  load('ts-node').register({ project: resolve(root, 'functions/tsconfig.json'), transpileOnly: true });
  load('tsconfig-paths').register({
    baseUrl: resolve(root, 'functions'),
    paths: {
      '@upperroom/contracts/*': ['../packages/contracts/*'],
      '@upperroom/shared/*': ['../packages/shared/*'],
      '@upperroom/orchestration/*': ['../packages/orchestration/src/*'],
    },
  });
  return {
    ...load('./function-kits/firestore-algolia-search/src/algolia-session.ts'),
    ...load('./function-kits/firestore-algolia-search/src/failures.ts'),
    ...load('./apps/temporal-worker/src/activities/search/stale-records.ts'),
    ...load('./apps/temporal-worker/src/runtime/search-config.ts'),
    ...load('./packages/orchestration/src/job-store.ts'),
  };
}

/** Why a rebuild cannot start now, or undefined. Checked again inside the admission transaction. */
export function rebuildBlocker({ control, state, active }, workerHasRebuild) {
  const search = control?.domains?.search;
  if (control?.schemaVersion !== 1 || search?.owner !== 'temporal') return 'SEARCH_REBUILD_NOT_OWNED_BY_TEMPORAL';
  if (control.admission !== 'open' || search.admission !== 'open' || state?.phase !== 'complete')
    return 'SEARCH_REBUILD_RELEASE_IN_PROGRESS';
  if (state.releaseId !== control.releaseId || !/^[a-f0-9]{40}$/.test(state.workerBuildId ?? ''))
    return 'SEARCH_REBUILD_RELEASE_STATE_INVALID';
  if (!workerHasRebuild(state.workerBuildId)) return 'SEARCH_REBUILD_WORKER_TOO_OLD';
  if (active && !FINISHED.includes(active.state)) return 'SEARCH_REBUILD_ALREADY_ACTIVE';
  return undefined;
}

export function createRebuild(db, options, config, modules, { workerHasRebuild, requestId = randomUUID() }) {
  const entity = { type: 'maintenance', id: sha(`${options.instanceId}:backfill`) };
  const entityRef = db
    .collection('durableJobEntities')
    .doc(modules.durableEntityKey(options.projectId, entity, 'search.backfill'));
  async function readGate(read) {
    const [control, state, owner] = await Promise.all(
      [db.doc('_control/temporalRelease'), db.doc('_control/temporalReleaseState'), entityRef].map(read)
    );
    const activeId = owner.data()?.activeJobId;
    const active = activeId ? (await read(db.collection('durableJobs').doc(activeId))).data() : undefined;
    return { control: control.data(), state: state.data(), active, generation: Number(owner.data()?.generation ?? 0) };
  }
  return {
    /** Reads only. */
    async inspect() {
      if (config.recordPolicy === 'empty-private') throw fail('SEARCH_REBUILD_INDEX_MUST_STAY_EMPTY');
      const gate = await readGate((ref) => ref.get());
      const session = modules.createAlgoliaSession({
        appId: config.appId,
        apiKey: config.writeKey,
        budgetMs: 600_000,
      });
      try {
        const [documents, failures, { indexed, stale }] = await Promise.all([
          db.collection(config.collectionPath).count().get(),
          modules.listFailures(db, options.instanceId),
          modules.findStaleRecords(db, config, session.client, session.check),
        ]);
        const limit = modules.removalLimit(indexed, options.maxRemovals);
        return {
          projectId: options.projectId,
          instanceId: options.instanceId,
          indexName: config.indexName,
          documents: documents.data().count,
          indexed,
          staleRecords: stale.length,
          staleExamples: stale.slice(0, 20),
          failedDocuments: failures.length,
          removalLimit: limit,
          blocker:
            rebuildBlocker(gate, workerHasRebuild) ??
            (stale.length > limit ? 'SEARCH_REBUILD_REMOVALS_NEED_APPROVAL' : null),
        };
      } finally {
        session.close();
      }
    },
    async start() {
      const jobId = `job-${sha(JSON.stringify([options.projectId, options.instanceId, requestId])).slice(0, 48)}`;
      const ref = { projectId: options.projectId, jobId };
      const store = modules.createDurableJobStore({ firestore: db, projectId: options.projectId });
      await db.runTransaction(async (tx) => {
        const gate = await readGate((each) => tx.get(each));
        const blocker = rebuildBlocker(gate, workerHasRebuild);
        if (blocker) throw fail(blocker);
        store.createInTransaction(tx, {
          ref,
          kind: 'search.backfill',
          entity,
          actorUid: 'system:search',
          requestId: `search-rebuild-${requestId}`,
          payload: {
            instanceId: options.instanceId,
            ...(options.maxRemovals === undefined ? {} : { maxRemovals: options.maxRemovals }),
          },
          generation: gate.generation + 1,
          createdAt: Date.now(),
          dispatch: {
            ref,
            workflowId: `search:${options.projectId}:${jobId}`,
            workflowType: 'SearchRebuild',
            taskQueue: 'urm-orchestration',
            startArgs: { ref },
          },
        });
      });
      return ref;
    },
  };
}

/** Without --apply this only reports. */
export async function runRebuild(options, rebuild) {
  const report = await rebuild.inspect();
  if (!options.apply) return { mode: 'dry-run', ...report };
  if (report.blocker) throw Object.assign(fail(report.blocker), { report });
  return { mode: 'started', ...report, job: await rebuild.start() };
}

function deployedWorkerHasRebuild(commit) {
  try {
    const index = execFileSync('git', ['show', `${commit}:apps/temporal-worker/src/workflows/index.ts`], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /\bSearchRebuild\b/.test(index);
  } catch {
    throw fail('SEARCH_REBUILD_WORKER_COMMIT_UNKNOWN'); // Fetch the deployed commit, then try again.
  }
}

async function main() {
  const options = parseRebuildArgs(process.argv.slice(2));
  if (Object.entries(process.env).some(([name, value]) => name.includes('EMULATOR') && value))
    throw fail('SEARCH_REBUILD_EMULATOR_FORBIDDEN');
  const file = lstatSync(options.configPath);
  if (!file.isFile() || (file.mode & 0o077) !== 0) throw fail('SEARCH_REBUILD_CONFIG_MUST_BE_PRIVATE');
  const modules = loadRebuildModules();
  let configurations;
  try {
    configurations = modules.validateSearchConfigurations(
      JSON.parse(readFileSync(options.configPath, 'utf8')),
      options.projectId
    );
  } catch {
    throw fail('SEARCH_REBUILD_CONFIG_INVALID'); // A parse error can quote the key.
  }
  const config = configurations[options.instanceId];
  if (!config) throw fail('SEARCH_REBUILD_INDEX_UNKNOWN');
  const { firebaseAdmin } = await import('./temporal-release-lib.mjs');
  const { firestore } = firebaseAdmin(options.projectId);
  try {
    const rebuild = createRebuild(firestore, options, config, modules, { workerHasRebuild: deployedWorkerHasRebuild });
    console.log(JSON.stringify(await runRebuild(options, rebuild), null, 2));
  } finally {
    await firestore.terminate();
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch((error) => {
    // Codes only: provider and parse errors can contain credentials.
    if (error.report) console.error(JSON.stringify(error.report, null, 2));
    const code = String(error.code ?? '');
    console.error(/^Search[A-Za-z]+$|^SEARCH_REBUILD_/.test(code) ? code : 'SEARCH_REBUILD_FAILED');
    if (code === 'SEARCH_REBUILD_OPTIONS_INVALID') console.error(usage);
    process.exitCode = 1;
  });
