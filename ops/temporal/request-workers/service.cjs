'use strict';
// Run inside the released worker image. Never accept a queue, job payload,
// version, URL or credentials from an HTTP caller.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { createServer } = require('node:http');
const sdk = require('node:module').createRequire('/workspace/apps/temporal-worker/package.json');
const runtime = (name) => sdk('./lib/apps/temporal-worker/src/runtime/' + name);
const env = process.env;
const project = env.FIREBASE_PROJECT_ID;
assert(['urm-app-staging', 'urm-app'].includes(project));
const production = project === 'urm-app';
const role = env.TEMPORAL_TASK_QUEUES?.slice(4);
const region = 'us-central1';
const boot = randomUUID();
const event = (stage, details = {}) => console.log(JSON.stringify({ stage, role, boot, at: Date.now(), ...details }));
// Failure reports are optional: nothing here may stop or delay a worker's start.
let reporter;
function startReporting() {
  if (reporter !== undefined) return;
  reporter = null;
  try {
    const observability = runtime('observability');
    // Before the activities load: shared code reuses the first client it finds.
    const enabled = observability.initializeWorkerReporting(project, env.TEMPORAL_BUILD_ID, [env.TEMPORAL_TASK_QUEUES], {
      defaultIntegrations: false,
    });
    reporter = observability;
    event('reporting', { enabled });
  } catch (e) {
    event('reporting-unavailable', { name: e?.name });
  }
}
function reportFailure(code) {
  try {
    reporter?.reportWorkerFailure(code);
  } catch (e) {
    event('reporting-unavailable', { name: e?.name });
  }
}
// Cloud Run takes the CPU away after the response, so send before it.
async function flushReports() {
  try {
    await reporter?.flushWorkerReports();
  } catch (e) {
    event('reporting-unavailable', { name: e?.name });
  }
}
async function metadata(path) {
  const r = await fetch('http://metadata.google.internal/computeMetadata/v1/' + path, {
    headers: { 'Metadata-Flavor': 'Google' },
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  assert(r.ok && r.headers.get('metadata-flavor') === 'Google');
  return (await r.text()).trim();
}
async function verifyService(config) {
  assert(config.projectId === project && config.namespace === project + '.qwejt' && config.hosting === 'cloud-run');
  assert(
    env.NODE_ENV === 'production' &&
      (production ? !Object.hasOwn(env, 'STAGING_PROVIDER_MODE') : env.STAGING_PROVIDER_MODE === 'sandbox') &&
      !env.CLOUD_RUN_WORKER_POOL
  );
  assert(/^[0-9a-f]{40}$/.test(config.buildId));
  const group = 'urm-http-' + role + '-' + config.buildId.slice(0, 12);
  assert(env.K_SERVICE === group && env.K_REVISION.startsWith(group + '-') && /^[a-z0-9-]+$/.test(env.K_REVISION));
  const [id, number, account, instance, token] = await Promise.all(
    [
      'project/project-id',
      'project/numeric-project-id',
      'instance/service-accounts/default/email',
      'instance/id',
      'instance/service-accounts/default/token',
    ].map(metadata)
  );
  assert(
    id === project &&
      number === (production ? '747878690617' : '251680231116') &&
      account === env.TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT &&
      instance
  );
  const path = '/locations/' + region + '/services/' + group + '/revisions/' + env.K_REVISION;
  const response = await fetch('https://run.googleapis.com/v2/projects/' + project + path, {
    headers: { Authorization: 'Bearer ' + JSON.parse(token).access_token },
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
  });
  if (!response.ok) event('revision-denied', { status: response.status });
  assert(response.ok);
  const r = await response.json();
  assert([id, number].some((p) => r.name === 'projects/' + p + path) && r.uid && r.serviceAccount === account);
  assert.equal(r.containers.length, 1);
  const container = r.containers[0];
  assert(container.name === 'worker' && container.image === env.TEMPORAL_WORKER_IMAGE);
  assert(container.env.some((v) => v.name === 'TEMPORAL_BUILD_ID' && v.value === config.buildId));
  assert(!r.scaling?.minInstanceCount && !r.invokerIamDisabled);
  event('service-verified', { service: group, revisionUid: r.uid });
  // The v1 durable execution wire format calls the compute group "pool".
  // Use the actual service name and revision, never a worker pool's identity.
  return {
    instanceId: randomUUID(),
    buildId: config.buildId,
    cloudRun: {
      projectId: project,
      region,
      pool: group,
      revision: env.K_REVISION,
      revisionUid: r.uid,
      serviceAccount: account,
      instanceId: instance,
      imageDigest: container.image.split('@')[1],
    },
  };
}
async function gate(db, config, witness) {
  await db.runTransaction(
    async (tx) => {
      const [control, state, lock] = await tx.getAll(
        ...['temporalRelease', 'temporalReleaseState', 'temporalReleaseOperation'].map((k) => db.doc('_control/' + k))
      );
      const c = control.data(),
        s = state.data();
      assert(
        !lock.exists && c.admission === 'open' && c.releaseId === env.REQUEST_RELEASE_ID && c.releaseId === s.releaseId
      );
      assert(s.phase === 'complete' && c.revision === s.controlRevision);
      if (s.compatibilityCommit !== config.buildId) {
        // A later worker generation does not replace the application
        // compatibility checkpoint or authorize a desktop release.
        const generation = (await tx.get(db.doc('_control/requestWorkers-' + config.buildId))).data();
        assert(generation?.schemaVersion === 1 && generation.projectId === project);
        assert(generation.releaseId === c.releaseId && generation.parentBuild === s.compatibilityCommit);
        assert(generation.buildId === config.buildId && generation.image === env.TEMPORAL_WORKER_IMAGE);
        // Production generations are written only by the succession controller.
        assert(!production || /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(generation.operationId));
        assert(
          generation.phase === 'serving' || (generation.phase === 'registering' && generation.expiresAt > Date.now())
        );
        const binding = generation.workers[role];
        assert(binding.revision === env.K_REVISION && binding.revisionUid === witness.cloudRun.revisionUid);
        assert(binding.account === witness.cloudRun.serviceAccount && binding.queue === config.queues[0]);
        assert(binding.deploymentName === config.deploymentName);
      }
      assert(
        Object.keys(c.domains).length === 7 &&
          Object.values(c.domains).every((d) => d.owner === 'temporal' && d.admission === 'open')
      );
      if (role === 'media') assert.equal(c.mediaWorkflowReleaseId, c.releaseId);
    },
    { readOnly: true }
  );
}
async function checkCodec() {
  const fs = require('node:fs/promises');
  const exec = require('node:util').promisify(require('node:child_process').execFile);
  const dir = await fs.mkdtemp('/tmp/codec-check-');
  const source = dir + '/source.wav',
    out = dir + '/processed.mp3';
  try {
    await exec(
      '/usr/local/bin/ffmpeg',
      ['-nostdin', '-f', 'lavfi', '-i', 'anullsrc=cl=mono:r=44100', '-t', '22', source],
      { timeout: 10000 }
    );
    const start = Date.now();
    await exec(
      '/usr/local/bin/ffmpeg',
      [
        '-nostdin',
        '-y',
        '-ss',
        '0',
        '-i',
        source,
        '-t',
        '22',
        '-vn',
        '-c:a',
        'libmp3lame',
        '-b:a',
        '128k',
        '-progress',
        'pipe:1',
        '-nostats',
        out,
      ],
      { timeout: 60000 }
    );
    const { stdout } = await exec(
      '/usr/local/bin/ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', out],
      { timeout: 4000 }
    );
    assert(Math.abs(Number(stdout) - 22) < 0.1);
    event('codec-verified', { duration: Number(stdout), elapsedMs: Date.now() - start });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
// Only a controller-held initial cutover can service the six deterministic cache
// requests. Neither a normal wake nor an HTTP body can select a job or queue.
function bootstrapTargets(releaseId) {
  const hash = (value) => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  return ['topics', 'subtitles', 'bible-chapters', 'sunday-homilies', 'holy-week', 'latest-list'].map((type) => {
    const requestId = 'bundle-bootstrap-' + hash([releaseId, type]);
    const jobId = 'job-' + hash([project, 'system:firebase-event', requestId]).slice(0, 48);
    return { type, requestId, jobId, workflowId: 'bundle:' + project + ':' + type };
  });
}
async function bootstrapWindow(tx, db, config, operationId, target) {
  assert(production && ['orchestration', 'controls'].includes(role));
  const [control, state, lock] = await tx.getAll(
    ...['temporalRelease', 'temporalReleaseState', 'temporalReleaseOperation'].map((k) => db.doc('_control/' + k))
  );
  const c = control.data(),
    s = state.data(),
    op = lock.data();
  assert(c.schemaVersion === 1 && c.admission === 'paused' && Number.isSafeInteger(c.revision) && c.revision > 0);
  assert(c.releaseId === env.REQUEST_RELEASE_ID && s.releaseId === c.releaseId && op.releaseId === c.releaseId);
  assert(
    s.phase === 'backend-ready' &&
      s.controlRevision === c.revision &&
      s.workerBuildId === config.buildId &&
      s.compatibilityCommit === config.buildId
  );
  assert(
    Object.keys(c.domains).length === 7 &&
      ['accounts', 'media', 'images', 'publishing', 'search', 'emails', 'bundles'].every(
        (k) => c.domains[k]?.owner === 'temporal' && c.domains[k].admission === 'paused'
      )
  );
  assert(op.action === 'bootstrap-bundles' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(op.operationId));
  assert(
    op.operatorIdentity?.resourceBinding?.workerHosting === 'cloud-run-request-services' &&
      op.operatorIdentity.runtimeCommit === config.buildId
  );
  assert(!operationId || operationId === op.operationId);
  const age = Date.now() - lock.createTime.toMillis();
  assert(age >= 0 && age < 900000);
  if (!target) return op.operationId;
  const job = (await tx.get(db.doc('durableJobs/' + target.jobId))).data();
  assert(
    job?.projectId === project &&
      job.jobId === target.jobId &&
      job.kind === 'bundle.regenerate' &&
      job.entity?.type === 'bundle' &&
      job.entity.id === target.type
  );
  assert(
    job.requestId === target.requestId &&
      job.requestedBy === 'system:firebase-event' &&
      job.workflowId === target.workflowId
  );
  const ref = { jobId: target.jobId, projectId: project };
  return {
    ref,
    workflowType: 'bundlesWorkflow',
    workflowId: target.workflowId,
    taskQueue: 'urm-orchestration',
    signal: { name: 'requestBundleRegeneration', args: ref },
  };
}
function bootstrapActivities(activities, targets, verify, workflowId) {
  const names =
    role === 'controls' ? ['resolveLatestBundleJob', 'beginDurableJob', 'finishDurableJob'] : ['regenerateBundle'];
  return Object.fromEntries(
    names.map((name) => {
      assert.equal(typeof activities[name], 'function');
      return [
        name,
        async (ref, ...rest) => {
          const target = targets.find((t) => ref?.jobId === t.jobId);
          assert(target && ref.projectId === project && workflowId() === target.workflowId);
          await verify(target);
          return activities[name](ref, ...rest);
        },
      ];
    })
  );
}
async function serveBatch(checkOnly, bootstrap = false) {
  startReporting();
  const { loadRuntimeConfig, assertRuntimeNamespace } = runtime('config');
  const config = loadRuntimeConfig();
  const witness = await verifyService(config);
  const { Worker, NativeConnection } = sdk('@temporalio/worker');
  const { Client, Connection } = sdk('@temporalio/client');
  const { VersioningBehavior } = sdk('@temporalio/common');
  const endpoint = { address: config.address, tls: true, apiKey: config.apiKey };
  const queue = config.queues[0];
  const channels = await Promise.allSettled([NativeConnection.connect(endpoint), Connection.connect(endpoint)]);
  if (channels.some((r) => r.status === 'rejected')) {
    await Promise.allSettled(channels.filter((r) => r.status === 'fulfilled').map((r) => r.value.close()));
    throw Error('Temporal channels unavailable');
  }
  const [native, connection] = channels.map((r) => r.value);
  try {
    const client = new Client({ connection, namespace: config.namespace });
    assertRuntimeNamespace(
      config,
      (await client.workflowService.describeNamespace({ namespace: config.namespace })).namespaceInfo?.name
    );
    sdk('@upperroom/shared/firebase/firebaseAdmin');
    const app = sdk('@upperroom/shared/firebase/firebaseAdminOwnership').getSharedFirebaseAppOwnership();
    assert(app?.isRegistered() && app.app.name === '[DEFAULT]' && app.app.options.projectId === project);
    const { db, queues } = runtime('activities').createRuntimeActivities(project, config.queues, client, witness);
    // A disabled candidate can verify its own runtime, codec and namespace.
    // No workflow or activity polling is started by the read-only check.
    const checkWindow = (operationId, target) =>
      db.runTransaction((tx) => bootstrapWindow(tx, db, config, operationId, target), { readOnly: true });
    const operationId = bootstrap ? await checkWindow() : undefined;
    if (!bootstrap && (!checkOnly || env.REQUEST_ENABLED !== 'false')) await gate(db, config, witness);
    await runtime('provider-sandbox-readiness').verifyProviderSandboxReadiness(db, project, config.queues, true);
    const bundle = runtime('queue-polling').queuePollsWorkflows(config.hosting, queue, project)
      ? await runtime('consumed-workflow-bundle').loadConsumedWorkflowBundle(config.workflowBundle, config.buildId)
      : undefined;
    const identity = 'request-' + env.K_REVISION + '-' + witness.instanceId;
    if (checkOnly) {
      if (role === 'media') await checkCodec();
      event('checked');
      return;
    }
    const targets = bootstrap ? bootstrapTargets(env.REQUEST_RELEASE_ID) : [];
    if (bootstrap) {
      await checkWindow(operationId);
      if (role === 'orchestration') {
        const { OutboxDispatcher } = runtime('dispatcher');
        for (const target of targets) {
          const dispatcher = new OutboxDispatcher({
            db,
            client,
            projectId: project,
            bundleBootstrap: {
              jobId: target.jobId,
              verify: (tx) => bootstrapWindow(tx, db, config, operationId, target),
            },
          });
          await dispatcher.dispatchBootstrap();
        }
      }
    } else await gate(db, config, witness);
    if (stopping) return;
    const worker = await Worker.create({
      connection: native,
      namespace: config.namespace,
      taskQueue: queue,
      identity,
      workflowBundle: bundle ? { code: bundle.code } : undefined,
      activities: bootstrap
        ? bootstrapActivities(
            queues[queue],
            targets,
            (t) => checkWindow(operationId, t),
            () => sdk('@temporalio/activity').Context.current().info.workflowExecution.workflowId
          )
        : {
            ...queues[queue],
            ...runtime('worker-wake').createWorkerWakeActivities({
              projectId: project,
              buildId: config.buildId,
              queue,
              identity,
            }),
            ...runtime('readiness-probe').createWorkerReadinessActivities({
              firestore: db,
              projectId: project,
              buildId: config.buildId,
              queue,
              witness,
              workflowBundle: bundle?.evidence,
            }),
          },
      workerDeploymentOptions: {
        useWorkerVersioning: true,
        defaultVersioningBehavior: VersioningBehavior.PINNED,
        version: { deploymentName: config.deploymentName, buildId: config.buildId },
      },
      maxConcurrentActivityTaskExecutions: role === 'media' ? 1 : role === 'search' ? 2 : 10,
      maxHeartbeatThrottleInterval: '1 second',
      defaultHeartbeatThrottleInterval: '1 second',
      shutdownGraceTime: '8 seconds',
    });
    event('ready', { checkOnly });
    const running = worker.run();
    let failure;
    running.catch((e) => {
      failure = e;
    });
    const start = Date.now();
    let last = start,
      nextCheck = start;
    stop = () => {
      if (worker.getState() === 'RUNNING') worker.shutdown();
    };
    try {
      while (!failure && !stopping && Date.now() - start < 3420000) {
        if (bootstrap && Date.now() >= nextCheck) {
          await checkWindow(operationId);
          nextCheck = Date.now() + 5000;
        }
        const s = worker.getStatus();
        if (s.numInFlightActivities || s.numInFlightWorkflowActivations) last = Date.now();
        if (Date.now() - Math.max(last, lastRequest) > (bootstrap ? 40000 : 12000)) break;
        await delay(300);
      }
    } finally {
      draining = true;
      stop();
      await running;
      stop = undefined;
    }
    event('drained');
  } finally {
    await Promise.allSettled([connection.close(), native.close()]);
  }
}
let stopping = false,
  draining = false,
  stop,
  batch,
  lastRequest = 0;
const server = createServer(async (req, res) => {
  req.resume();
  const bootstrap = req.url === '/bootstrap';
  if (
    req.method !== 'POST' ||
    (!['/wake', '/check'].includes(req.url) &&
      !(production && bootstrap && ['orchestration', 'controls'].includes(role)))
  )
    return res.writeHead(404).end();
  const check = req.url === '/check';
  if (
    stopping ||
    draining ||
    (!check && env.REQUEST_ENABLED !== 'true') ||
    (batch && (batch.check !== check || batch.bootstrap !== bootstrap))
  )
    return res.writeHead(503).end();
  lastRequest = Date.now();
  if (!batch) {
    event('start', { check });
    batch = {
      check,
      bootstrap,
      promise: serveBatch(check, bootstrap)
        .catch((e) => {
          event('failed', {
            name: e.name,
            frames: String(e.stack)
              .split('\n')
              .filter((x) => x.trim().startsWith('at '))
              .slice(0, 3),
          });
          // The operator who sends a check sees its answer.
          if (!check) reportFailure('TEMPORAL_REQUEST_WORKER_FAILED');
          return false;
        })
        .finally(() => {
          batch = undefined;
          draining = false;
        }),
    };
  }
  const success = await batch.promise;
  await flushReports();
  res.writeHead(success === false ? 503 : 204).end();
});
for (const signal of ['SIGTERM', 'SIGINT'])
  process.once(signal, () => {
    stopping = true;
    stop?.();
    server.close();
  });
server.listen(Number(env.PORT || 8080));
