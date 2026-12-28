'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const program = (name) => fs.readFileSync(path.join(__dirname, name + '.cjs'), 'utf8');
const project = 'urm-app-staging',
  region = 'us-central1';
const parent = 'projects/' + project + '/locations/' + region;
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
  assert(b.projectId === project && b.region === region && b.namespace === project + '.qwejt');
  assert(/^[0-9a-f]{40}$/.test(b.buildId) && roles.includes(b.role) && b.taskQueue === 'urm-' + b.role);
  assert(/^us-central1-docker[.]pkg[.]dev\/urm-app-staging\/urm-temporal\/worker@sha256:[a-f0-9]{64}$/.test(b.image));
  assert(b.runnerServiceAccount.endsWith('@' + project + '.iam.gserviceaccount.com'));
}
function worker(plan, releaseId, enabled = false) {
  const b = plan.binding;
  checkBinding(b);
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
  assert(vars.STAGING_PROVIDER_MODE === 'sandbox' && vars.FIREBASE_PROJECT_ID === project);
  assert(!c.env.some((e) => /^(REQUEST_|K_|CLOUD_RUN_|GOOGLE_APPLICATION_CREDENTIALS)/.test(e.name)));
  delete c.startupProbe;
  c.command = ['node'];
  c.args = ['-e', program('service')];
  c.env.push({ name: 'REQUEST_RELEASE_ID', value: releaseId }, { name: 'REQUEST_ENABLED', value: String(enabled) });
  Object.assign(c.resources, { cpuIdle: true, startupCpuBoost: true });
  const body = envelope('staging-request-worker', template);
  body.labels['urm-role'] = b.role;
  return { id: 'urm-http-' + b.role + '-' + b.buildId.slice(0, 12), body };
}
function router(plans, dispatch, targets) {
  const plan = plans.find((p) => p.binding.role === 'orchestration');
  const b = plan.binding;
  checkBinding(b);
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
    'staging-wake-router',
    {
      serviceAccount: dispatch.runnerServiceAccount,
      volumes,
      containers: [
        {
          image: b.image,
          command: ['node'],
          args: ['-e', program('router')],
          env: [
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
      name: parent + '/triggers/urm-http-outbox-' + suffix,
      eventFilters: [
        { attribute: 'document', value: 'durableJobOutbox/*', operator: 'match-path-pattern' },
        { attribute: 'database', value: '(default)' },
        { attribute: 'type', value: 'google.cloud.firestore.document.v1.created' },
      ],
      eventDataContentType: 'application/protobuf',
      serviceAccount: dispatch.eventServiceAccount,
      destination: { cloudRun: { service: id, region, path: '/created' } },
    },
    get uploadTrigger() {
      const upload = structuredClone(this.trigger);
      upload.name = parent + '/triggers/urm-http-source-' + suffix;
      upload.eventFilters.find((f) => f.attribute === 'document').value = 'durableUploadSessions/*';
      return upload;
    },
    recovery(uri) {
      assert(new RegExp('^https://' + id + '-[a-z0-9-]+[.]a[.]run[.]app$').test(uri));
      return {
        name: parent + '/jobs/urm-request-recovery-' + suffix,
        schedule: '* * * * *',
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
    name: parent + '/queues/urm-wake-' + binding.buildId.slice(0, 12),
    rateLimits: { maxDispatchesPerSecond: 12, maxConcurrentDispatches: 48 },
    retryConfig: { maxAttempts: 4, minBackoff: '2s', maxBackoff: '20s', maxDoublings: 3 },
  };
};
