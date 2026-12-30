// Offline release rehearsal. Real Temporal server, production queue choices and
// bundle workflow. No Google credentials, Firebase writes or provider calls.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { BUNDLE_TYPES, pulseRequestBootstrap } from './temporal-bootstrap-bundles.mjs';
const sdk = createRequire(new URL('../apps/temporal-worker/package.json', import.meta.url));
const { TestWorkflowEnvironment } = sdk('@temporalio/testing');
const { Worker, Runtime, DefaultLogger, bundleWorkflowCode } = sdk('@temporalio/worker');
const { Context } = sdk('@temporalio/activity');
Runtime.install({ logger: new DefaultLogger('ERROR') });
const source = readFileSync(new URL('../ops/temporal/request-workers/service.cjs', import.meta.url), 'utf8');
const projectId = 'urm-app',
  releaseId = randomUUID(),
  workerBuildId = 'a'.repeat(40);
const roles = ['controls', 'orchestration'];
const platform = {
  workerHosting: 'cloud-run-request-services',
  firebaseProjectId: projectId,
  releaseId,
  workerBuildId,
  workers: roles.map((role) => ({
    role,
    uri: 'https://urm-http-' + role + '-' + workerBuildId.slice(0, 12) + '-yshbijirxq-uc.a.run.app',
  })),
};
const programs = roles.map((role) =>
  runInNewContext(
    source.slice(0, source.indexOf('const server = createServer')) + '\n({bootstrapTargets,bootstrapActivities})',
    { require: sdk, process: { env: { FIREBASE_PROJECT_ID: projectId, TEMPORAL_TASK_QUEUES: 'urm-' + role } } }
  )
);
const targets = programs[0].bootstrapTargets(releaseId);
assert.deepEqual(
  Array.from(targets, (t) => t.type),
  BUNDLE_TYPES
);
const env = await TestWorkflowEnvironment.createLocal({
  server: { executable: { type: 'cached-download', version: 'v1.9.1' } },
});
const running = [],
  workers = [],
  calls = new Map();
try {
  assert.match(env.connection.options.address, /^(localhost|127[.]0[.]0[.]1):[0-9]+$/);
  const bundle = await bundleWorkflowCode({
    workflowsPath: sdk.resolve('./src/workflows/bundles/index.ts'),
    logger: new DefaultLogger('ERROR'),
  });
  let deny = true;
  const activities = {
    resolveLatestBundleJob: async (ref) => ref,
    beginDurableJob: async (ref) => {
      assert(!calls.has(ref.jobId));
      calls.set(ref.jobId, ['begin']);
    },
    regenerateBundle: async (ref) => {
      calls.get(ref.jobId).push('bundle');
    },
    finishDurableJob: async (ref, status) => {
      calls.get(ref.jobId).push(status);
    },
  };
  await pulseRequestBootstrap(
    platform,
    { releaseId, projectId },
    Array.from(targets, (t) => t.jobId),
    () => 'local-only',
    async (url) => {
      const index = platform.workers.findIndex((w) => url === w.uri + '/bootstrap');
      assert(index >= 0);
      const restricted = programs[index].bootstrapActivities(
        activities,
        targets,
        async () => {
          if (deny && index === 1) {
            deny = false;
            throw Error('transient release fence read failure');
          }
        },
        () => Context.current().info.workflowExecution.workflowId
      );
      const worker = await Worker.create({
        connection: env.nativeConnection,
        namespace: env.client.options.namespace,
        taskQueue: 'urm-' + roles[index],
        workflowBundle: index === 1 ? bundle : undefined,
        activities: restricted,
      });
      workers.push(worker);
      running.push(worker.run());
      return { status: 204 };
    }
  );
  const executions = await Promise.all(
    targets.map(async (t) => {
      const ref = { jobId: t.jobId, projectId };
      const h = await env.client.workflow.signalWithStart('bundlesWorkflow', {
        taskQueue: 'urm-orchestration',
        workflowId: t.workflowId,
        args: [ref],
        signal: 'requestBundleRegeneration',
        signalArgs: [ref],
        workflowExecutionTimeout: '80 seconds',
      });
      await h.signal('requestBundleRegeneration', ref);
      return h.result();
    })
  );
  assert.equal(executions.length, 6);
  assert.equal(deny, false);
  for (const t of targets) assert.deepEqual(calls.get(t.jobId), ['begin', 'bundle', 'succeeded']);
  console.log('Six production-routed bundles completed once after duplicate signals and a transient activity failure.');
} finally {
  for (const w of workers) if (w.getState() === 'RUNNING') w.shutdown();
  await Promise.allSettled(running);
  await env.teardown();
}
