// Production preparation only. No triggers, polling, admission changes or provider writes.
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { firebaseResourceEnvironment } from '../../../scripts/temporal-platform.mjs';
const require = createRequire(import.meta.url);
const { worker, router, wakeQueue, roleWakeQueues, followQueue } = require('./resources.cjs');
const identities = require('./production-identities.json');
const projectId = 'urm-app';
const region = 'us-central1';
const firebase = firebaseResourceEnvironment({
  firebaseProjectId: projectId,
  firebaseResources: {
    storageBucket: 'urm-app.appspot.com',
    imagesBucket: 'urm-app-images',
    databaseUrl: 'https://urm-app-default-rtdb.firebaseio.com/',
  },
});
const subsplash = { SUBSPLASH_EMAIL: 'SUBSPLASH_EMAIL', SUBSPLASH_PASSWORD: 'SUBSPLASH_PASSWORD' };
const bindings = {
  orchestration: {
    ...subsplash,
    SOUNDCLOUD_CLIENT_ID: 'SOUNDCLOUD_CLIENT_ID',
    SOUNDCLOUD_CLIENT_SECRET: 'SOUNDCLOUD_CLIENT_SECRET',
    ADMIN_BASE_URL: 'ADMIN_BASE_URL',
    RUNTIME_ALERT_RECIPIENTS: 'RUNTIME_ALERT_RECIPIENTS',
  },
  media: {},
  controls: {},
  images: subsplash,
  search: { TEMPORAL_SEARCH_CONFIG_JSON: 'TEMPORAL_SEARCH_CONFIG' },
  email: {
    DEFAULT_FROM: 'DEFAULT_FROM',
    SMTP_CONNECTION_URI: 'SMTP_CONNECTION_URI',
    SMTP_PASSWORD: 'firestore-send-email-SMTP_PASSWORD',
  },
};
// Every role runs activities, and activities report failures. The dispatcher has no
// access to this secret.
export const reporting = { TEMPORAL_SENTRY_DSN: 'FUNCTIONS_SENTRY_DSN' };
// The largest upload by January 2027 was 240 MB. These limits fit the scratch disk, which lets the old
// and new services run side by side during a release. Uploads are refused above the source limit.
export const mediaLimits = {
  TEMPORAL_MEDIA_MAX_SOURCE_BYTES: String(3 * 2 ** 30),
  TEMPORAL_MEDIA_MAX_OUTPUT_BYTES: String(2 * 2 ** 30),
  TEMPORAL_MEDIA_WORKSPACE_MAX_BYTES: String(7 * 2 ** 30),
  TEMPORAL_MEDIA_DISK_HEADROOM_BYTES: String(2 ** 30),
};
export const scratchDisk = { name: 'scratch', emptyDir: { medium: 'DISK', sizeLimit: '10Gi' } };
// `programs` describes an earlier release with the programs of its own commit.
// Without it, plans use the programs of this checkout. Only an earlier release may
// lack the reporting secret, because it was made before its workers reported failures.
/** The Temporal key expires and is replaced automatically, so every service reads the
 * newest version. Cloud Run fetches it when the file is opened; nothing is deployed.
 * Every other secret stays at the exact version that a release was checked with. */
export function followNewestKey(template) {
  const mounted = (template.volumes ?? []).filter(
    (v) => v.secret?.secret?.split('/').at(-1) === 'TEMPORAL_WORKER_API_KEY'
  );
  assert(mounted.length === 1 && mounted[0].secret.items.length === 1, 'The service has no single Temporal key');
  mounted[0].secret.items[0].version = 'latest';
  return template;
}
/** Events that arrive during a batch can share the next one, so the dispatcher takes
 * several requests and has time for two batches. */
export const dispatcherLimits = { timeout: '60s', maxInstanceRequestConcurrency: 8 };
export function prepare({ image, buildId, releaseId, versions, accounts, programs = {} }) {
  assert.deepEqual(accounts, identities, 'Production IAM identity drift');
  assert(/^[a-f0-9]{40}$/.test(buildId));
  assert(/^us-central1-docker[.]pkg[.]dev\/urm-app\/urm-temporal\/worker@sha256:[a-f0-9]{64}$/.test(image));
  assert(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(releaseId));
  function pin(secret) {
    const version = versions[secret];
    assert(typeof version === 'string' && /^[1-9][0-9]*$/.test(version), 'Missing numeric version for ' + secret);
    return version;
  }
  const reports = !programs.service || versions[reporting.TEMPORAL_SENTRY_DSN] !== undefined;
  const plans = Object.entries(bindings).map(([role, own]) => {
    const secrets = reports ? { ...own, ...reporting } : own;
    const media = role === 'media',
      email = role === 'email';
    const runnerServiceAccount = identities[role].email;
    const taskQueue = 'urm-' + role,
      namespace = projectId + '.qwejt';
    const binding = { projectId, region, namespace, buildId, role, taskQueue, image, runnerServiceAccount };
    const env = {
      ...firebase,
      NODE_ENV: 'production',
      NODE_OPTIONS: '--max-old-space-size=1536',
      TEMPORAL_CONNECTION_MODE: 'temporal-cloud',
      TEMPORAL_CLOUD_ACCOUNT_ID: 'qwejt',
      TEMPORAL_CLOUD_PROVIDER: 'gcp',
      TEMPORAL_CLOUD_REGION: region,
      TEMPORAL_ADDRESS: 'us-central1.gcp.api.temporal.io:7233',
      TEMPORAL_NAMESPACE: namespace,
      TEMPORAL_DEPLOYMENT_NAME: 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'production',
      TEMPORAL_BUILD_ID: buildId,
      TEMPORAL_WORKER_HOSTING: 'cloud-run',
      TEMPORAL_WORKER_IMAGE: image,
      TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT: runnerServiceAccount,
      TEMPORAL_API_KEY_FILE: '/run/temporal-cloud/api-key',
      TEMPORAL_TASK_QUEUES: taskQueue,
      TEMPORAL_DISPATCHER_ENABLED: 'false',
      TEMPORAL_MEDIA_CONCURRENCY: '1',
      TMPDIR: '/tmp',
      ...(media ? mediaLimits : {}),
      ...(email
        ? {
            AUTH_TYPE: 'UsernamePassword',
            MAIL_COLLECTION: 'mail',
            EMAIL_EGRESS_DESCRIPTOR_PATH: '/run/email/egress.json',
          }
        : {}),
    };
    const volumes = [],
      volumeMounts = [];
    function mount(name, secret, mountPath, path) {
      volumes.push({ name, secret: { secret, defaultMode: 292, items: [{ version: pin(secret), path }] } });
      volumeMounts.push({ name, mountPath });
    }
    mount('temporal-api', 'TEMPORAL_WORKER_API_KEY', '/run/temporal-cloud', 'api-key');
    if (email) mount('email-egress', 'TEMPORAL_EMAIL_EGRESS_DESCRIPTOR', '/run/email', 'egress.json');
    if (media) {
      volumes.push(structuredClone(scratchDisk));
      volumeMounts.push({ name: 'scratch', mountPath: '/tmp' });
    }
    // An earlier release keeps the exact plan that it was verified with.
    if (!programs.service) followNewestKey({ volumes });
    const container = {
      image,
      name: 'worker',
      volumeMounts,
      resources: { limits: media ? { cpu: '2', memory: '4Gi' } : { cpu: '1', memory: '2Gi' } },
      env: [
        ...Object.entries(env).map(([name, value]) => ({ name, value })),
        ...Object.entries(secrets).map(([name, secret]) => ({
          name,
          valueSource: { secretKeyRef: { secret, version: pin(secret) } },
        })),
      ],
    };
    return { binding, body: { template: { serviceAccount: runnerServiceAccount, volumes, containers: [container] } } };
  });
  return {
    // Reuse only non-secret connection settings. Never inherit provider credentials,
    // worker polling, request-worker arguments or admission from the coordinator.
    dispatcher: disabledDispatcher(plans.find((p) => p.binding.role === 'orchestration')),
    workers: plans.map((p) => worker(p, releaseId, false, programs.service)),
    queue: wakeQueue(plans[0].binding),
    roleQueues: roleWakeQueues(projectId, buildId),
    followQueue: followQueue(plans[0].binding),
    router(targets) {
      return router(
        plans,
        {
          runnerServiceAccount: identities.router.email,
          eventServiceAccount: identities.event.email,
          schedulerServiceAccount: identities.scheduler.email,
        },
        targets,
        programs.router
      );
    },
  };
}

function disabledDispatcher(plan) {
  const { buildId, image } = plan.binding;
  const id = 'urm-dispatch-' + buildId.slice(0, 20);
  const { containers, volumes } = plan.body.template;
  const env = containers[0].env.filter(
    (e) =>
      e.value !== undefined &&
      !['TEMPORAL_WORKER_HOSTING', 'TEMPORAL_WORKER_IMAGE', 'TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT'].includes(e.name)
  );
  env.push(
    { name: 'TEMPORAL_WORKER_HOSTING', value: 'traditional' },
    { name: 'TEMPORAL_DISPATCH_ADMISSION', value: 'disabled' },
    {
      name: 'TEMPORAL_DISPATCH_RECONCILE_JOB',
      value: 'projects/' + projectId + '/locations/' + region + '/jobs/urm-dispatch-reconcile-' + buildId.slice(0, 20),
    }
  );
  const scaling = { minInstanceCount: 0, maxInstanceCount: 1 };
  return {
    id,
    body: {
      labels: { purpose: 'production-dispatch-preparation' },
      ingress: 'INGRESS_TRAFFIC_ALL',
      scaling,
      template: {
        serviceAccount: identities.router.email,
        executionEnvironment: 'EXECUTION_ENVIRONMENT_GEN2',
        scaling,
        ...dispatcherLimits,
        volumes: volumes.filter((v) => v.name === 'temporal-api'),
        containers: [
          {
            name: 'dispatcher',
            image,
            args: ['node', 'apps/temporal-worker/lib/apps/temporal-worker/src/dispatch.js'],
            env,
            resources: { limits: { cpu: '1', memory: '1Gi' }, cpuIdle: true },
            volumeMounts: containers[0].volumeMounts.filter((v) => v.name === 'temporal-api'),
          },
        ],
      },
    },
  };
}

// Build separate revision templates. The operator must verify the disabled
// generation live, retain its etags and re-read each activated revision. This
// function never creates triggers, enables queue dispatch or changes admission.
export function planServingRevisions(input, candidate, registration) {
  const { workers, router, dispatcher } = prepare(input);
  assert.equal(candidate.phase, 'disabled-verified');
  assert.equal(candidate.projectId, projectId);
  assert.equal(candidate.releaseId, input.releaseId);
  assert.equal(candidate.image, input.image);
  assert.equal(candidate.buildId, input.buildId);
  assert.equal(registration.phase, 'registered-unrouted');
  assert.equal(registration.buildId, input.buildId);
  const roles = workers.map((w) => w.body.labels['urm-role']).sort();
  assert.deepEqual(candidate.workers.map((w) => w.role).sort(), roles);
  assert.deepEqual(
    [...registration.queues].sort(),
    roles.map((role) => 'urm-' + role)
  );
  const targets = {};
  for (const w of workers) {
    const role = w.body.labels['urm-role'];
    const pin = candidate.workers.find((p) => p.role === role);
    assert.equal(pin.name, 'projects/urm-app/locations/us-central1/services/' + w.id);
    assert.equal(pin.uri, 'https://' + w.id + '-yshbijirxq-uc.a.run.app');
    assert.equal(pin.planDigest, createHash('sha256').update(JSON.stringify(w.body)).digest('hex'));
    targets[role] = pin.uri;
  }
  const routing = router(targets);
  for (const { body } of [...workers, routing]) {
    const flags = body.template.containers[0].env.filter((e) => e.name === 'REQUEST_ENABLED');
    assert.equal(flags.length, 1);
    assert.equal(flags[0].value, 'false');
    flags[0].value = 'true';
  }
  const env = dispatcher.body.template.containers[0].env;
  const flag = env.find((e) => e.name === 'TEMPORAL_DISPATCH_ADMISSION');
  assert.equal(flag.value, 'disabled');
  flag.value = 'enabled';
  env.push(
    { name: 'TEMPORAL_DISPATCH_AUDIENCE', value: 'https://' + dispatcher.id + '-yshbijirxq-uc.a.run.app' },
    { name: 'TEMPORAL_DISPATCH_EVENT_SUBJECT', value: identities.event.uniqueId },
    { name: 'TEMPORAL_DISPATCH_SCHEDULER_SUBJECT', value: identities.scheduler.uniqueId }
  );
  return [...workers, routing, dispatcher].map(({ id, body }) => ({ id, template: body.template }));
}
