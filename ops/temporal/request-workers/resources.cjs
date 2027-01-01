'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const program = (name) => fs.readFileSync(path.join(__dirname, name + '.cjs'), 'utf8');
const identities = require('./production-identities.json');
const region = 'us-central1';
function location(project) {
  assert(['urm-app', 'urm-app-staging'].includes(project));
  return 'projects/' + project + '/locations/' + region;
}
const roles = ['orchestration', 'controls', 'media', 'images', 'email', 'search'];
function scaling(maxInstanceCount = 1) {
  return { minInstanceCount: 0, maxInstanceCount };
}
function envelope(purpose, template, max = 1) {
  return {
    labels: { purpose },
    ingress: 'INGRESS_TRAFFIC_ALL',
    scaling: scaling(max),
    template: {
      ...template,
      executionEnvironment: 'EXECUTION_ENVIRONMENT_GEN2',
      timeout: '3600s',
      maxInstanceRequestConcurrency: 16,
      scaling: scaling(max),
    },
  };
}
function checkBinding(b) {
  const project = b.projectId;
  location(project);
  assert(b.region === region && b.namespace === project + '.qwejt');
  assert(/^[0-9a-f]{40}$/.test(b.buildId) && roles.includes(b.role) && b.taskQueue === 'urm-' + b.role);
  assert(
    new RegExp('^us-central1-docker[.]pkg[.]dev/' + project + '/urm-temporal/worker@sha256:[a-f0-9]{64}$').test(b.image)
  );
  if (project === 'urm-app') assert.equal(b.runnerServiceAccount, identities[b.role].email);
  assert(b.runnerServiceAccount.endsWith('@' + project + '.iam.gserviceaccount.com'));
}
function worker(plan, releaseId, enabled = false, source = program('service')) {
  const b = plan.binding;
  checkBinding(b);
  const project = b.projectId,
    production = project === 'urm-app';
  assert(/^[a-f0-9-]{36}$/.test(releaseId) && typeof enabled === 'boolean');
  const template = structuredClone(plan.body.template);
  assert(template.serviceAccount === b.runnerServiceAccount && template.containers.length === 1);
  const c = template.containers[0];
  assert(c.name === 'worker' && c.image === b.image);
  const vars = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
  assert(c.env.length === Object.keys(vars).length);
  assert(
    vars.TEMPORAL_BUILD_ID === b.buildId &&
      vars.TEMPORAL_WORKER_IMAGE === b.image &&
      vars.TEMPORAL_TASK_QUEUES === b.taskQueue
  );
  assert.equal(vars.FIREBASE_PROJECT_ID, project);
  if (production) {
    assert(!enabled && !Object.hasOwn(vars, 'STAGING_PROVIDER_MODE'));
    assert.equal(vars.TEMPORAL_NAMESPACE, b.namespace);
    assert.equal(vars.TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT, b.runnerServiceAccount);
    assert(!JSON.stringify(template).includes('urm-app-staging'));
  } else assert.equal(vars.STAGING_PROVIDER_MODE, 'sandbox');
  assert(!c.env.some((e) => /^(REQUEST_|K_|CLOUD_RUN_|GOOGLE_APPLICATION_CREDENTIALS)/.test(e.name)));
  delete c.startupProbe;
  c.command = ['node'];
  c.args = ['-e', source];
  c.env.push({ name: 'REQUEST_RELEASE_ID', value: releaseId }, { name: 'REQUEST_ENABLED', value: String(enabled) });
  Object.assign(c.resources, { cpuIdle: true, startupCpuBoost: true });
  const body = envelope(production ? 'production-request-worker' : 'staging-request-worker', template);
  body.labels['urm-role'] = b.role;
  return { id: 'urm-http-' + b.role + '-' + b.buildId.slice(0, 12), body };
}
function router(plans, dispatch, targets, source = program('router')) {
  const plan = plans.find((p) => p.binding.role === 'orchestration');
  const b = plan.binding;
  checkBinding(b);
  const project = b.projectId,
    production = project === 'urm-app';
  const parent = location(project);
  // Firestore events originate in the database location, independently of Cloud Run.
  const eventParent = production ? 'projects/urm-app/locations/nam5' : parent;
  if (production) {
    assert.equal(dispatch.runnerServiceAccount, identities.router.email);
    assert.equal(dispatch.eventServiceAccount, identities.event.email);
    assert.equal(dispatch.schedulerServiceAccount, identities.scheduler.email);
    for (const role of roles) {
      const candidate = plans.find((p) => p.binding.role === role)?.binding;
      checkBinding(candidate);
      assert(candidate.projectId === project && candidate.buildId === b.buildId && candidate.image === b.image);
    }
  }
  const suffix = b.buildId.slice(0, 12);
  assert.deepEqual(Object.keys(targets).sort(), [...roles].sort());
  for (const role of roles) {
    assert(new RegExp('^https://urm-http-' + role + '-' + suffix + '-[a-z0-9-]+[.]a[.]run[.]app$').test(targets[role]));
  }
  for (const k of ['runnerServiceAccount', 'schedulerServiceAccount', 'eventServiceAccount'])
    assert(dispatch[k].endsWith('@' + project + '.iam.gserviceaccount.com'));
  const t = plan.body.template;
  const volumes = t.volumes.filter((v) => v.name === 'temporal-api');
  assert.equal(volumes[0].secret.secret, 'TEMPORAL_WORKER_API_KEY');
  const body = envelope(
    production ? 'production-wake-router' : 'staging-wake-router',
    {
      serviceAccount: dispatch.runnerServiceAccount,
      volumes,
      containers: [
        {
          image: b.image,
          command: ['node'],
          args: ['-e', source],
          env: [
            { name: 'REQUEST_PROJECT', value: project },
            ...(production ? [{ name: 'REQUEST_ENABLED', value: 'false' }] : []),
            { name: 'REQUEST_TARGETS', value: JSON.stringify(targets) },
            { name: 'REQUEST_BUILD', value: b.buildId },
          ],
          volumeMounts: t.containers[0].volumeMounts.filter((v) => v.name === 'temporal-api'),
          resources: { limits: { cpu: '1', memory: '512Mi' }, cpuIdle: true, startupCpuBoost: true },
        },
      ],
    },
    2
  );
  body.template.timeout = '900s';
  body.template.maxInstanceRequestConcurrency = 32;
  const id = 'urm-http-router-' + suffix;
  return {
    id,
    body,
    trigger: {
      name: eventParent + '/triggers/urm-http-outbox-' + suffix,
      eventFilters: [
        { attribute: 'document', value: 'durableJobOutbox/*', operator: 'match-path-pattern' },
        { attribute: 'database', value: '(default)' },
        { attribute: 'type', value: 'google.cloud.firestore.document.v1.created' },
      ],
      eventDataContentType: 'application/protobuf',
      serviceAccount: dispatch.eventServiceAccount,
      destination: { cloudRun: { service: id, region, path: '/created' } },
    },
    get dispatchTriggers() {
      return Object.entries({
        outbox: 'durableJobOutbox',
        commands: 'durableJobCommands',
        ...(production
          ? {}
          : { review: 'temporalSandboxListCommitReviewRequests', settlement: 'temporalSandboxListPartialStopPending' }),
      }).map(([key, collection]) => {
        const watch = structuredClone(this.trigger);
        watch.name = eventParent + '/triggers/urm-due-' + key + '-' + suffix;
        watch.eventFilters.find((f) => f.attribute === 'document').value = collection + '/*';
        watch.eventFilters.find((f) => f.attribute === 'type').value = 'google.cloud.firestore.document.v1.written';
        watch.destination.cloudRun.path = '/dispatch-watch';
        return watch;
      });
    },
    get uploadTrigger() {
      const upload = structuredClone(this.trigger);
      upload.name = eventParent + '/triggers/urm-http-source-' + suffix;
      upload.eventFilters.find((f) => f.attribute === 'document').value = 'durableUploadSessions/*';
      return upload;
    },
    recovery(uri) {
      assert(new RegExp('^https://' + id + '-[a-z0-9-]+[.]a[.]run[.]app$').test(uri));
      return {
        name: parent + '/jobs/urm-request-recovery-' + suffix,
        schedule: '*/30 * * * *',
        timeZone: 'Etc/UTC',
        attemptDeadline: '180s',
        httpTarget: {
          uri: uri + '/reconcile',
          httpMethod: 'POST',
          oidcToken: { serviceAccountEmail: dispatch.schedulerServiceAccount, audience: uri },
        },
      };
    },
  };
}
module.exports = { worker, router };

// Keep dispatch retries bounded. Temporal owns durable retry policy.
module.exports.wakeQueue = function wakeQueue(binding) {
  checkBinding(binding);
  return {
    name: location(binding.projectId) + '/queues/urm-wake-' + binding.buildId.slice(0, 12),
    rateLimits: { maxDispatchesPerSecond: 12, maxConcurrentDispatches: 48 },
    retryConfig: { maxAttempts: 4, minBackoff: '2s', maxBackoff: '20s', maxDoublings: 3 },
  };
};

// Keep concurrent wake requests below the worker's 16 HTTP slots. The
// worker polls Temporal for the full batch while the first request is open.
module.exports.stagingWakeQueues = (buildId) => roleWakeQueues('urm-app-staging', buildId);
module.exports.roleWakeQueues = roleWakeQueues;
function roleWakeQueues(project, buildId) {
  assert(/^[a-f0-9]{40}$/.test(buildId));
  return [...roles, 'moses'].map((role) => ({
    name: location(project) + '/queues/urm-wake-' + role + '-' + buildId.slice(0, 12),
    rateLimits: { maxDispatchesPerSecond: 4, maxConcurrentDispatches: 12 },
    retryConfig: { maxAttempts: 4, minBackoff: '2s', maxBackoff: '20s', maxDoublings: 3 },
  }));
}

// Observers can remain in flight during a long poll. Isolate their capacity
// from role wake requests, which must never queue behind the observers.
module.exports.followQueue = function followQueue(binding) {
  const wake = module.exports.wakeQueue(binding);
  return {
    name: wake.name.replace('/queues/urm-wake-', '/queues/urm-follow-'),
    rateLimits: { maxDispatchesPerSecond: 8, maxConcurrentDispatches: 12 },
    retryConfig: { maxAttempts: 2, minBackoff: '2s', maxBackoff: '10s' },
  };
};
