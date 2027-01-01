// Initial production cutover only. No worker-pool calls and no defaults that
// point at a staging project or a pre-existing Kubernetes deployment.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkProductionSnapshot } from './temporal-production-preflight.mjs';
import { planServingRevisions, prepare } from '../ops/temporal/request-workers/production.mjs';
import { registerEmptyQueues } from './temporal-request-registration.mjs';
import { initializeRequestWorkerRoutes } from './temporal-release-request-services.mjs';

const require = createRequire(new URL('../apps/temporal-worker/package.json', import.meta.url));
const identities = JSON.parse(
  readFileSync(new URL('../ops/temporal/request-workers/production-identities.json', import.meta.url))
);
const sha = (v) => createHash('sha256').update(v).digest('hex');
const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
const base = 'https://run.googleapis.com/v2/';
const area = 'projects/urm-app/locations/us-central1/services/';
const detail = (o) => JSON.parse(JSON.stringify(o));
// The release keeps running the programs of its compatibility commit, however far
// this checkout has moved on. Compare it with those, so that a pause or a
// reopening still works after the programs have changed.
export function releasePrograms(commit, show = (path) => execFileSync('git', ['show', commit + ':' + path], {
  cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
})) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  return Object.fromEntries(['service', 'router'].map((k) => [k, show('ops/temporal/request-workers/' + k + '.cjs')]));
}
export function requestInputs(config, platform, peer, report, programs = releasePrograms(config.compatibilityCommit)) {
  assert.equal(config.mode, 'initial-cutover');
  assert.equal(config.projectId, 'urm-app');
  assert.equal(config.environment, 'production');
  assert.equal(config.location, 'us-central1');
  assert.deepEqual([...config.domains].sort(), [
    'accounts',
    'bundles',
    'emails',
    'images',
    'media',
    'publishing',
    'search',
  ]);
  assert.equal(platform.workerHosting, 'cloud-run-request-services');
  assert.equal(platform.firebaseProjectId, 'urm-app');
  assert.equal(platform.releaseId, config.releaseId);
  assert.equal(platform.workerBuildId, config.compatibilityCommit);
  assert.equal(platform.workerBuildId, peer.workerBuildId);
  assert.equal(platform.workerImage.split('@')[1], peer.workerImage.split('@')[1]);
  assert.equal(report.stageCompatibilityCommit, peer.workerBuildId);
  assert.equal(report.stageUiCommit, config.uiCommit);
  const bytes = readFileSync(config.requestSnapshot);
  assert.equal(sha(bytes), config.requestSnapshotSHA256);
  const { snapshot, versions, classic } = JSON.parse(bytes);
  assert.equal(report.requestSnapshotSHA256, config.requestSnapshotSHA256);
  assert.equal(classic.commit, config.uiCommit);
  assert.match(classic.version, /^sites\/urm-app\/versions\/[a-zA-Z0-9_-]+$/);
  assert.match(classic.indexSHA256, /^[a-f0-9]{64}$/);
  assert.match(classic.previousVersion, /^sites\/urm-app\/versions\/[a-zA-Z0-9_-]+$/);
  assert.equal(classic.maintenance.commit, config.uiCommit);
  assert.match(classic.maintenance.version, /^sites\/urm-app\/versions\/[a-zA-Z0-9_-]+$/);
  assert.match(classic.maintenance.indexSHA256, /^[a-f0-9]{64}$/);
  assert.equal(new Set([classic.previousVersion, classic.maintenance.version, classic.version]).size, 3);
  assert.notEqual(classic.maintenance.indexSHA256, classic.indexSHA256);
  assert.deepEqual(snapshot.production, platform);
  assert.deepEqual(snapshot.staging, peer);
  const input = {
    image: platform.workerImage,
    releaseId: platform.releaseId,
    buildId: platform.workerBuildId,
    versions,
    accounts: identities,
    programs,
  };
  const plans = prepare(input);
  for (const plan of plans.workers) {
    const pin = platform.workers.find((p) => p.role === plan.body.labels['urm-role']);
    assert.equal(pin.planDigest, sha(JSON.stringify(plan.body)));
  }
  return { input, snapshot, classic };
}
export function verifyServingTemplate(actual, expected) {
  assert.equal(actual.serviceAccount, expected.serviceAccount);
  assert.equal(actual.executionEnvironment, expected.executionEnvironment);
  assert.equal(actual.timeout, expected.timeout);
  assert.equal(actual.maxInstanceRequestConcurrency, expected.maxInstanceRequestConcurrency);
  assert(
    !actual.vpcAccess &&
      !actual.serviceMesh &&
      !actual.scaling?.minInstanceCount &&
      !actual.scaling?.manualInstanceCount
  );
  assert(expected.scaling?.maxInstanceCount > 0);
  assert.equal(actual.scaling?.maxInstanceCount, expected.scaling.maxInstanceCount);
  assert.deepEqual(actual.volumes ?? [], expected.volumes ?? []);
  assert.equal(actual.containers.length, 1);
  const [c] = actual.containers,
    [e] = expected.containers;
  if (e.name || c.name) assert.equal(c.name, e.name ?? 'worker-1');
  for (const k of ['image', 'command', 'args', 'env', 'resources', 'volumeMounts', 'workingDir'])
    assert.deepEqual(c[k], e[k]);
  assert.equal(c.resources.cpuIdle, true);
}
export async function activateRevision({ api, guard, read, save, pin, plan, operationId, mutate }) {
  const name = area + plan.id;
  assert.equal(pin.name, name);
  const url = base + name;
  async function inspect() {
    const [s, p] = await Promise.all([api(url), api(url + ':getIamPolicy')]);
    assert(s.name === name && s.uid === pin.uid && s.etag && p.etag === pin.iamEtag);
    assert(!s.invokerIamDisabled && !s.scaling?.minInstanceCount && !s.scaling?.manualInstanceCount);
    assert(!p.bindings?.some((b) => b.members.some((m) => m === 'allUsers' || m === 'allAuthenticatedUsers')));
    assert(
      !s.reconciling && s.observedGeneration === s.generation && s.terminalCondition?.state === 'CONDITION_SUCCEEDED'
    );
    assert.equal(s.latestReadyRevision, s.latestCreatedRevision);
    if (pin.uri) assert.equal(s.uri, pin.uri);
    assert.equal(s.trafficStatuses?.length, 1);
    const [t] = s.trafficStatuses;
    assert(!t.tag && t.percent === 100 && t.revision === s.latestReadyRevision.split('/').at(-1));
    return s;
  }
  const id = plan.id + '-serve-' + operationId.slice(0, 8);
  const target = name + '/revisions/' + id;
  const key = 'revision-' + plan.id;
  const attempt = {
    operationId,
    target,
    prior: pin.revision,
    uid: pin.uid,
    etag: pin.etag,
    sha256: sha(JSON.stringify(plan.template)),
  };
  await guard();
  let s = await inspect();
  const prior = await read(key);
  if (prior) assert.deepEqual(prior, attempt);
  if (s.latestReadyRevision !== target) {
    assert(mutate && !prior, 'Ambiguous revision change. Reconcile using the recorded operation.');
    assert.equal(s.latestReadyRevision, pin.revision);
    assert.equal(s.etag, pin.etag);
    assert.equal((await api(base + pin.revision)).uid, pin.revisionUid);
    await save(key, attempt);
    await guard();
    let op = await api(
      url + '?updateMask=template',
      'PATCH',
      { etag: pin.etag, template: { ...plan.template, revision: id } },
      guard
    );
    for (let i = 0; i < 90 && !op.done; i++) {
      assert.match(op.name, /^projects\/(urm-app|747878690617)\/locations\/us-central1\/operations\/[a-zA-Z0-9-]+$/);
      await sleep(2000);
      await guard();
      op = await api(base + op.name);
    }
    assert(op.done && !op.error, 'Activation incomplete');
    s = await inspect();
  } else assert(prior, 'Refusing to adopt an unjournaled revision');
  assert.equal(s.latestReadyRevision, target);
  const live = await api(base + target);
  assert.equal(live.name, target);
  assert(live.uid);
  verifyServingTemplate(s.template, plan.template);
  verifyServingTemplate(live, plan.template);
  await guard();
  return { id: plan.id, uid: s.uid, revision: target, revisionUid: live.uid, etag: s.etag, iamEtag: pin.iamEtag };
}
export async function ensureRequestWorkers({
  inputs,
  state,
  action,
  operationId,
  api,
  guard,
  read,
  save,
  connect = connectProduction,
}) {
  const { snapshot, input } = inputs,
    platform = snapshot.production;
  const mutate = action === 'workers-ready' && state.phase === 'provider-usage-ready';
  const first = mutate ? operationId : state.requestActivation?.operationId;
  assert.match(first, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  const namespace = platform.temporalNamespace;
  assert.equal(namespace, 'urm-app.qwejt');
  await guard();
  const connection = await connect(namespace);
  try {
    let registration = await read('registration');
    if (!registration) {
      assert(mutate);
      await checkProductionSnapshot(snapshot, api, input.buildId);
      const expiresAt = Date.now() + 115000;
      registration = await registerEmptyQueues({
        connection,
        namespace,
        buildId: input.buildId,
        operationId,
        checkWindow: async () => ({ ...(await guard()), platform, expiresAt }),
      });
      await save('registration', registration);
    }
    assert.equal(registration.operationId, first);
    const candidate = { projectId: 'urm-app', phase: 'disabled-verified', ...input, workers: platform.workers };
    const plans = planServingRevisions(input, candidate, registration);
    const pins = [...platform.workers, snapshot.router, snapshot.dispatcher];
    const services = [];
    for (const plan of plans) {
      const pin = pins.find((p) => p.name === area + plan.id);
      services.push(await activateRevision({ api, guard, read, save, pin, plan, operationId: first, mutate }));
    }
    const service = connection.workflowService;
    if (mutate)
      await initializeRequestWorkerRoutes({
        namespace,
        service,
        from: null,
        to: input.buildId,
        operationId: first,
        guard,
        journal: (role, v) => save('route-' + role, v),
        readAttempt: (role) => read('route-' + role),
      });
    for (const role of roles) {
      const attempt = await read('route-' + role);
      const deploymentName = 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'production';
      assert(
        attempt?.operationId === first && attempt.to === input.buildId && attempt.deploymentName === deploymentName
      );
      const info = (await service.describeWorkerDeployment({ namespace, deploymentName })).workerDeploymentInfo;
      const r = info.routingConfig;
      assert(
        !r.rampingVersion &&
          !r.rampingDeploymentVersion &&
          r.currentDeploymentVersion?.buildId === input.buildId &&
          r.currentDeploymentVersion.deploymentName === deploymentName
      );
      assert.equal(info.lastModifierIdentity, 'request-handoff-' + first);
      const v = (
        await service.describeWorkerDeploymentVersion({
          namespace,
          deploymentVersion: { deploymentName, buildId: input.buildId },
        })
      ).workerDeploymentVersionInfo;
      assert(v.taskQueueInfos.every((q) => q.name === 'urm-' + role));
      assert.deepEqual(
        v.taskQueueInfos.map((q) => q.type).sort(),
        ['orchestration', 'media'].includes(role) ? [1, 2] : [2]
      );
    }
    await guard();
    const receipt = detail({ operationId: first, services });
    if (!mutate) assert.deepEqual(receipt, state.requestActivation);
    return { ...platform, requestActivation: receipt };
  } finally {
    await connection.close();
  }
}
/** Read-only check of a release whose workers have been replaced since it opened. */
export async function verifyWorkerFleet({ firestore, config, api, connect = connectProduction, reconcile }) {
  const { createSuccession } = await import('./temporal-succession.mjs');
  const { createTransport, operatorIdentityToken } = await import('./temporal-worker-succession.mjs');
  const connection = await connect(config.projectId + '.qwejt');
  try {
    const refuse = async () => assert.fail('This check cannot change workers');
    return await createSuccession({
      db: firestore, projectId: config.projectId, releaseId: config.releaseId, api,
      temporal: { namespace: config.projectId + '.qwejt', service: connection.workflowService },
      plansFor: refuse, probe: refuse, wake: refuse, holder: randomUUID(),
      reconcile: reconcile ?? createTransport({ identityToken: operatorIdentityToken }).reconcile,
    }).verifyFleet();
  } finally {
    await connection.close();
  }
}
async function connectProduction(namespace) {
  const { Connection } = require('@temporalio/client');
  const apiKey = execFileSync(
    'gcloud',
    ['secrets', 'versions', 'access', 'latest', '--secret=TEMPORAL_OPERATOR_API_KEY', '--project=urm-app'],
    { encoding: 'utf8', timeout: 30000 }
  ).trim();
  return Connection.connect({
    address: 'us-central1.gcp.api.temporal.io:7233',
    tls: true,
    apiKey,
    metadata: { 'temporal-namespace': namespace },
    interceptors: [],
    channelArgs: { 'grpc.enable_retries': 0 },
  });
}

// A live Hosting release is adopted only after the pinned version was published
// by the controlled Hosting deploy. Keep App Hosting frozen for DNS rollback.
export async function verifyClassicHosting({ api, config, receipt, expectedRelease, operationId, request = fetch, requireDomain = false }) {
  assert.equal(config.projectId, 'urm-app');
  assert.equal(receipt.commit, config.uiCommit);
  assert.match(receipt.version, /^sites\/urm-app\/versions\/[a-zA-Z0-9_-]+$/);
  assert.match(receipt.indexSHA256, /^[a-f0-9]{64}$/);
  const hosting = 'https://firebasehosting.googleapis.com/v1beta1/';
  const current = async () => {
    const live = (await api(hosting + 'sites/urm-app/releases?pageSize=1')).releases[0];
    assert.equal(live.version?.name, receipt.version);
    assert.equal(live.version.status, 'FINALIZED');
    // Hosting labels republishing an existing version ROLLBACK. Bind it to
    // our journaled operation and exact release, including the second read.
    if (live.type === 'ROLLBACK') {
      assert.match(operationId ?? '', /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
      assert.equal(live.name, expectedRelease);
      assert.equal(live.message, 'Controlled release ' + operationId);
    } else assert.equal(live.type, 'DEPLOY');
    assert.match(live.name, /^sites\/urm-app\/releases\/[a-zA-Z0-9_-]+$/);
    return live.name;
  };
  const release = await current();
  const domains = ['urm-app.web.app'];
  if (requireDomain) {
    const domain = await api(hosting + 'projects/urm-app/sites/urm-app/customDomains/uploader.upperroommedia.org');
    assert.equal(domain.ownershipState, 'OWNERSHIP_ACTIVE');
    assert.equal(domain.hostState, 'HOST_ACTIVE');
    assert.equal(domain.cert.state, 'CERT_ACTIVE');
    domains.push('uploader.upperroommedia.org');
  }
  for (const domain of domains) {
    for (const path of ['/login', '/admin/sermons', '/admin/series', '/']) {
      const response = await request('https://' + domain + path, {
        redirect: 'error',
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(15000),
      });
      assert.equal(response.status, 200);
      assert.equal(sha(Buffer.from(await response.arrayBuffer())), receipt.indexSHA256);
    }
  }
  assert.equal(await current(), release);
  return { uiBuild: receipt.version, uiRollout: release };
}

export async function verifyWakeQueues(api, platform, inputs) {
  const build = platform.workerBuildId,
    project = 'projects/urm-app/locations/us-central1';
  assert.equal(platform.firebaseProjectId, 'urm-app');
  assert.equal(build, inputs.input.buildId);
  const plans = prepare(inputs.input);
  const router = plans.router(Object.fromEntries(platform.workers.map((w) => [w.role, w.uri])));
  const names = ['urm-follow', 'urm-wake', ...[...roles, 'moses'].map((k) => 'urm-wake-' + k)];
  for (const id of names) {
    const name = project + '/queues/' + id + '-' + build.slice(0, 12);
    const q = await api('https://cloudtasks.googleapis.com/v2/' + name);
    assert.equal(q.name, name);
    assert.equal(q.state, 'RUNNING');
  }
  const sort = (filters) => [...filters].sort((a, b) => a.attribute.localeCompare(b.attribute));
  for (const trigger of [router.trigger, router.uploadTrigger, ...router.dispatchTriggers]) {
    const actual = await api('https://eventarc.googleapis.com/v1/' + trigger.name);
    assert.equal(actual.name, trigger.name);
    assert.equal(actual.serviceAccount, trigger.serviceAccount);
    assert.deepEqual(sort(actual.eventFilters), sort(trigger.eventFilters));
    assert.deepEqual(actual.destination, trigger.destination);
    assert.equal(actual.eventDataContentType, trigger.eventDataContentType);
    assert(Object.values(actual.conditions ?? {}).every((c) => !c.code));
  }
  const name = project + '/jobs/urm-dispatch-reconcile-' + build.slice(0, 20);
  const job = await api('https://cloudscheduler.googleapis.com/v1/' + name);
  const dispatch = await api(base + inputs.snapshot.dispatcher.name);
  assert.equal(job.name, name);
  assert.equal(job.state, 'ENABLED');
  assert.equal(job.httpTarget.httpMethod, 'POST');
  assert.equal(job.httpTarget.uri, dispatch.uri + '/reconcile');
  assert.equal(job.httpTarget.oidcToken.audience, dispatch.uri);
  assert.equal(job.httpTarget.oidcToken.serviceAccountEmail, identities.scheduler.email);
}

// Hosting has no caller-supplied idempotency key. Journal the precise source
// before sending. After a transport failure only reconcile a matching release.
export async function publishClassic({ api, guard, save, read, operationId, from, to, config, request, wait = sleep }) {
  assert.match(operationId, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  assert.equal(config.projectId, 'urm-app');
  assert.equal(to.commit, config.uiCommit);
  for (const v of [from, to.version]) assert.match(v, /^sites\/urm-app\/versions\/[a-zA-Z0-9_-]+$/);
  assert.notEqual(from, to.version);
  const path = 'https://firebasehosting.googleapis.com/v1beta1/sites/urm-app/releases';
  const message = 'Controlled release ' + operationId;
  const head = async () => (await api(path + '?pageSize=1')).releases[0];
  const intent = { from, to: to.version, operationId };
  await guard();
  const before = await head(),
    prior = await read();
  if (prior) {
    assert.deepEqual(prior, intent);
    assert.equal(
      before.version.name,
      to.version,
      'Ambiguous Hosting write. Check the release history before retrying.'
    );
    assert.equal(before.message, message);
  } else {
    assert.equal(before.version.name, from);
    await save(intent);
    await api(path + '?versionName=' + encodeURIComponent(to.version), 'POST', { message }, async () => {
      await guard();
      assert.equal((await head()).name, before.name);
    });
  }
  for (let i = 0; i < 18; i++) {
    await guard();
    const current = await head();
    assert.equal(current.version.name, to.version);
    assert.equal(current.message, message);
    try {
      const verified = await verifyClassicHosting({ api, config, receipt: to, request, expectedRelease: current.name, operationId });
      assert.equal(verified.uiRollout, current.name);
      return verified;
    } catch (e) {
      if (i === 17) throw e;
      await wait(3000);
    }
  }
}
