// Initial registration only. No workflow/activity implementations, completion RPCs,
// routing changes, background loops or recurring wakes are available to this probe.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
const domains = ['accounts', 'bundles', 'emails', 'images', 'media', 'publishing', 'search'];

export function assertRegistrationWindow({ control, state, operation, platform, expiresAt }, now = Date.now()) {
  assert.equal(platform.workerHosting, 'cloud-run-request-services');
  assert.equal(platform.firebaseProjectId, 'urm-app');
  assert.equal(platform.temporalNamespace, 'urm-app.qwejt');
  assert.match(platform.workerBuildId, /^[a-f0-9]{40}$/);
  assert.match(platform.releaseId, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(control.releaseId, platform.releaseId);
  assert.equal(state.releaseId, platform.releaseId);
  assert.equal(operation.releaseId, platform.releaseId);
  assert.equal(operation.action, 'workers-ready');
  assert.match(operation.operationId, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(state.compatibilityCommit, platform.workerBuildId);
  assert.equal(state.phase, 'provider-usage-ready');
  assert(Number.isSafeInteger(control.revision) && control.revision === state.controlRevision);
  assert.equal(control.admission, 'paused');
  assert.deepEqual(Object.keys(control.domains).sort(), domains);
  for (const domain of domains) {
    assert.equal(control.domains[domain].owner, 'legacy');
    assert.equal(control.domains[domain].admission, 'paused');
  }
  assert(Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + 120000);
}

export async function registerEmptyQueues({ connection, namespace, buildId, operationId, checkWindow }) {
  assert(['default', 'urm-app.qwejt'].includes(namespace));
  assert.match(buildId, /^[a-f0-9]{40}$/);
  assert.match(operationId, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const service = connection.workflowService;
  const deadline = Date.now() + 30000;
  const entries = roles.map((role) => ({
    taskQueue: { name: 'urm-' + role, kind: 1 },
    deploymentOptions: {
      deploymentName: 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'production',
      buildId,
      workerVersioningMode: 2,
    },
    identity: 'initial-registration-' + operationId + '-' + role,
    namespace,
  }));
  const guard = async () => {
    const window = await checkWindow();
    if (namespace === 'default') assert.match(connection.options.address, /^(localhost|127[.]0[.]0[.]1):[0-9]+$/);
    else {
      assertRegistrationWindow(window);
      assert.equal(window.platform.workerBuildId, buildId);
      assert.equal(window.operation.operationId, operationId);
      assert(window.expiresAt > deadline);
    }
    const active = await service.listWorkflowExecutions({ namespace, query: "ExecutionStatus='Running'", pageSize: 1 });
    assert(!active.executions?.length && !active.nextPageToken?.length, 'Namespace has active workflows');
    const deployments = await service.listWorkerDeployments({ namespace, pageSize: 100 });
    assert(!deployments.nextPageToken?.length);
    for (const deployment of deployments.workerDeployments ?? []) {
      assert(
        entries.some((e) => e.deploymentOptions.deploymentName === deployment.name),
        'Unrecognized deployment'
      );
      const { workerDeploymentInfo: info } = await service.describeWorkerDeployment({
        namespace,
        deploymentName: deployment.name,
      });
      assert.equal(info.routingConfig.currentVersion, '__unversioned__');
      assert(
        !info.routingConfig.currentDeploymentVersion &&
          !info.routingConfig.rampingVersion &&
          !info.routingConfig.rampingDeploymentVersion &&
          !info.lastModifierIdentity
      );
      assert.equal(info.versionSummaries.length, 1);
      assert.equal(info.versionSummaries[0].deploymentVersion.buildId, buildId);
    }
  };
  const abort = new AbortController();
  const calls = [];
  try {
    await connection.withDeadline(deadline, async () => {
      await guard();
      for (const e of entries) {
        const status = await service.describeTaskQueue({
          namespace,
          taskQueue: e.taskQueue,
          apiMode: 1,
          reportStats: true,
          reportPollers: true,
          versions: { allActive: true, unversioned: true },
          taskQueueTypes: [1, 2],
        });
        const queues = Object.values(status.versionsInfo ?? {}).flatMap((v) => Object.values(v.typesInfo ?? {}));
        assert(
          queues.length && queues.every((q) => !q.pollers?.length && Number(q.stats?.approximateBacklogCount) === 0),
          'Queue not empty or unknown'
        );
      }
      await guard();
      for (const e of entries) {
        const methods = ['pollActivityTaskQueue'];
        if (['urm-orchestration', 'urm-media'].includes(e.taskQueue.name)) methods.push('pollWorkflowTaskQueue');
        for (const method of methods) {
          const call = connection.withAbortSignal(abort.signal, () => service[method](e));
          calls.push(call);
          call.catch(() => {}); // settle all calls below, including cancellation
        }
      }
      for (;;) {
        assert(Date.now() < deadline - 500, 'Registration timed out');
        await delay(250);
        await guard();
        const ready = await Promise.all(
          entries.map(async (e) => {
            try {
              const { workerDeploymentVersionInfo: v } = await service.describeWorkerDeploymentVersion({
                namespace,
                deploymentVersion: { deploymentName: e.deploymentOptions.deploymentName, buildId },
              });
              assert.equal(v.deploymentVersion.buildId, buildId);
              assert(v.taskQueueInfos.every((q) => q.name === e.taskQueue.name));
              const types = v.taskQueueInfos.map((q) => q.type).sort();
              return types.join(',') === (['urm-media', 'urm-orchestration'].includes(e.taskQueue.name) ? '1,2' : '2');
            } catch (error) {
              if (error.code === 5) return false;
              throw error;
            }
          })
        );
        if (ready.every(Boolean)) break;
      }
    });
  } finally {
    abort.abort();
    const settled = await Promise.allSettled(calls);
    for (const result of settled) {
      if (result.status === 'fulfilled') assert(!result.value.taskToken?.length, 'Unexpected work during registration');
      else if (result.reason.code !== 1) throw result.reason;
    }
  }
  return { phase: 'registered-unrouted', buildId, operationId, queues: entries.map((e) => e.taskQueue.name) };
}
