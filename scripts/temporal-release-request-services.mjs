// Verify a disabled request-service generation independently of the legacy
// worker-pool scaler. This receipt alone never authorizes routing or admission.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const workerSource = readFileSync(new URL('../ops/temporal/request-workers/service.cjs', import.meta.url), 'utf8');
import { isDeepStrictEqual } from 'node:util';
const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ensure = (condition, field) => {
  if (!condition) throw new Error('REQUEST_SERVICE_DRIFT_' + field);
};
function verifyCompute(actual, expected) {
  for (const key of ['serviceAccount', 'executionEnvironment', 'timeout', 'maxInstanceRequestConcurrency', 'volumes'])
    ensure(isDeepStrictEqual(actual[key], expected[key]), key);
  ensure(actual.containers.length === 1, 'CONTAINERS');
  const [c] = actual.containers,
    [p] = expected.containers;
  for (const key of ['name', 'command', 'args', 'image', 'env', 'volumeMounts', 'resources', 'workingDir'])
    ensure(isDeepStrictEqual(c[key], p[key]), key);
  ensure(c.resources.cpuIdle === true && !actual.vpcAccess && !actual.serviceMesh, 'BILLING_OR_NETWORK');
}
function zero(s) {
  ensure(
    !s.scaling?.minInstanceCount &&
      !s.scaling?.manualInstanceCount &&
      s.scaling?.maxInstanceCount === 1 &&
      (!s.scaling.scalingMode || s.scaling.scalingMode === 'AUTOMATIC'),
    'SCALING'
  );
}
export async function verifyRequestWorkers({ projectId, buildId, image, releaseId, plans, api, probe }) {
  assert(['urm-app', 'urm-app-staging'].includes(projectId));
  assert(/^[a-f0-9]{40}$/.test(buildId));
  assert(
    new RegExp('^us-central1-docker[.]pkg[.]dev/' + projectId + '/urm-temporal/worker@sha256:[a-f0-9]{64}$').test(image)
  );
  assert(/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(releaseId));
  assert.deepEqual(plans.map((p) => p.body.labels['urm-role']).sort(), roles);
  assert.equal(new Set(plans.map((p) => p.body.template.serviceAccount)).size, roles.length);
  const base = 'https://run.googleapis.com/v2/';
  const rows = await Promise.all(
    roles.map(async (role) => {
      const { id, body } = plans.find((p) => p.body.labels['urm-role'] === role);
      assert.equal(id, 'urm-http-' + role + '-' + buildId.slice(0, 12));
      const name = 'projects/' + projectId + '/locations/us-central1/services/' + id;
      const expected = body.template,
        c = expected.containers[0];
      const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
      ensure(
        isDeepStrictEqual(c.command, ['node']) &&
          isDeepStrictEqual(c.args, ['-e', workerSource]) &&
          env.TEMPORAL_DEPLOYMENT_NAME ===
            'urm-worker-' +
              (role === 'orchestration' ? '' : role + '-') +
              (projectId === 'urm-app' ? 'production' : 'staging') &&
          expected.serviceAccount.endsWith('@' + projectId + '.iam.gserviceaccount.com') &&
          Object.keys(env).length === c.env.length &&
          c.image === image &&
          env.TEMPORAL_WORKER_IMAGE === image &&
          env.REQUEST_RELEASE_ID === releaseId &&
          env.REQUEST_ENABLED === 'false' &&
          env.TEMPORAL_BUILD_ID === buildId &&
          env.TEMPORAL_TASK_QUEUES === 'urm-' + role &&
          env.TEMPORAL_DISPATCHER_ENABLED === 'false' &&
          env.FIREBASE_PROJECT_ID === projectId &&
          env.TEMPORAL_NAMESPACE === projectId + '.qwejt' &&
          env.TEMPORAL_CLOUD_RUN_SERVICE_ACCOUNT === expected.serviceAccount &&
          (projectId === 'urm-app-staging'
            ? env.STAGING_PROVIDER_MODE === 'sandbox'
            : !Object.hasOwn(env, 'STAGING_PROVIDER_MODE')),
        'BINDING'
      );
      const service = await api(base + name);
      const rev = service.latestReadyRevision;
      ensure(
        service.name === name &&
          service.uid &&
          service.etag &&
          !service.invokerIamDisabled &&
          !service.reconciling &&
          service.generation === service.observedGeneration &&
          service.terminalCondition?.state === 'CONDITION_SUCCEEDED' &&
          rev === service.latestCreatedRevision &&
          rev.startsWith(name + '/revisions/' + id + '-') &&
          /^[a-z0-9-]+$/.test(rev.split('/revisions/')[1]) &&
          service.trafficStatuses.length === 1 &&
          service.trafficStatuses[0].percent === 100 &&
          service.trafficStatuses[0].revision === rev.split('/').at(-1) &&
          !service.trafficStatuses[0].tag &&
          new RegExp('^https://' + id + '-[a-z0-9-]+[.]a[.]run[.]app$').test(service.uri),
        'SERVICE'
      );
      const [revision, policy] = await Promise.all([api(base + rev), api(base + name + ':getIamPolicy')]);
      ensure(
        revision.name === rev &&
          revision.uid &&
          revision.conditions.some((x) => x.type === 'Ready' && x.state === 'CONDITION_SUCCEEDED'),
        'REVISION'
      );
      for (const v of [service, service.template, revision]) zero(v);
      for (const v of [service.template, revision]) verifyCompute(v, expected);
      const member = 'serviceAccount:' + expected.serviceAccount;
      ensure(
        policy.etag &&
          policy.bindings?.some((b) => !b.condition && b.role === 'roles/run.viewer' && b.members.includes(member)) &&
          policy.bindings.every((b) => b.members.every((m) => !['allUsers', 'allAuthenticatedUsers'].includes(m))),
        'IAM'
      );
      return {
        role,
        name,
        uri: service.uri,
        uid: service.uid,
        etag: service.etag,
        revision: rev,
        revisionUid: revision.uid,
        iamEtag: policy.etag,
        planDigest: digest(body),
      };
    })
  );
  // Never send a wake until *every* observed revision is proven disabled.
  await Promise.all(
    rows.map(async (row) => {
      await probe(row.uri);
      const [s, p] = await Promise.all([api(base + row.name), api(base + row.name + ':getIamPolicy')]);
      ensure(
        s.uid === row.uid && s.etag === row.etag && s.latestReadyRevision === row.revision && p.etag === row.iamEtag,
        'CHANGED_DURING_CHECK'
      );
    })
  );
  return { schemaVersion: 1, phase: 'disabled-verified', projectId, releaseId, buildId, image, workers: rows };
}

// For a paused, already Temporal-owned staging release. Callers retain the
// operation lock and both wake paths. Each direction uses a fresh operation.
// A failed or ambiguous write stops the handoff. Resume observes native state
// against its saved attempt before sending any further compare-and-set.
export async function moveRequestWorkerRoutes(input) {
  assert(['urm-app-staging.qwejt', 'default'].includes(input.namespace));
  return moveRoutes(input, { environment: 'staging' });
}

// A later build, in either environment, while admission stays open. The caller
// holds the succession lease in place of a paused release. Unlike the two paths
// above, this one can finish a half-moved set of routes, forwards or back.
// Orchestration is always the edge: new coordinators never meet old activity
// workers on the way out, and stop starting first on the way back.
export async function handoffRequestWorkerRoutes(input) {
  const { environment, namespace, reverse = false } = input;
  const project = { production: 'urm-app', staging: 'urm-app-staging' }[environment];
  assert(project && [project + '.qwejt', 'default'].includes(namespace));
  // Controls moves next to orchestration. A waiting review checks for a new
  // version only when it wakes, so the gap between those two must stay short.
  const order = ['email', 'images', 'search', 'media', 'controls', 'orchestration'];
  return moveRoutes(input, { environment, resumable: true, order: reverse ? order.reverse() : order });
}

// Initial production has no old Temporal version. Never treat an unknown
// deployment, a missing registration, or a missing version as unversioned.
export async function initializeRequestWorkerRoutes(input) {
  assert(['urm-app.qwejt', 'default'].includes(input.namespace));
  assert.equal(input.from, null);
  return moveRoutes(input, { environment: 'production', initialCutover: true });
}
async function moveRoutes(
  { namespace, from, to, operationId, service, guard, journal, readAttempt, wait = (ms) => new Promise((r) => setTimeout(r, ms)) },
  {
    environment,
    initialCutover = false,
    resumable = false,
    order = ['controls', 'email', 'images', 'search', 'media', 'orchestration'],
  }
) {
  assert.match(operationId, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  const builds = initialCutover ? [to] : [from, to];
  for (const id of builds) assert.match(id, /^[0-9a-f]{40}$/);
  assert.notEqual(from, to);
  const identity = 'request-handoff-' + operationId;
  const inspect = async (role) => {
    const deploymentName = 'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + environment;
    const { workerDeploymentInfo: info, conflictToken } = await service.describeWorkerDeployment({
      namespace,
      deploymentName,
    });
    const route = info.routingConfig;
    const unversioned = initialCutover && route.currentVersion === '__unversioned__' && !route.currentDeploymentVersion;
    if (initialCutover) {
      const versions = info.versionSummaries;
      ensure(
        info.name === deploymentName &&
          versions?.length === 1 &&
          versions[0].deploymentVersion?.deploymentName === deploymentName &&
          versions[0].deploymentVersion.buildId === to,
        'FIRST_DEPLOYMENT'
      );
      ensure(!unversioned || !info.lastModifierIdentity, 'PRIOR_ROUTE');
    }
    ensure(
      conflictToken?.length &&
        !route.rampingVersion &&
        !route.rampingDeploymentVersion &&
        (unversioned || route.currentDeploymentVersion?.deploymentName === deploymentName),
      'ROUTING'
    );
    const current = unversioned ? null : route.currentDeploymentVersion.buildId;
    const saved = await readAttempt(role);
    if (saved)
      ensure(
        saved.operationId === operationId &&
          saved.from === from &&
          saved.to === to &&
          saved.deploymentName === deploymentName,
        'ATTEMPT'
      );
    if (resumable) {
      // A route may already be there, for example when a half-finished handoff is
      // reversed. If this operation wrote it, or tries to, no one else may have.
      ensure([from, to].includes(current), 'UNKNOWN_BUILD');
      ensure(
        !saved || info.lastModifierIdentity === (current === to ? identity : saved.priorIdentity),
        'FOREIGN_CHANGE'
      );
    } else if (current === to) {
      ensure(saved && info.lastModifierIdentity === identity, 'FOREIGN_CHANGE');
    } else ensure(current === from && !saved, 'AMBIGUOUS_WRITE');
    for (const buildId of builds) {
      const { workerDeploymentVersionInfo: v } = await service.describeWorkerDeploymentVersion({
        namespace,
        deploymentVersion: { deploymentName, buildId },
      });
      const types = ['orchestration', 'media'].includes(role) ? [1, 2] : [2];
      ensure(
        v.deploymentVersion?.buildId === buildId &&
          v.deploymentVersion.deploymentName === deploymentName &&
          v.taskQueueInfos.every((q) => q.name === 'urm-' + role) &&
          isDeepStrictEqual(v.taskQueueInfos.map((q) => q.type).sort(), types),
        'QUEUE_REGISTRATION'
      );
    }
    return {
      current,
      deploymentName,
      conflictToken,
      saved,
      priorIdentity: info.lastModifierIdentity,
      // IN_PROGRESS: some queues still use the previous route.
      settled: info.routingConfigUpdateState !== 1,
    };
  };
  await guard();
  // Check all destinations before touching any route.
  const initial = await Promise.all(order.map(inspect));
  for (const [index, role] of order.entries()) {
    await guard();
    const before = await inspect(role);
    ensure(
      before.current === initial[index].current &&
        Buffer.from(before.conflictToken).equals(Buffer.from(initial[index].conflictToken)),
      'CONFLICT'
    );
    if (before.current === to) continue;
    const { deploymentName, conflictToken } = before;
    // Sending again is safe on the resumable path. The token admits one change:
    // an earlier request still in flight either is that change, or is refused.
    if (!before.saved)
      await journal(role, {
        operationId,
        from,
        to,
        deploymentName,
        tokenSHA256: digest([...conflictToken]),
        ...(resumable ? { priorIdentity: before.priorIdentity } : {}),
      });
    await guard();
    await service.setWorkerDeploymentCurrentVersion({
      namespace,
      deploymentName,
      buildId: to,
      identity,
      conflictToken,
    });
    let after = await inspect(role);
    for (let i = 0; resumable && !after.settled && i < 60; i++) {
      await wait(500);
      after = await inspect(role);
    }
    ensure(after.current === to && (!resumable || after.settled), 'ROUTING');
  }
  await guard();
  const final = await Promise.all(order.map(inspect));
  ensure(
    final.every((r) => r.current === to),
    'INCOMPLETE'
  );
  return final.map(({ deploymentName, current }) => ({ deploymentName, buildId: current }));
}

// Lock documents are retained after commit and reused on contention. An active
// mutation is different: all its resources must still point to its own session.
// Take this snapshot inside the same transaction as the staging admission fence.
export async function assertRequestWorkerDrain(tx, db, protectedWorkflowIds, historicalJobs = []) {
  ensure(db.projectId === 'urm-app-staging', 'PROJECT');
  const [sessions, jobs, outbox, commands, uploads] = await Promise.all([
    tx.get(db.collection('temporalProviderMutationSessions').where('state', '==', 'active')),
    tx.get(
      db
        .collection('durableJobs')
        .where('state', 'in', [
          'needs_attention',
          'running',
          'queued',
          'retrying',
          'cancel_requested',
          'awaiting_source',
          'cancelling',
          'blocked',
          'pending',
        ])
    ),
    tx.get(db.collection('durableJobOutbox').where('state', '!=', 'dispatched')),
    tx.get(db.collection('durableJobCommands').where('state', '!=', 'dispatched')),
    tx.get(db.collection('durableUploadSessions').where('state', '!=', 'confirmed')),
  ]);
  const reviews = jobs.docs.filter((j) => j.get('state') === 'needs_attention');
  ensure(
    isDeepStrictEqual(reviews.map((j) => j.get('workflowId')).sort(), [...protectedWorkflowIds].sort()),
    'PROTECTED_WORKFLOWS'
  );
  for (const doc of sessions.docs) {
    const keys = doc.get('resourceKeys');
    ensure(
      reviews.some((j) => j.id === doc.get('scope.jobId')) &&
        Array.isArray(keys) &&
        keys.length > 0 &&
        keys.every((k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k)) &&
        new Set(keys).size === keys.length,
      'ACTIVE_SESSION'
    );
    const locks = await tx.getAll(...keys.map((k) => db.doc('temporalProviderMutationLocks/' + k)));
    ensure(
      locks.length === keys.length &&
        locks.every(
          (l) =>
            l.exists &&
            l.get('sessionId') === doc.id &&
            l.get('state') === 'held' &&
            l.get('jobId') === doc.get('scope.jobId')
        ),
      'UNOWNED_PROVIDER_LOCK'
    );
  }
  ensure(
    uploads.empty && [commands, outbox].every((q) => q.docs.every((d) => d.get('state') === 'diagnostic')),
    'PENDING_DISPATCH'
  );
  const otherJobs = jobs.docs
    .filter((j) => !reviews.includes(j))
    .map((d) => ({
      id: d.id,
      workflowId: d.get('workflowId'),
      state: d.get('state'),
      version: d.updateTime.toMillis(),
    }));
  ensure(isDeepStrictEqual(otherJobs, historicalJobs), 'UNEXPECTED_WORK');
  return { reviews: reviews.map((j) => j.id).sort(), otherJobs };
}

// Separate preflight from activation. This command cannot acquire an operation
// lock, issue an authenticated wake or write admission/route state.
export async function checkRequestServiceCandidate(args) {
  const { readFile } = await import('node:fs/promises');
  const { execFileSync } = await import('node:child_process');
  const { createReleaseApi } = await import('./temporal-release-api.mjs');
  assert(args.length === 4 && args[0] === '--manifest' && args[2] === '--sha256');
  const bytes = await readFile(args[1]);
  ensure(createHash('sha256').update(bytes).digest('hex') === args[3], 'MANIFEST');
  const { projectId, buildId, image, releaseId, plans } = JSON.parse(bytes);
  const token = (kind) =>
    execFileSync('gcloud', ['auth', 'print-' + kind + '-token'], { encoding: 'utf8', timeout: 30000 }).trim();
  const access = token('access'),
    identity = token('identity');
  const api = createReleaseApi({ getAccessToken: () => access });
  const probe = async (uri) => {
    for (const [auth, status] of [
      [false, 403],
      [true, 204],
    ]) {
      const res = await fetch(uri + '/check', {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(90000),
        headers: auth ? { Authorization: 'Bearer ' + identity } : {},
      });
      await res.body?.cancel();
      ensure(res.status === status, auth ? 'RUNTIME_CHECK' : 'PUBLIC_CHECK');
    }
  };
  return verifyRequestWorkers({ projectId, buildId, image, releaseId, plans, api, probe });
}
