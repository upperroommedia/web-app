// No remote address, credentials, provider code or Firebase state.
import { registerEmptyQueues } from './temporal-request-registration.mjs';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { initializeRequestWorkerRoutes, moveRequestWorkerRoutes } from './temporal-release-request-services.mjs';
const sdk = createRequire(new URL('../apps/temporal-worker/package.json', import.meta.url));
const { TestWorkflowEnvironment } = sdk('@temporalio/testing');
const { Worker, Runtime, DefaultLogger, bundleWorkflowCode } = sdk('@temporalio/worker');
const { Connection } = sdk('@temporalio/client');
Runtime.install({ logger: new DefaultLogger('ERROR') });
const old = process.argv[2],
  next = process.argv[3];
assert(old !== next && [old, next].every((v) => /^[a-f0-9]{40}$/.test(v)));
const env = await TestWorkflowEnvironment.createLocal({
  server: { executable: { type: 'cached-download', version: 'v1.9.1' } },
});
const namespace = env.client.options.namespace;
const workers = [],
  calls = [],
  failures = [];
let conn;
try {
  assert.match(env.connection.options.address, /^(localhost|127[.]0[.]0[.]1):[0-9]+$/);
  conn = await Connection.connect({
    address: env.connection.options.address,
    interceptors: [],
    channelArgs: { 'grpc.enable_retries': 0 },
  });
  const service = conn.workflowService;
  const bundle = await bundleWorkflowCode({
    workflowsPath: sdk.resolve('./src/test-support/independent-activity-workflow.ts'),
    logger: new DefaultLogger('ERROR'),
  });
  const roles = ['controls', 'email', 'images', 'search', 'media', 'orchestration'];
  const first = process.argv.includes('--first-production');
  async function startWorkers() {
    for (const buildId of first ? [next] : [old, next])
      for (const role of roles) {
        const deploymentName =
          'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + (first ? 'production' : 'staging');
        const version = { buildId, deploymentName },
          workflow = ['media', 'orchestration'].includes(role);
        const w = await Worker.create({
          connection: env.nativeConnection,
          namespace,
          taskQueue: 'urm-' + role,
          ...(workflow ? { workflowBundle: { code: bundle.code } } : {}),
          activities: {
            independentActivityMarker: async () => {
              calls.push([buildId, role]);
              return buildId;
            },
          },
          workerDeploymentOptions: { version, useWorkerVersioning: true, defaultVersioningBehavior: 'PINNED' },
          shutdownGraceTime: '2 seconds',
          shutdownForceTime: '80 seconds',
        });
        workers.push({ w, done: w.run().catch((e) => failures.push(e)) });
        for (let i = 0; ; ++i) {
          try {
            const r = await service.describeWorkerDeploymentVersion({ namespace, deploymentVersion: version });
            if (r.workerDeploymentVersionInfo?.taskQueueInfos?.length === (workflow ? 2 : 1)) break;
          } catch (e) {
            if (e.code !== 5) throw e;
          }
          if (i === 200) throw new Error('Registration timeout ' + role);
          await sleep(100);
        }
        if (buildId === old) {
          const { conflictToken } = await service.describeWorkerDeployment({ namespace, deploymentName });
          await service.setWorkerDeploymentCurrentVersion({
            namespace,
            deploymentName,
            buildId,
            identity: 'rehearsal',
            conflictToken,
          });
        }
      }
  }
  let paused = first;
  const start = async (wait = false, role = 'controls', queue = 'orchestration') => {
    assert(!paused);
    const h = await env.client.workflow.start('independentActivityProbe', {
      taskQueue: 'urm-' + queue,
      workflowId: randomUUID(),
      args: ['urm-' + role, wait],
      workflowExecutionTimeout: '2 minutes',
    });
    if (wait) assert.equal(await h.query('independentProbeReady'), true);
    return h;
  };
  const pin = async (h, build) =>
    assert.equal((await h.describe()).raw.workflowExecutionInfo.versioningInfo.deploymentVersion.buildId, build);
  const route = first ? initializeRequestWorkerRoutes : moveRequestWorkerRoutes;
  const move = async (from, to, inject) => {
    paused = true;
    const records = new Map(),
      operationId = randomUUID();
    let interrupted = false;
    const args = {
      from,
      to,
      operationId,
      service,
      namespace,
      guard: async () => {
        assert(paused);
        assert.equal(failures.length, 0);
      },
      journal: async (k, v) => {
        assert(!records.has(k));
        records.set(k, v);
      },
      readAttempt: async (k) => records.get(k),
    };
    if (inject) {
      await assert.rejects(
        route({
          ...args,
          service: new Proxy(service, {
            get(t, k) {
              if (k !== 'setWorkerDeploymentCurrentVersion') return t[k].bind(t);
              return async (request) => {
                const response = await t[k](request);
                if (records.size === 3) {
                  interrupted = true;
                  throw Error('lost reply');
                }
                return response;
              };
            },
          }),
        }),
        /lost reply/
      );
      assert(interrupted);
      await assert.rejects(start());
      assert.equal(records.size, 3);
    }
    const moved = await route(args);
    assert.equal(moved.length, 6);
    assert.equal(records.size, 6);
    paused = false;
    console.log('verified six routes', to.slice(0, 12), interrupted ? 'after lost reply' : '');
  };
  if (first) {
    const receipt = await registerEmptyQueues({
      connection: conn,
      namespace,
      buildId: next,
      operationId: randomUUID(),
      checkWindow: async () => {
        assert(paused);
        assert.equal(workers.length, 0);
      },
    });
    assert.equal(receipt.phase, 'registered-unrouted');
    await move(null, next, true);
    assert.equal(calls.length, 0);
    await startWorkers();
    for (const role of roles) assert.equal(await (await start(false, role)).result(), next);
    assert.equal(await (await start(false, 'media', 'media')).result(), next);
    assert.equal(calls.length, 7);
    assert.deepEqual(failures, []);
    console.log('Initial registration recovered all six production-shaped routes and executed seven activities.');
  } else {
    await startWorkers();
    const protectedRun = await start(true);
    await move(old, next, true);
    await pin(protectedRun, old);
    const candidate = await start(true, 'images', 'media');
    for (const role of roles) assert.equal(await (await start(false, role)).result(), next);
    await move(next, old, false);
    await pin(protectedRun, old);
    await pin(candidate, next);
    for (const h of [protectedRun, candidate]) {
      await h.signal('releaseIndependentProbe');
      assert.equal(await h.result(), old);
    }
    assert.equal(await (await start()).result(), old);
    assert.equal(calls.length, 9);
    assert.deepEqual(failures, []);
    console.log('Rollback preserved both pinned runs and executed nine activities exactly once.');
  }
} finally {
  for (const { w } of workers) if (w.getStatus().runState === 'RUNNING') w.shutdown();
  await Promise.all(workers.map((x) => x.done));
  await conn?.close();
  await env.teardown();
}
