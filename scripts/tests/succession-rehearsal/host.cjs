// One role service of one build: the built activities and Workflow bundle of its tree.
const path = require('node:path');
const { openTree } = require('./tree.cjs');
const [root, buildId, role, address, projectId] = process.argv.slice(2);
const tree = openTree(root);
const { NativeConnection, Worker, Runtime, DefaultLogger } = tree.worker('@temporalio/worker');
const { Client, Connection } = tree.worker('@temporalio/client');

// Workers hide the reason of a failure from Temporal. Report it here, then hide it again.
const safe = tree.built('runtime/safe-activities.js');
const hide = safe.safeActivities;
safe.safeActivities = (activities, ...rest) =>
  hide(
    Object.fromEntries(
      Object.entries(activities).map(([name, run]) => [
        name,
        async (...args) => {
          try {
            return await run(...args);
          } catch (e) {
            process.send?.({ activity: name, buildId, reason: String(e.message ?? e).slice(0, 300), code: e.code, at: String(e.stack).split('\n').slice(1, 4).join(' ') });
            throw e;
          }
        },
      ])
    ),
    ...rest
  );

async function main() {
  Runtime.install({ logger: new DefaultLogger('ERROR') });
  const connection = await NativeConnection.connect({ address });
  const client = new Client({ connection: await Connection.connect({ address }) });
  const queue = 'urm-' + role;
  // Mail and search need private configuration and take no part in this rehearsal.
  const { queues } = ['email', 'search'].includes(role)
    ? { queues: { [queue]: { unused: async () => {} } } }
    : tree.built('runtime/activities.js').createRuntimeActivities(projectId, [queue], client, { instanceId: process.pid + '-' + role, buildId });
  // A test can hold a named activity until the parent lets it go.
  const held = new Map();
  let hold;
  const activities = Object.fromEntries(
    Object.entries(queues[queue]).map(([name, run]) => [
      name,
      async (...args) => {
        process.send?.({ activity: name, buildId });
        if (hold === name) await new Promise((go) => held.set(name, go));
        try {
          const result = await run(...args);
          process.send?.({ activity: name, buildId, state: result?.state, code: result?.code });
          return result;
        } catch (e) {
          process.send?.({ activity: name, buildId, failed: String(e.cause?.message ?? e.message).slice(0, 300), type: e.type });
          throw e;
        }
      },
    ])
  );
  const workflows = ['orchestration', 'media'].includes(role);
  const worker = await Worker.create({
    connection,
    taskQueue: queue,
    ...(workflows ? { workflowBundle: { codePath: path.join(root, 'apps/temporal-worker/lib/workflow-bundle.js') } } : {}),
    activities,
    workerDeploymentOptions: {
      useWorkerVersioning: true,
      defaultVersioningBehavior: 'PINNED',
      version: { deploymentName: 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'production', buildId },
    },
    shutdownGraceTime: '2 seconds',
    shutdownForceTime: '20 seconds',
  });
  process.on('message', (m) => {
    if (m === 'stop') worker.shutdown();
    if (m?.hold !== undefined) hold = m.hold;
    if (m === 'go') {
      hold = undefined;
      held.forEach((go) => go());
      held.clear();
    }
  });
  process.send?.({ ready: true });
  await worker.run();
  process.exit(0);
}
main().catch((e) => {
  console.error(role, buildId.slice(0, 8), e);
  process.exit(1);
});
