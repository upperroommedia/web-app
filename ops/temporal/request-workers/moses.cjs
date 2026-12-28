'use strict';
// Run only inside the pinned release image, on demand. No request payload,
// browser profile, Cloud Run identity or fallback queue is accepted.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { setTimeout: delay } = require('node:timers/promises');
const sdk = require('node:module').createRequire('/workspace/apps/temporal-worker/package.json');
const runtime = (name) => sdk('./lib/apps/temporal-worker/src/runtime/' + name);
const env = process.env,
  project = env.FIREBASE_PROJECT_ID,
  namespace = project + '.qwejt',
  queue = 'urm-moses-youtube';
async function run() {
  const buildId = env.TEMPORAL_BUILD_ID;
  assert(['urm-app-staging', 'urm-app'].includes(project));
  if (project === 'urm-app' && process.argv[2] !== 'check') assert.equal(env.REQUEST_ENABLED, 'true');
  assert(
    env.NODE_ENV === 'production' &&
      (project === 'urm-app' ? !Object.hasOwn(env, 'STAGING_PROVIDER_MODE') : env.STAGING_PROVIDER_MODE === 'sandbox')
  );
  assert(env.TEMPORAL_NAMESPACE === namespace && env.TEMPORAL_ADDRESS === 'us-central1.gcp.api.temporal.io:7233');
  assert(
    env.PROCESS_AUDIO_TEMPORAL_YOUTUBE_RENDER_TARGET === 'moses' &&
      !env.TEMPORAL_MEDIA_YOUTUBE_ACQUISITION &&
      !env.K_SERVICE
  );
  assert(env.YTDLP_USE_COOKIES_FOR_PUBLIC_VIDEOS === 'false' && env.YOUTUBE_BROWSER_FALLBACK_ENABLED === 'false');
  const { Worker, NativeConnection } = sdk('@temporalio/worker');
  const { Client, Connection } = sdk('@temporalio/client');
  const endpoint = {
    address: env.TEMPORAL_ADDRESS,
    tls: true,
    apiKey: readFileSync('/run/temporal-key', 'utf8').trim(),
  };
  const connection = await Connection.connect(endpoint);
  let native, db;
  try {
    const client = new Client({ connection, namespace });
    const bundle = await runtime('consumed-workflow-bundle').loadConsumedWorkflowBundle(
      '/workspace/apps/temporal-worker/lib/workflow-bundle.js',
      buildId
    );
    sdk('@upperroom/shared/firebase/firebaseAdmin');
    const app = sdk('@upperroom/shared/firebase/firebaseAdminOwnership').getSharedFirebaseAppOwnership();
    assert(app?.isRegistered() && app.app.options.projectId === project);
    const witness = { instanceId: randomUUID(), buildId };
    const activities = runtime('activities').createRuntimeActivities(project, ['urm-media'], client, witness);
    db = activities.db;
    const [control, state, lock, route] = await db.getAll(
      ...['temporalRelease', 'temporalReleaseState', 'temporalReleaseOperation', 'directMoses'].map((k) =>
        db.doc('_control/' + k)
      )
    );
    const c = control.data(),
      s = state.data();
    assert(
      !lock.exists && c.admission === 'open' && c.releaseId === env.REQUEST_RELEASE_ID && c.releaseId === s.releaseId
    );
    assert(
      s.phase === 'complete' &&
        c.revision === s.controlRevision &&
        s.compatibilityCommit === buildId &&
        c.mediaWorkflowReleaseId === c.releaseId
    );
    assert(
      Object.keys(c.domains).length === 7 &&
        Object.values(c.domains).every((d) => d.owner === 'temporal' && d.admission === 'open')
    );
    await runtime('provider-sandbox-readiness').verifyProviderSandboxReadiness(db, project, ['urm-media'], true);
    const { taskQueueStatus } = await client.workflowService.describeTaskQueue({
      namespace,
      taskQueue: { name: queue },
      taskQueueType: 1,
      includeTaskQueueStatus: true,
    });
    assert(taskQueueStatus);
    const allowed = [
      'prepareMedia',
      'acquireMedia',
      'mergeMedia',
      'publishMedia',
      'projectMediaWaiting',
      'projectMediaFailure',
      'cleanupMedia',
      'readMediaObservers',
      'recoverMediaAuthentication',
    ];
    const handlers = Object.fromEntries(
      allowed.map((k) => {
        const fn = activities.queues['urm-media'][k];
        assert.equal(typeof fn, 'function', k);
        return [k, fn];
      })
    );
    if (process.argv[2] === 'check') {
      console.log(
        'verified',
        require('node:child_process').execFileSync('/usr/local/bin/yt-dlp', ['--version']).toString().trim()
      );
      return;
    }
    assert(route.get('releaseId') === c.releaseId);
    native = await NativeConnection.connect(endpoint);
    const worker = await Worker.create({
      connection: native,
      namespace,
      taskQueue: queue,
      identity: 'mosesthestrong-' + buildId.slice(0, 12) + '-' + witness.instanceId,
      workflowBundle: { code: bundle.code },
      activities: handlers,
      maxConcurrentActivityTaskExecutions: 2,
      maxConcurrentWorkflowTaskExecutions: 3,
    });
    let failed = false;
    const running = worker.run().catch(() => {
      failed = true;
    });
    let idle = Date.now();
    console.log('polling', queue);
    while (!failed && worker.getState() === 'RUNNING') {
      const status = worker.getStatus();
      if (status.numInFlightActivities || status.numInFlightWorkflowActivations) idle = Date.now();
      if (Date.now() - idle > 12500) {
        worker.shutdown();
        break;
      }
      await delay(200);
    }
    await running;
    assert(!failed);
    console.log('drained');
  } finally {
    await Promise.allSettled([native?.close(), connection.close(), db?.terminate()]);
  }
}
run().then(
  () => process.exit(0),
  (e) => {
    console.error(
      e.name,
      e.code,
      e.message?.slice(0, 150),
      e.stack
        ?.split('\n')
        .filter((s) => s.trim().startsWith('at '))
        .slice(0, 4)
    );
    process.exit(1);
  }
);
