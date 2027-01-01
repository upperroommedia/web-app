// Replace the request workers behind an open release, one build at a time.
//
// The release documents never change: a later build is a separate generation
// whose parent is the release's compatibility commit. The router, dispatcher,
// queues, triggers and schedules keep the names they were created with. Each
// build has only its own six role services.
//
// Rules that hold at every step:
// - One operation at a time, held by one lease, and never beside a release lock.
// - Every external write is journaled first and fenced by an etag, a revision
//   name or a conflict token. Running a step again completes it.
// - Temporal keeps every domain. Nothing here can return work to the old writers.
// - What to do next follows from the running system, not from how far a record
//   says an earlier process came. Each change writes a complete state: the router
//   always gets its program, image and variables together.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { handoffRequestWorkerRoutes, verifyRequestWorkers } from './temporal-release-request-services.mjs';
import { verifyServingTemplate } from './temporal-request-activation.mjs';
import { dispatcherLimits, followNewestKey } from '../ops/temporal/request-workers/production.mjs';

export const roles = ['controls', 'email', 'images', 'media', 'orchestration', 'search'];
export const FLEET = '_control/requestWorkerFleet';
export const generationPath = (build) => '_control/requestWorkers-' + build;
export const journalPath = (operationId, key) => '_control/requestWorkerSuccession-' + operationId + '-' + key;
const domains = ['accounts', 'bundles', 'emails', 'images', 'media', 'publishing', 'search'];
const base = 'https://run.googleapis.com/v2/';
const BUILD = /^[a-f0-9]{40}$/;
const UUID = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const LEASE_MS = 5 * 60_000;
const REGISTRATION_MS = 30 * 60_000;
// No sent request outlives this: every Temporal call carries a shorter deadline.
export const IN_FLIGHT_MS = 60_000;
export const POLLER_QUIET_MS = 90_000;
const MAX_REVISIONS = 6;
const LATEST = 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST';
/** Firestore does not promise to return the fields of a map in the order they were written. */
const sorted = (v) =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v;
const digest = (value) => createHash('sha256').update(JSON.stringify(sorted(value))).digest('hex');
const plain = (value) => JSON.parse(JSON.stringify(value));
const refuse = (code, detail) => {
  throw Object.assign(new Error(detail ? code + ': ' + detail : code), { code });
};
const need = (condition, code, detail) => condition || refuse(code, detail);
const withoutRevision = ({ revision, ...template }) => template;
const short = (build) => build.slice(0, 12);
const last = (name) => name.split('/').at(-1);
const millis = (t) => (t ? Number(t.seconds ?? 0) * 1000 + Math.floor(Number(t.nanos ?? 0) / 1e6) : 0);
export const deploymentName = (role, environment) =>
  'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + environment;
const handoffIdentity = (operationId) => 'request-handoff-' + operationId;
/** Temporal has never sent this version any work. Every field must say so. */
const neverRouted = (v) =>
  v.status === 1 &&
  !v.drainageInfo &&
  !v.rampPercentage &&
  ['routingChangedTime', 'currentSinceTime', 'rampingSinceTime', 'lastCurrentTime', 'firstActivationTime', 'lastDeactivationTime'].every((k) => !millis(v[k]));
const queueTypes = (role) => (['orchestration', 'media'].includes(role) ? [1, 2] : [2]);

/** The release this succession extends. An emergency pause may stay in force while
 * routes move or return, but new workers can only register while work is admitted. */
export function assertRelease({ control, state, lock }, releaseId, { mayBePaused = false } = {}) {
  need(!lock.exists, 'RELEASE_OPERATION_ACTIVE', 'finish or inspect the other release operation first');
  const c = control.data(),
    s = state.data();
  need(c?.releaseId === releaseId && s?.releaseId === releaseId, 'RELEASE_CHANGED');
  need(Number.isSafeInteger(c.revision) && c.revision === s.controlRevision, 'RELEASE_CHANGED');
  need(BUILD.test(s.compatibilityCommit ?? ''), 'RELEASE_CHANGED');
  need(
    c.domains &&
      Object.keys(c.domains).sort().join() === domains.join() &&
      Object.values(c.domains).every((d) => d.owner === 'temporal'),
    'TEMPORAL_DOES_NOT_OWN_EVERY_DOMAIN'
  );
  const open =
    c.admission === 'open' && s.phase === 'complete' && Object.values(c.domains).every((d) => d.admission === 'open');
  // After `resume`, the release waits in ui-ready until it is opened again.
  const paused = c.admission === 'paused' && ['paused-for-recovery', 'ui-ready'].includes(s.phase);
  need(open || (mayBePaused && paused), 'RELEASE_NOT_OPEN');
  return s.compatibilityCommit;
}

export function createSuccession({
  db,
  projectId,
  releaseId,
  api,
  temporal,
  plansFor,
  routerAccount,
  routerProgram,
  probe,
  wake,
  /** Sends one recovery check to the router and returns its HTTP status. */
  reconcile,
  holder,
  now = Date.now,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
}) {
  const environment = { 'urm-app': 'production', 'urm-app-staging': 'staging' }[projectId];
  assert(environment && UUID.test(releaseId) && UUID.test(holder));
  const area = 'projects/' + projectId + '/locations/us-central1/services/';
  const { service, namespace } = temporal;
  const refs = ['temporalRelease', 'temporalReleaseState', 'temporalReleaseOperation'].map((k) => db.doc('_control/' + k));
  const fleetRef = db.doc(FLEET);
  const generationRef = (build) => db.doc(generationPath(build));

  async function readAll(tx) {
    const [control, state, lock, fleet] = await tx.getAll(...refs, fleetRef);
    return { control, state, lock, fleet: fleet.exists ? fleet.data() : undefined };
  }
  const readFleet = async () => (await fleetRef.get()).data();
  function checkFleet(fleet) {
    need(fleet?.schemaVersion === 1 && fleet.projectId === projectId && fleet.releaseId === releaseId, 'FLEET_CHANGED');
    return fleet;
  }

  /** Run inside a transaction that proves this process still controls the operation. */
  async function owned(operationId, options, change) {
    return db.runTransaction(async (tx) => {
      const all = await readAll(tx);
      assertRelease(all, releaseId, options);
      const fleet = checkFleet(all.fleet);
      const op = fleet.operation;
      need(op?.id === operationId, 'OPERATION_CHANGED');
      need(op.lease?.holder === holder && op.lease.expiresAt > now(), 'LEASE_LOST', 'another process may hold it');
      return change(tx, fleet, op);
    });
  }
  const renew = (operationId, options) =>
    owned(operationId, options, async (tx, fleet, op) => {
      tx.update(fleetRef, { operation: { ...op, lease: { holder, expiresAt: now() + LEASE_MS } } });
    });
  const patch = (operationId, options, fields) =>
    owned(operationId, options, async (tx, fleet, op) => {
      const next = { ...op, ...fields, lease: { holder, expiresAt: now() + LEASE_MS } };
      tx.update(fleetRef, { operation: next });
      return next;
    });
  /** Create once. A later attempt must agree with what was recorded before the write. */
  async function journal(operationId, options, key, value) {
    const ref = db.doc(journalPath(operationId, key));
    return owned(operationId, options, async (tx) => {
      const saved = await tx.get(ref);
      if (saved.exists) {
        const { at, ...rest } = saved.data();
        need(digest(rest) === digest(plain(value)), 'JOURNAL_CONFLICT', key);
        return saved.data();
      }
      const entry = { ...plain(value), at: now() };
      tx.create(ref, entry);
      return entry;
    });
  }
  /** An identifier names one operation for ever. Its journal must never steer another one. */
  async function claim(tx, operationId) {
    const ref = db.doc(journalPath(operationId, 'started'));
    need(!(await tx.get(ref)).exists, 'OPERATION_ID_USED', 'choose a new identifier');
    return () => tx.create(ref, { at: now() });
  }
  const readJournal = async (operationId, key) => (await db.doc(journalPath(operationId, key)).get()).data();

  /** Take the lease of the recorded operation, or wait for it to expire. */
  async function hold(options) {
    const held = await readFleet();
    if (held?.operation) await requireTraffic(held.anchors);
    return db.runTransaction(async (tx) => {
      const all = await readAll(tx);
      assertRelease(all, releaseId, options);
      const op = checkFleet(all.fleet).operation;
      need(op, 'NO_OPERATION', 'nothing is in progress');
      need(!op.lease || op.lease.holder === holder || op.lease.expiresAt <= now(), 'LEASE_HELD', 'another process holds this operation');
      const next = { ...op, lease: { holder, expiresAt: now() + LEASE_MS } };
      tx.update(fleetRef, { operation: next });
      return next;
    });
  }
  /** Let the next command start at once. An expired or stolen lease is left alone. */
  async function release() {
    await db.runTransaction(async (tx) => {
      const op = (await tx.get(fleetRef)).data()?.operation;
      if (op?.lease?.holder === holder) tx.update(fleetRef, { operation: { ...op, lease: null } });
    });
  }

  // ---- Temporal, read only -------------------------------------------------
  async function route(role) {
    const name = deploymentName(role, environment);
    const { workerDeploymentInfo: info } = await service.describeWorkerDeployment({ namespace, deploymentName: name });
    const r = info.routingConfig;
    return {
      current: r.currentDeploymentVersion?.deploymentName === name ? r.currentDeploymentVersion.buildId : null,
      modifier: info.lastModifierIdentity || null,
      ramping: r.rampingDeploymentVersion?.buildId || r.rampingVersion || null,
    };
  }
  async function routes() {
    return Object.fromEntries(await Promise.all(roles.map(async (role) => [role, await route(role)])));
  }
  async function version(role, build) {
    const { workerDeploymentVersionInfo: v, versionTaskQueues } = await service.describeWorkerDeploymentVersion({
      namespace,
      deploymentVersion: { deploymentName: deploymentName(role, environment), buildId: build },
      reportTaskQueueStats: true,
    });
    need(v?.deploymentVersion?.buildId === build, 'VERSION_UNCONFIRMED', role);
    return { ...v, stats: versionTaskQueues ?? [] };
  }
  /** The roles whose work has ever gone to this build, whoever sent it there. */
  async function everRouted(build) {
    const found = await Promise.all(
      roles.map(async (role) => {
        try {
          return !neverRouted(await version(role, build));
        } catch (e) {
          // It was never registered, so no route can have named it.
          if (e.code === 5) return false;
          throw e;
        }
      })
    );
    return roles.filter((_, i) => found[i]);
  }
  async function registered(role, build) {
    const v = await version(role, build);
    const types = v.taskQueueInfos.map((q) => q.type).sort();
    return v.taskQueueInfos.every((q) => q.name === 'urm-' + role) && types.join() === queueTypes(role).join();
  }
  /** Every open run, described from its own history service rather than visibility alone. */
  async function openRuns() {
    const runs = [];
    let nextPageToken;
    do {
      const page = await service.listWorkflowExecutions({
        namespace,
        query: 'ExecutionStatus = "Running"',
        pageSize: 200,
        nextPageToken,
      });
      for (const { execution } of page.executions) {
        const describe = (which) =>
          service.describeWorkflowExecution({ namespace, execution: which }).catch((e) => {
            if (e.code !== 5) throw e;
          });
        let d = await describe(execution);
        // It may have continued as a new run that the list does not show yet.
        if (d && d.workflowExecutionInfo.status !== 1) d = await describe({ workflowId: execution.workflowId });
        if (d?.workflowExecutionInfo.status !== 1) continue;
        const info = d.workflowExecutionInfo;
        if (runs.some((r) => r.workflowId === execution.workflowId)) continue;
        const v = info.versioningInfo;
        runs.push({
          workflowId: execution.workflowId,
          runId: info.execution?.runId ?? execution.runId,
          type: info.type.name,
          deployment: v?.deploymentVersion?.deploymentName ?? null,
          build: v?.deploymentVersion?.buildId ?? null,
          moving: v?.versionTransition?.deploymentVersion?.buildId ?? null,
          override: v?.versioningOverride?.pinned?.version?.buildId ?? null,
          activities: (d.pendingActivities ?? []).map((a) => ({
            type: a.activityType.name,
            // STARTED or CANCEL_REQUESTED: a worker is executing it now.
            running: [2, 3].includes(a.state),
            build: a.lastDeploymentVersion?.buildId ?? null,
          })),
        });
      }
      nextPageToken = page.nextPageToken?.length ? page.nextPageToken : undefined;
    } while (nextPageToken);
    return runs;
  }

  /** Why a build cannot be retired yet. An empty list is the only permission.
   * Unknown and out-of-date answers are reasons, exactly like "still draining". */
  async function assess(build) {
    const reasons = [];
    const observedAt = now();
    const recorded = (await readFleet())?.routed?.[build];
    const attempt = async (label, work) => {
      try {
        await work();
      } catch (e) {
        reasons.push(label + ' could not be confirmed (' + (e.code ?? e.name ?? 'error') + ')');
      }
    };
    await attempt('Workflow runs', async () => {
      for (const run of await openRuns()) {
        if ([run.build, run.override, run.moving].includes(build)) reasons.push('run ' + run.workflowId + ' (' + run.type + ') is pinned to it');
        for (const a of run.activities)
          if (a.running && (a.build === build || !a.build))
            reasons.push('activity ' + a.type + ' of ' + run.workflowId + (a.build ? ' is running on it' : ' is running on an unknown build'));
      }
    });
    for (const role of roles)
      await attempt('Role ' + role, async () => {
        const { current, ramping } = await route(role);
        if (!current) reasons.push(role + ' has no confirmed current build');
        if ([current, ramping].includes(build)) reasons.push(role + ' still routes new work to it');
        const v = await version(role, build);
        const drainage = v.drainageInfo;
        // The build has no route here, so its last routing change is when it lost
        // one. The server leaves lastDeactivationTime empty in some versions.
        const left = Math.max(millis(v.routingChangedTime), millis(v.lastDeactivationTime)),
          changed = millis(drainage?.lastChangedTime),
          checked = millis(drainage?.lastCheckedTime);
        // A switch that stopped half-way leaves roles that never sent it anything.
        // Temporal has no drain to report for them. That is only believed when this
        // procedure recorded the same, after everything it had sent was settled.
        if (recorded && !recorded.includes(role) && neverRouted(v)) {
          if (await polls(role, build)) reasons.push(role + ' is still polling');
        } else if (!drainage || ![1, 2].includes(drainage.status)) reasons.push(role + ' drainage status is unknown');
        else if (drainage.status !== 2) reasons.push(role + ' is still draining');
        // The verdict must belong to this drain, not to an earlier one that
        // ended when the build became current again.
        else if (!left || changed < left || checked < changed || checked > observedAt + IN_FLIGHT_MS)
          reasons.push(role + ' drainage status is out of date');
        const waiting = v.stats.filter((q) => Number(q.stats?.approximateBacklogCount ?? NaN) !== 0);
        if (v.stats.length !== queueTypes(role).length) reasons.push(role + ' backlog is unknown');
        else if (waiting.length) reasons.push(role + ' still has queued work');
      });
    return { build, observedAt, eligible: reasons.length === 0, reasons };
  }
  /** Its services stop polling about 12 seconds after their last wake. */
  async function polls(role, build) {
    for (const taskQueueType of queueTypes(role)) {
      const { pollers } = await service.describeTaskQueue({ namespace, taskQueue: { name: 'urm-' + role }, taskQueueType });
      if ((pollers ?? []).some((p) => p.deploymentOptions?.buildId === build && millis(p.lastAccessTime) > now() - POLLER_QUIET_MS)) return true;
    }
    return false;
  }
  async function polling(build) {
    const active = await Promise.all(roles.map((role) => polls(role, build)));
    return roles.filter((_, i) => active[i]);
  }

  // ---- Cloud Run -----------------------------------------------------------
  const get = async (id) => {
    try {
      return await api(base + area + id);
    } catch (e) {
      if (e.status === 404) return undefined;
      throw e;
    }
  };
  const settled = (s) => !s.reconciling && s.observedGeneration === s.generation;
  const ready = (s) =>
    settled(s) && s.terminalCondition?.state === 'CONDITION_SUCCEEDED' && s.latestReadyRevision === s.latestCreatedRevision;
  async function settle(operationId, options, id) {
    for (let i = 0; i < 150; i++) {
      const s = await get(id);
      need(s, 'SERVICE_MISSING', id);
      if (settled(s)) return s;
      await sleep(2000);
      if (i % 30 === 29) await renew(operationId, options);
    }
    refuse('SERVICE_NOT_SETTLED', id);
  }
  function private_(s, policy) {
    need(
      s.name.startsWith(area) && s.uid && s.etag && !s.invokerIamDisabled && !s.scaling?.minInstanceCount && !s.scaling?.manualInstanceCount,
      'SERVICE_DRIFT',
      last(s.name)
    );
    need(
      !(policy.bindings ?? []).some((b) => b.members.some((m) => ['allUsers', 'allAuthenticatedUsers'].includes(m))),
      'PUBLIC_SERVICE',
      last(s.name)
    );
  }
  /** A new revision gets requests only while all traffic goes to the latest one. After
   * a pin to one named revision, Cloud Run accepts an update and nothing uses it. */
  function followsLatest(s) {
    return [s.traffic?.length ? s.traffic : s.trafficStatuses, s.trafficStatuses].every(
      (t) => t?.length === 1 && t[0].type === LATEST && t[0].percent === 100 && !t[0].tag
    );
  }
  const requireLatest = (s) =>
    need(
      followsLatest(s),
      'TRAFFIC_PINNED',
      last(s.name) + ' must send 100% of its traffic to LATEST, and not to a named revision, a tag or a split. It serves ' +
        (s.trafficStatuses ?? []).map((t) => t.revision + ' (' + (t.percent ?? 0) + '%)').join(', ') + '; its latest revision is ' + last(s.latestReadyRevision ?? 'none') +
        '. Set it with `gcloud run services update-traffic ' + last(s.name) + ' --project=' + projectId + ' --region=us-central1 --to-latest`, then repeat the same command'
    );
  /** Before any step: the two services that every move between builds updates. */
  async function requireTraffic(anchors) {
    for (const id of [routerId({ anchors }), dispatcherId({ anchors })]) {
      const s = await get(id);
      need(s, 'ANCHOR_MISSING', id);
      requireLatest(s);
    }
  }
  /** Put one exact template live under a name this operation owns. Cloud Run refuses
   * a second revision with the same name, so sending again cannot create another.
   * A repeated command goes on with new names, so a lack of quota never ends an operation.
   * @param undoes The tag of this operation's own change that this one takes back. A dead
   * process may have sent that change, and it can arrive after this one has looked. */
  async function revise(operationId, options, id, tag, build, undoes) {
    const key = 'revision-' + id + '-' + tag;
    const start = await settle(operationId, options, id);
    const plan = await readJournal(operationId, key);
    const template = plan ? plan.template : plain(build(start));
    const entry =
      plan ??
      (await journal(operationId, options, key, { id, uid: start.uid, prior: start.latestCreatedRevision, previous: withoutRevision(start.template), template }));
    const first = [id, tag, operationId.slice(0, 8)].join('-');
    const nameAt = (i) => first + (i ? '-r' + (i + 1) : '');
    const path = area + id + '/revisions/';
    // This operation may have got further before a crash. Anything else is foreign.
    const reached = (s) => {
      if (s.latestCreatedRevision === entry.prior) return -1;
      const name = last(s.latestCreatedRevision);
      const undone = [id, undoes, operationId.slice(0, 8)].join('-');
      if (undoes && (name === undone || name.startsWith(undone + '-r'))) return -1;
      const i = name === first ? 0 : name.startsWith(first + '-r') ? Number(name.slice(first.length + 2)) - 1 : NaN;
      need(Number.isSafeInteger(i) && path + nameAt(i) === s.latestCreatedRevision, 'SERVICE_DRIFT', id);
      return i;
    };
    let index = Math.max(0, reached(await settle(operationId, options, id)));
    for (const end = index + MAX_REVISIONS; index < end; index++) {
      const name = nameAt(index),
        target = path + name;
      let s = await settle(operationId, options, id);
      need(s.uid === entry.uid, 'SERVICE_REPLACED', id);
      if (s.latestCreatedRevision !== target) {
        need(reached(s) < index, 'SERVICE_DRIFT', id);
        private_(s, await api(base + area + id + ':getIamPolicy'));
        // A new service whose first revision failed serves nothing yet, so it has no
        // traffic to look at. The check after the next revision is ready covers it.
        if (s.latestReadyRevision) requireLatest(s);
        await renew(operationId, options);
        try {
          await api(base + area + id + '?updateMask=template', 'PATCH', { etag: s.etag, template: { ...entry.template, revision: name } }, () =>
            renew(operationId, options)
          );
        } catch (e) {
          // 409 is an etag that moved or a name that exists. Look, never guess.
          if (e.status !== 409) throw e;
        }
        s = await settle(operationId, options, id);
        need(s.latestCreatedRevision === target, 'SERVICE_DRIFT', id);
      }
      if (!ready(s)) {
        // Usually the media disk quota, until an idle instance leaves after about 15
        // minutes. The attempts together outlast that. The previous
        // ready revision keeps all traffic meanwhile.
        log('revision ' + name + ' did not become ready: ' + (s.terminalCondition?.message ?? 'no reason given'));
        await sleep(180_000);
        await renew(operationId, options);
        continue;
      }
      requireLatest(s);
      need(s.trafficStatuses[0].revision === name, 'SERVICE_DRIFT', id);
      const live = await api(base + target);
      need(live.uid, 'SERVICE_DRIFT', id);
      for (const actual of [s.template, live]) verifyServingTemplate(actual, entry.template);
      private_(s, await api(base + area + id + ':getIamPolicy'));
      return { id, uid: s.uid, uri: s.uri, revision: name, revisionUid: live.uid, account: s.template.serviceAccount };
    }
    refuse('REVISION_NOT_READY', id + ': repeat the command to try again');
  }
  /** Every build made here runs one image. A build that earlier tooling assembled may
   * have patched one role, so an adopted record names the image of each. */
  const imageOfRole = (generation, role) => (generation.adopted && generation.workers[role].image) || generation.image;
  /** The router and dispatcher take one image from the build that work moves to. */
  const requireOneImage = (generation, build) =>
    need(generation?.image, 'BUILD_HAS_MIXED_IMAGES', 'the services of ' + build + ' run different images. It can finish its work and be retired, but work cannot return to it. Deploy a new build instead');
  /** The services of a serving build are exactly the ones its generation names. */
  async function verifyBuild(build) {
    const generation = (await generationRef(build).get()).data();
    need(generation?.phase === 'serving' && generation.buildId === build && generation.releaseId === releaseId, 'BUILD_NOT_SERVING', build);
    await Promise.all(
      roles.map(async (role) => {
        const id = 'urm-http-' + role + '-' + short(build),
          pin = generation.workers[role],
          s = await get(id);
        need(s && ready(s) && last(s.latestReadyRevision) === pin.revision, 'SERVICE_DRIFT', id);
        const live = await api(base + s.latestReadyRevision);
        const env = Object.fromEntries(live.containers[0].env.map((e) => [e.name, e.value]));
        need(
          live.uid === pin.revisionUid &&
            live.serviceAccount === pin.account &&
            live.containers[0].image === imageOfRole(generation, role) &&
            env.TEMPORAL_BUILD_ID === build &&
            env.REQUEST_ENABLED === 'true',
          'SERVICE_DRIFT',
          id
        );
        private_(s, await api(base + area + id + ':getIamPolicy'));
        need(await registered(role, build), 'VERSION_UNCONFIRMED', role);
      })
    );
    return generation;
  }
  const setEnv = (container, values) => {
    container.env = container.env.filter((e) => !Object.hasOwn(values, e.name));
    for (const [name, value] of Object.entries(values)) if (value !== undefined) container.env.push({ name, value });
  };
  const envOf = (c) => Object.fromEntries(c.env.map((e) => [e.name, e.value]));
  /** The first router program ignores or rejects the names of further builds. A
   * production router then answers no recovery check, or cannot wake the build. */
  const understands = ({ args, env }) => {
    const e = envOf({ env });
    if (args?.[1]?.includes('REQUEST_ROUTER_BUILD_RETIRED')) return true;
    if (environment === 'production') return !e.REQUEST_ACTIVE_BUILD && !e.REQUEST_DRAIN_BUILD && !e.REQUEST_ROUTER_BUILD_RETIRED;
    return !e.REQUEST_DRAIN_BUILD?.includes(',') && !e.REQUEST_ROUTER_BUILD_RETIRED;
  };
  /** A router keeps watching the build it is named after until that one is retired. */
  const alsoWatched = (e) => {
    const named = (e.REQUEST_DRAIN_BUILD ?? '').split(',').filter(Boolean);
    if (e.REQUEST_ROUTER_BUILD_RETIRED !== 'true') named.push(e.REQUEST_BUILD);
    return [...new Set(named)].filter((b) => b !== (e.REQUEST_ACTIVE_BUILD || e.REQUEST_BUILD));
  };
  const routerIdentity = ({ template: { containers: [c] } }) => ({ image: c.image, program: digest(c.args) });
  const routerId = (fleet) => 'urm-http-router-' + short(fleet.anchors.router);
  const dispatcherId = (fleet) => 'urm-dispatch-' + fleet.anchors.dispatcher.slice(0, 20);
  /** One build takes new work. The rest are only watched until they finish theirs. */
  function reviseRouter(op, options, fleet, tag, { active, draining, image }, undoes) {
    const watched = [active, ...draining];
    return revise(op.id, options, routerId(fleet), tag, (s) => {
      const template = plain(s.template);
      delete template.revision;
      const c = template.containers[0];
      need(c.env.find((e) => e.name === 'REQUEST_BUILD')?.value === fleet.anchors.router, 'ROUTER_DRIFT');
      setEnv(c, {
        REQUEST_ACTIVE_BUILD: active,
        REQUEST_DRAIN_BUILD: draining.length ? draining.join(',') : undefined,
        REQUEST_ROUTER_BUILD_RETIRED: watched.includes(fleet.anchors.router) ? undefined : 'true',
      });
      // Always the program that belongs to these values. Nothing here relies on
      // an earlier step having installed it.
      c.image = image;
      c.args = ['-e', routerProgram];
      return followNewestKey(template);
    }, undoes);
  }
  /** The only proof that waiting work will be found: the router's own check, on
   * the real system, answering for every build it watches. */
  async function confirmRouter(fleet, op) {
    const s = await get(routerId(fleet));
    need(s && ready(s) && understands(s.template.containers[0]), 'ROUTER_DRIFT');
    for (let i = 0; ; i++) {
      // A new revision takes a few seconds to receive every request.
      if (op) await sleep(10_000);
      const status = await reconcile(s.uri);
      if (status === 204) break;
      log('the router answered its recovery check with ' + status);
      need(i < 4, 'ROUTER_NOT_WORKING', 'waiting work would not be found');
      if (!op) await sleep(10_000);
      else await renew(op.id, anyTime);
    }
    return routerIdentity(s);
  }
  const limitsOf = ({ timeout, maxInstanceRequestConcurrency }) => ({ timeout, maxInstanceRequestConcurrency });
  /** A new build always gets the dispatcher limits of its own source. A build that
   * takes over again gets back exactly those that it ran with. */
  function reviseDispatcher(op, options, fleet, tag, { build, image, limits }) {
    return revise(op.id, options, dispatcherId(fleet), tag, (s) => {
      const template = plain(s.template);
      delete template.revision;
      Object.assign(template, limits);
      const c = template.containers[0];
      c.image = image;
      const own = build === fleet.anchors.dispatcher;
      setEnv(c, { TEMPORAL_BUILD_ID: build, TEMPORAL_DISPATCH_SERVICE_BUILD: own ? undefined : fleet.anchors.dispatcher });
      return followNewestKey(template);
    });
  }

  // ---- Steps ---------------------------------------------------------------
  /** Read the running system once and record it. It must already be unambiguous. */
  async function observeFleet(anchors) {
    for (const id of [anchors.router, anchors.dispatcher]) assert.match(id, BUILD);
    const live = await routes();
    const builds = new Set(roles.map((role) => live[role].current));
    need(builds.size === 1 && !builds.has(null) && roles.every((r) => !live[r].ramping), 'ROUTES_NOT_UNIFORM');
    const [activeBuild] = builds;
    const fleet = { anchors };
    const [router, dispatcher] = await Promise.all([get(routerId(fleet)), get(dispatcherId(fleet))]);
    need(router && dispatcher && ready(router) && ready(dispatcher), 'ANCHOR_MISSING');
    [router, dispatcher].forEach(requireLatest);
    const r = envOf(router.template.containers[0]),
      d = envOf(dispatcher.template.containers[0]);
    need(understands(router.template.containers[0]), 'ROUTER_DRIFT');
    need(r.REQUEST_BUILD === anchors.router && r.REQUEST_ENABLED !== 'false', 'ROUTER_DRIFT');
    need((r.REQUEST_ACTIVE_BUILD || r.REQUEST_BUILD) === activeBuild, 'ROUTER_AND_ROUTES_DISAGREE');
    need(d.TEMPORAL_DISPATCH_ADMISSION === 'enabled' && BUILD.test(d.TEMPORAL_BUILD_ID), 'DISPATCHER_DRIFT');
    const draining = alsoWatched(r);
    const builds_ = Object.fromEntries(await Promise.all([activeBuild, ...draining].map(async (b) => [b, await observeBuild(b)])));
    // Without this there would be no way back from the first switch.
    requireOneImage(builds_[activeBuild], activeBuild);
    return { activeBuild, draining, builds: builds_, router: routerIdentity(router), dispatcherImage: dispatcher.template.containers[0].image, dispatcherBuild: d.TEMPORAL_BUILD_ID, dispatcherLimits: limitsOf(dispatcher.template) };
  }
  async function observeBuild(build) {
    const workers = {};
    for (const role of roles) {
      const s = await get('urm-http-' + role + '-' + short(build));
      need(s && ready(s), 'SERVICE_DRIFT', role);
      const live_ = await api(base + s.latestReadyRevision);
      const env = Object.fromEntries(live_.containers[0].env.map((e) => [e.name, e.value]));
      need(env.TEMPORAL_BUILD_ID === build && env.REQUEST_ENABLED === 'true' && env.REQUEST_RELEASE_ID === releaseId, 'SERVICE_DRIFT', role);
      need(await registered(role, build), 'VERSION_UNCONFIRMED', role);
      workers[role] = binding(role, { revision: last(s.latestReadyRevision), revisionUid: live_.uid, account: live_.serviceAccount });
      workers[role].image = live_.containers[0].image;
    }
    const images = new Set(roles.map((role) => workers[role].image));
    return { ...(images.size === 1 ? { image: workers[roles[0]].image } : {}), workers };
  }
  const binding = (role, { revision, revisionUid, account }) => ({
    revision,
    revisionUid,
    account,
    queue: 'urm-' + role,
    deploymentName: deploymentName(role, environment),
  });

  // Builds that were running before this record existed get one here.
  async function recordObserved(tx, seen, parentBuild, operationId) {
    const found = [];
    for (const build of [seen.activeBuild, ...seen.draining]) found.push([build, await tx.get(generationRef(build))]);
    need(seen.dispatcherBuild === seen.activeBuild || environment === 'staging', 'DISPATCHER_DRIFT');
    return () => {
      for (const [build, saved] of found) {
        const { image, workers } = seen.builds[build];
        if (saved.exists) {
          const g = saved.data();
          need(g.phase === 'serving' && roles.every((r) => g.workers[r].revision === workers[r].revision && imageOfRole(g, r) === workers[r].image), 'BUILD_NOT_SERVING', build);
        } else
          tx.create(saved.ref, { schemaVersion: 1, projectId, releaseId, parentBuild, buildId: build, ...(image && { image }), operationId, phase: 'serving', adopted: true, workers });
      }
    };
  }
  const firstFleet = (seen, anchors) => ({
    schemaVersion: 1,
    projectId,
    releaseId,
    anchors,
    activeBuild: seen.activeBuild,
    draining: seen.draining,
    retired: [],
    // Which roles ever sent work to a build. No entry means unknown, so all of them.
    routed: { [seen.activeBuild]: roles },
    router: seen.router,
    // Returning to a build must also return the exact dispatcher it ran with.
    dispatchers: { [seen.activeBuild]: { build: seen.dispatcherBuild, image: seen.dispatcherImage, limits: seen.dispatcherLimits } },
  });

  /** Record the intention to deploy. `contracts` holds one receipt for each build still running. */
  async function begin({ operationId, to, image, anchors, contracts }) {
    assert(UUID.test(operationId) && BUILD.test(to));
    assert.match(image, new RegExp('^us-central1-docker[.]pkg[.]dev/' + projectId + '/urm-temporal/worker@sha256:[a-f0-9]{64}$'));
    const existing = await readFleet();
    if (existing?.operation?.id === operationId) return hold();
    const seen = existing ? undefined : await observeFleet(anchors);
    if (existing) {
      need(digest(existing.anchors) === digest(plain(anchors)), 'ANCHOR_CHANGED');
      await requireTraffic(anchors);
    }
    await assertTypesUnused(contracts);
    const recorded = await db.runTransaction(async (tx) => {
      const all = await readAll(tx);
      const parentBuild = assertRelease(all, releaseId);
      need(Boolean(all.fleet) === Boolean(existing), 'FLEET_CHANGED');
      const fleet = all.fleet
        ? checkFleet(all.fleet)
        : firstFleet(seen, anchors);
      need(!fleet.operation, 'OPERATION_ACTIVE', fleet.operation?.id);
      need(![fleet.activeBuild, ...fleet.draining].includes(to), 'BUILD_ALREADY_RUNNING', 'use rollback to return to it');
      need(!fleet.retired.includes(to), 'BUILD_RETIRED', 'deploy a new commit instead');
      // The first record of a system may find one more, left by earlier tooling.
      need(fleet.draining.length < (existing ? 2 : 3), 'TOO_MANY_DRAINING_BUILDS', 'retire one of ' + fleet.draining.map(short).join(', '));
      for (const from of [fleet.activeBuild, ...fleet.draining]) {
        const c = contracts.find((x) => x.from === from && x.to === to);
        need(c?.schemaVersion === 2 && !c.scope && /^[a-f0-9]{64}$/.test(c.digest), 'WORKER_CONTRACT_REQUIRED', from);
      }
      // The YouTube computer still runs the first build, also after its services are retired.
      need(contracts.some((c) => c.from === parentBuild && c.to === to), 'WORKER_CONTRACT_REQUIRED', parentBuild + ' (YouTube computer)');
      const target = await tx.get(generationRef(to));
      need(!target.exists, 'BUILD_ALREADY_RECORDED', to);
      const claimed = await claim(tx, operationId);
      const record = seen && (await recordObserved(tx, seen, parentBuild, operationId));
      const operation = {
        id: operationId,
        kind: 'deploy',
        phase: 'preparing',
        from: fleet.activeBuild,
        to,
        image,
        startedAt: now(),
        lease: { holder, expiresAt: now() + LEASE_MS },
        contracts: contracts.filter((c) => !c.scope).map(({ from, digest: d, backward, removedWorkflowTypes = [] }) => ({
          from,
          digest: d,
          backward,
          removedWorkflowTypes,
        })),
      };
      claimed();
      record?.();
      const next = { ...fleet, operation };
      if (all.fleet) tx.set(fleetRef, next);
      else tx.create(fleetRef, next);
      return operation;
    });
    log('recorded ' + short(recorded.from) + ' -> ' + short(to));
    return recorded;
  }

  async function deploying(phases) {
    const op = await hold({ mayBePaused: false });
    need(op.kind === 'deploy' && phases.includes(op.phase), 'WRONG_PHASE', op.kind + ' is ' + op.phase);
    return op;
  }
  /** Create the six services with polling off, private to the router. */
  async function prepare() {
    const op = await deploying(['preparing', 'prepared']);
    if (op.phase === 'prepared') return op;
    const plans = await plansFor({ buildId: op.to, image: op.image, from: op.from });
    assert.deepEqual(plans.map((p) => p.body.labels['urm-role']).sort(), roles);
    for (const { id, body } of plans) {
      const role = body.labels['urm-role'];
      assert.equal(id, 'urm-http-' + role + '-' + short(op.to));
      const labels = { ...body.labels, 'urm-succession': op.id };
      const entry = await journal(op.id, {}, 'service-' + role, { id, plan: digest(body) });
      assert.equal(entry.plan, digest(body));
      let s = await get(id);
      if (!s) {
        try {
          await api(base + area.slice(0, -1) + '?serviceId=' + id, 'POST', { ...body, labels }, () => renew(op.id, {}));
        } catch (e) {
          if (e.status !== 409) throw e;
        }
      }
      s = await settle(op.id, {}, id);
      need(s.labels?.['urm-succession'] === op.id, 'FOREIGN_SERVICE', id);
      if (!ready(s)) await revise(op.id, {}, id, 'prepare', () => body.template);
      const members = [
        ['roles/run.invoker', 'serviceAccount:' + routerAccount],
        ['roles/run.viewer', 'serviceAccount:' + body.template.serviceAccount],
      ];
      const policy = await api(base + area + id + ':getIamPolicy');
      const wanted = members.map(([name, member]) => ({ role: name, members: [member] }));
      const same = digest([...(policy.bindings ?? [])].sort((a, b) => a.role.localeCompare(b.role))) === digest(wanted);
      if (!same) {
        // A new service starts empty. Never edit a policy someone else has written.
        need(!policy.bindings?.length, 'FOREIGN_POLICY', id);
        await api(base + area + id + ':setIamPolicy', 'POST', { policy: { etag: policy.etag, bindings: wanted } }, () => renew(op.id, {}));
      }
      log('prepared ' + id);
    }
    const receipt = await verifyRequestWorkers({ projectId, buildId: op.to, image: op.image, releaseId, plans, api, probe });
    await journal(op.id, {}, 'candidate', {
      workers: receipt.workers.map(({ role, name, uri, uid, planDigest }) => ({ role, name, uri, uid, planDigest })),
    });
    return patch(op.id, {}, { phase: 'prepared' });
  }

  /** Let the new build introduce itself to Temporal. No route names it yet. */
  async function register() {
    const op = await deploying(['prepared', 'registering', 'ready']);
    if (op.phase === 'ready') return op;
    const candidate = await readJournal(op.id, 'candidate');
    const plans = await plansFor({ buildId: op.to, image: op.image, from: op.from });
    const workers = {};
    for (const { id, body } of plans) {
      const role = body.labels['urm-role'];
      const pin = candidate.workers.find((w) => w.role === role);
      const template = plain(body.template);
      template.containers[0].env.find((e) => e.name === 'REQUEST_ENABLED').value = 'true';
      const live = await revise(op.id, {}, id, 'serve', () => template);
      need(live.uid === pin.uid && live.uri === pin.uri, 'SERVICE_REPLACED', id);
      workers[role] = binding(role, live);
    }
    await owned(op.id, {}, async (tx, fleet, current) => {
      const ref = generationRef(op.to);
      const [saved, state] = await tx.getAll(ref, refs[1]);
      const record = {
        schemaVersion: 1,
        projectId,
        releaseId,
        parentBuild: state.data().compatibilityCommit,
        buildId: op.to,
        image: op.image,
        operationId: op.id,
        phase: 'registering',
        expiresAt: now() + REGISTRATION_MS,
        workers,
        contracts: op.contracts,
      };
      if (saved.exists) need(saved.get('operationId') === op.id && saved.get('phase') === 'registering', 'BUILD_ALREADY_RECORDED');
      tx.set(ref, record);
      tx.update(fleetRef, { operation: { ...current, phase: 'registering', lease: { holder, expiresAt: now() + LEASE_MS } } });
    });
    for (const { role, uri } of candidate.workers) {
      await renew(op.id, {});
      await probe(uri);
      for (let i = 0; ; i++) {
        await wake(uri);
        const known = await registered(role, op.to).catch((e) => {
          if (e.code === 5) return false;
          throw e;
        });
        if (known) break;
        need(i < 5, 'REGISTRATION_INCOMPLETE', role);
        await sleep(5000);
      }
      log('registered ' + role);
    }
    await owned(op.id, {}, async (tx, fleet, current) => {
      const ref = generationRef(op.to);
      const saved = (await tx.get(ref)).data();
      need(saved.phase === 'registering' && saved.operationId === op.id, 'BUILD_ALREADY_RECORDED');
      const { expiresAt, ...rest } = saved;
      tx.set(ref, { ...rest, phase: 'serving' });
      tx.update(fleetRef, { operation: { ...current, phase: 'ready', lease: { holder, expiresAt: now() + LEASE_MS } } });
    });
    return (await readFleet()).operation;
  }

  const anyTime = { mayBePaused: true };
  async function moveRoutes(op, reverse) {
    await handoffRequestWorkerRoutes({
      environment,
      namespace,
      service,
      operationId: op.id,
      from: op.from,
      to: op.to,
      reverse,
      guard: () => renew(op.id, anyTime),
      journal: (role, v) => journal(op.id, anyTime, 'route-' + role, v),
      readAttempt: (role) => readJournal(op.id, 'route-' + role),
      wait: sleep,
    });
  }
  const stillRunning = (op, fleet) =>
    [...new Set([op.from, fleet.activeBuild, ...fleet.draining])].filter((b) => b !== op.to);
  /** The one way that new work moves to another build: a switch, a rollback and a
   * return after a rollback. Each step sets a complete state, so none of them
   * depends on how far an earlier operation came. */
  async function moveTo(op) {
    const fleet = await readFleet();
    const target = await verifyBuild(op.to);
    requireOneImage(target, op.to);
    // The router's image always comes from the newer of the two builds.
    const image = op.older ? (await generationRef(op.from).get()).get('image') : target.image;
    // A build that never finished its own switch has no recorded dispatcher yet.
    const dispatcher = fleet.dispatchers[op.to] ?? { build: op.to, image: target.image, limits: dispatcherLimits };
    const moveDispatcher = () => reviseDispatcher(op, anyTime, fleet, 'dispatch', dispatcher);
    // Going back, the dispatcher returns first. This does not hold work back: every
    // dispatcher starts whatever was accepted, also a type that the old build lacks.
    // Such a run waits there, and starts when the newer build is current again.
    if (op.older) await moveDispatcher();
    const draining = stillRunning(op, fleet);
    await reviseRouter(op, anyTime, fleet, 'route', { active: op.to, draining, image });
    // It watches both builds and answers before any route changes, in either direction.
    await confirmRouter(fleet, op);
    await moveRoutes(op, Boolean(op.older));
    if (!op.older) await moveDispatcher();
    const router = await confirmRouter(fleet, op);
    await owned(op.id, anyTime, async (tx, current) => {
      const { operation, ...rest } = current;
      const dispatchers = { ...current.dispatchers, [op.to]: dispatcher };
      const routed = { ...current.routed, [op.to]: roles };
      tx.set(fleetRef, { ...rest, activeBuild: op.to, draining, routed, router, dispatchers, changedAt: now() });
    });
    log(short(op.to) + ' takes new work; ' + short(op.from) + ' is draining');
    await verifyFleet();
  }
  /** A type that the new build no longer has must have nothing left to finish. */
  async function typesInUse(types) {
    if (!types.length) return [];
    const open = (await openRuns()).filter((r) => types.includes(r.type)).map(({ workflowId, type }) => ({ workflowId, type, reason: 'open' }));
    const outbox = await db.collection('durableJobOutbox').where('state', '!=', 'dispatched').get();
    const accepted = outbox.docs
      .filter((d) => types.includes(d.get('dispatch.workflowType')))
      .map((d) => ({ workflowId: d.get('dispatch.workflowId'), type: d.get('dispatch.workflowType'), reason: 'accepted but not started' }));
    return [...open, ...accepted];
  }
  async function assertTypesUnused(contracts) {
    const used = await typesInUse([...new Set(contracts.flatMap((c) => c.removedWorkflowTypes ?? []))]);
    need(!used.length, 'WORKFLOW_TYPE_IN_USE', used.map((u) => u.type + ' ' + u.workflowId).join(', '));
  }
  async function switchOver() {
    let op = await hold(anyTime);
    need(op.kind === 'deploy' && ['ready', 'switching'].includes(op.phase), 'WRONG_PHASE', op.kind + ' is ' + op.phase);
    if (op.phase === 'ready') {
      await verifyBuild(op.from);
      const live = await routes();
      need(roles.every((r) => live[r].current === op.from && !live[r].ramping), 'ROUTES_NOT_UNIFORM');
      await assertTypesUnused(op.contracts);
      op = await patch(op.id, anyTime, { phase: 'switching' });
    }
    await moveTo(op);
  }

  /** Publishing repairs that an administrator approved, or must still approve. */
  async function repairsIn(runs) {
    const found = [];
    for (const run of runs) {
      const jobs = await db.collection('durableJobs').where('workflowId', '==', run.workflowId).get();
      for (const job of jobs.docs) {
        if (['succeeded', 'failed', 'cancelled', 'superseded'].includes(job.get('state'))) continue;
        const offered = job.get('attention.resolutionKind') === 'critical_repair' && (job.get('actions') ?? []).includes('resolve');
        const grant = await db.doc('durableJobCriticalRepairGrants/' + job.id).get();
        if (!offered && !grant.exists) continue;
        // The job still offers the approval while the approved repair runs. Only a
        // proof that differs from the approved one is waiting for somebody.
        const waiting = offered && !(grant.exists && grant.get('certificateId') === job.get('attention.certificateId'));
        const certificate = waiting ? job.get('attention.certificateId') : grant.get('certificateId');
        const operations = certificate && (await db.doc('temporalPublishingCriticalRepairs/' + certificate).get()).get('certificate.operations');
        const writes = { done: 0, total: 0 };
        for (const { kind, sessionId } of operations ?? []) {
          if (kind !== 'acknowledged_projection') continue;
          const [progress, proofs] = await Promise.all([
            db.doc('temporalPublishingAcknowledgedProjectionProgress/' + sessionId).get(),
            db.collection('temporalPublishingAcknowledgedRepairCandidates').where('sessionId', '==', sessionId).get(),
          ]);
          const proof = proofs.docs.find((d) => (progress.exists ? d.id === progress.get('candidateId') : d.get('phase') === 'ready'));
          writes.total += proof?.get('programCount') ?? 0;
          writes.done += progress.get('programIndex') ?? 0;
        }
        found.push({ workflowId: run.workflowId, jobId: job.id, build: run.build, state: waiting ? 'waiting for approval' : 'approved and running', writes });
      }
    }
    return found;
  }
  const repairEffect = (repair, older) => {
    if (repair.state === 'waiting for approval')
      return 'It moves when it next wakes. The other build must then prepare its own proof before anyone can approve it' + (older ? ', and the old build may be unable to.' : '.');
    return older
      ? 'After its next change it continues on the old build. At the first change that build cannot make, it stops with its lists locked. It then needs the newer build back, and possibly a second approval by an administrator.'
      : 'After its next change it continues on the newer build. It may need a second approval by an administrator.';
  };

  /** What would wait if new work returned to `to`. Reads only. */
  async function planReturn(to) {
    const fleet = checkFleet(await readFleet());
    const op = fleet.operation;
    const switching = op && ['switching', 'returning'].includes(op.phase);
    need(!op || switching, 'OPERATION_ACTIVE', op?.kind === 'retire' ? 'repeat retire, or abandon it' : 'abandon the deployment instead; no route has moved');
    if (op?.kind === 'deploy') need((await everRouted(op.to)).length, 'NOTHING_MOVED', 'use abandon, or repeat switch');
    const from = switching ? (op.to === to ? op.from : op.to) : fleet.activeBuild;
    need(from !== to && BUILD.test(to), 'NOTHING_TO_RETURN');
    // Half-moved routes name only these two builds. A third one has to wait until they agree.
    if (switching) need([op.from, op.to].includes(to), 'OPERATION_ACTIVE', 'first go to ' + op.from + ' or ' + op.to);
    else need(fleet.draining.includes(to), 'BUILD_NOT_RUNNING', to);
    const [source, target] = await Promise.all([from, to].map(async (b) => (await generationRef(b).get()).data()));
    if (target) requireOneImage(target, to);
    // The comparison made at deployment covers both directions of this one pair.
    const contract = source?.contracts?.find((c) => c.from === to);
    const forwards = target?.contracts?.find((c) => c.from === from);
    need(contract || forwards, 'WORKER_CONTRACT_REQUIRED', 'these two builds were never compared');
    // Forward again, the new build may lack a type that work has started on since.
    const gaps = contract ? contract.backward : { workflowTypes: forwards.removedWorkflowTypes, activities: [] };
    const other = contract ? 'old' : 'newer';
    const waiting = [];
    const pinned = [];
    const runs = await openRuns();
    // A run whose first or next task is on its way to a build belongs there already.
    const here = runs.filter((r) => (r.moving ?? r.build) === from);
    for (const run of here) {
      pinned.push({ workflowId: run.workflowId, type: run.type });
      if (gaps.workflowTypes.includes(run.type))
        waiting.push({ workflowId: run.workflowId, type: run.type, reason: 'the ' + other + ' build does not have this workflow' });
      else if (gaps.activities.length)
        waiting.push({
          workflowId: run.workflowId,
          type: run.type,
          reason: 'waits if it reaches ' + gaps.activities.map((a) => a.name).join(', '),
        });
    }
    // Accepted work of a type that the target does not have must not start there.
    waiting.push(...(await typesInUse(gaps.workflowTypes)).filter((u) => u.reason !== 'open'));
    const repairs = (await repairsIn(here)).map((x) => ({ ...x, effect: repairEffect(x, Boolean(contract)) }));
    // Anything else that a run may hand over in a shape the old build does not know.
    const differences = pinned.length ? [...(gaps.messages ?? []), ...(gaps.changes ?? [])] : [];
    const said = [from, to, waiting.map((w) => w.workflowId).sort(), repairs.map((x) => [x.workflowId, x.state]).sort(), differences];
    return {
      from,
      to,
      older: Boolean(contract),
      pinned,
      waiting,
      repairs,
      differences,
      acknowledge: waiting.length + repairs.length + differences.length > 0,
      digest: digest(said),
    };
  }
  async function settleBefore(op) {
    while (now() < (op.settleAfter ?? 0)) {
      await sleep(Math.min(5000, op.settleAfter - now()));
      await renew(op.id, anyTime);
    }
  }
  /** Settle what the interrupted operations did, once nothing of theirs can arrive any
   * more. The last writer of each route shows it. Only this lets a role that
   * never sent a build any work be told apart from one that nobody knows about. */
  async function recordRouted(op) {
    if (!op.settles?.length) return op;
    const live = await routes();
    return owned(op.id, anyTime, async (tx, fleet, current) => {
      const routed = { ...fleet.routed };
      for (const { id, to } of current.settles) {
        const moved = roles.filter((role) => live[role].modifier === handoffIdentity(id));
        routed[to] = roles.filter((role) => routed[to]?.includes(role) || moved.includes(role));
      }
      const next = { ...current, settles: [], lease: { holder, expiresAt: now() + LEASE_MS } };
      tx.update(fleetRef, { routed, operation: next });
      return next;
    });
  }
  /** Return new work to a build that is still running. The newer one keeps finishing its runs. */
  async function rollback({ operationId, to, acknowledged }) {
    assert(UUID.test(operationId));
    const before = checkFleet(await readFleet());
    let op = before.operation;
    if (op?.id !== operationId) {
      await requireTraffic(before.anchors);
      const plan = await planReturn(to);
      need(
        !plan.acknowledge || acknowledged === plan.digest,
        'RUNS_WOULD_WAIT',
        [...plan.waiting.map((w) => w.workflowId), ...plan.repairs.map((x) => 'repair ' + x.state + ': ' + x.workflowId), ...plan.differences].join(', ')
      );
      await verifyBuild(to);
      // Whatever the interrupted process sent last could still arrive.
      const settleAfter = op ? now() + IN_FLIGHT_MS : 0;
      op = await db.runTransaction(async (tx) => {
        const all = await readAll(tx);
        assertRelease(all, releaseId, anyTime);
        const fleet = checkFleet(all.fleet);
        need(digest(fleet.operation?.id ?? null) === digest(before.operation?.id ?? null) && fleet.activeBuild === before.activeBuild, 'FLEET_CHANGED');
        const held = fleet.operation?.lease;
        need(!held || held.holder === holder || held.expiresAt <= now(), 'LEASE_HELD', 'another process holds this operation');
        const claimed = await claim(tx, operationId);
        const next = {
          id: operationId,
          kind: 'return',
          phase: 'returning',
          from: plan.from,
          to,
          older: plan.older,
          startedAt: now(),
          settleAfter,
          supersedes: fleet.operation?.id ?? null,
          settles: fleet.operation ? [...(fleet.operation.settles ?? []), { id: fleet.operation.id, to: fleet.operation.to }] : [],
          lease: { holder, expiresAt: now() + LEASE_MS },
        };
        claimed();
        tx.update(fleetRef, { operation: next });
        return next;
      });
    } else op = await hold(anyTime);
    need(op.kind === 'return' && op.phase === 'returning', 'WRONG_PHASE', op.phase);
    await settleBefore(op);
    op = await recordRouted(op);
    await moveTo(op);
  }

  /** Give up before any route has moved. Removes only what this operation created,
   * and gives the router back exactly what it had. */
  async function abandon() {
    let op = await hold(anyTime);
    if (op.kind === 'retire') {
      // Nothing is deleted yet. Without this, a retirement that cannot go on blocks every other command.
      need(['unwatching', 'rewatching'].includes(op.phase), 'WRONG_PHASE', 'services may be gone; repeat retire');
      if (op.phase === 'unwatching') op = await patch(op.id, anyTime, { phase: 'rewatching', reasons: ['abandoned'] });
      await rewatch(op);
      return void (await verifyFleet());
    }
    need(op.kind === 'deploy', 'WRONG_PHASE', op.kind + ' is ' + op.phase);
    // Ask Temporal, not the journal: an intention to move a route is not a move.
    const untouched = async () => {
      need(!(await everRouted(op.to)).length, 'WRONG_PHASE', 'a route has moved; use rollback');
      const live = await routes();
      need(roles.every((r) => live[r].current === op.from && !live[r].ramping), 'ROUTES_NOT_UNIFORM');
    };
    if (op.phase !== 'abandoning') {
      await untouched();
      op = await patch(op.id, anyTime, { phase: 'abandoning', settleAfter: now() + IN_FLIGHT_MS });
    }
    await settleBefore(op);
    await untouched().catch(async (e) => {
      // A route change that was already on its way. Everything is still there to go back with.
      if (e.code === 'WRONG_PHASE') await patch(op.id, anyTime, { phase: 'switching' });
      throw e;
    });
    const fleet = await readFleet();
    const id = routerId(fleet);
    const changed = await readJournal(op.id, 'revision-' + id + '-route');
    // Also when the change was only written down: a new revision outdates one that was sent.
    if (changed) await revise(op.id, anyTime, id, 'restore', () => changed.previous, 'route');
    const router = await confirmRouter(fleet, op);
    need(digest(router) === digest(fleet.router), 'ROUTER_DRIFT');
    await owned(op.id, anyTime, async (tx) => {
      const ref = generationRef(op.to);
      const saved = await tx.get(ref);
      // Refuses every further poll before the services go away.
      if (saved.exists) tx.set(ref, { ...saved.data(), phase: 'retired', retiredAt: now() });
    });
    await remove(op, op.to, (s) => s.labels?.['urm-succession'] === op.id);
    await owned(op.id, anyTime, async (tx, current) => {
      const { operation, ...rest } = current;
      tx.set(fleetRef, { ...rest, retired: [...new Set([...current.retired, op.to])] });
    });
    await verifyFleet();
  }
  async function remove(op, build, mine) {
    for (const role of roles) {
      const id = 'urm-http-' + role + '-' + short(build);
      const s = await get(id);
      if (!s) continue;
      const env = Object.fromEntries(s.template.containers[0].env.map((e) => [e.name, e.value]));
      need(env.TEMPORAL_BUILD_ID === build && mine(s, role), 'FOREIGN_SERVICE', id);
      await journal(op.id, anyTime, 'delete-' + role, { id, uid: s.uid });
      try {
        await api(base + area + id + '?etag=' + encodeURIComponent(s.etag), 'DELETE', undefined, () => renew(op.id, anyTime));
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      for (let i = 0; await get(id); i++) {
        need(i < 60, 'SERVICE_NOT_DELETED', id);
        await sleep(2000);
      }
      log('deleted ' + id);
    }
  }

  async function rewatch(op) {
    const fleet = await readFleet();
    await reviseRouter(op, anyTime, fleet, 'rewatch', { active: fleet.activeBuild, draining: fleet.draining, image: fleet.router.image }, 'route');
    const router = await confirmRouter(fleet, op);
    await owned(op.id, anyTime, async (tx, current) => {
      const { operation, ...rest } = current;
      tx.set(fleetRef, { ...rest, router });
    });
  }
  /** The explicit last step. After it, rollback to this build is no longer possible. */
  async function retire({ operationId, build }) {
    assert(UUID.test(operationId) && BUILD.test(build));
    let fleet = checkFleet(await readFleet());
    let op = fleet.operation;
    if (op?.id !== operationId) {
      need(!op, 'OPERATION_ACTIVE', op?.id);
      need(fleet.draining.includes(build), 'BUILD_NOT_DRAINING', build);
      await requireTraffic(fleet.anchors);
      // The first router program watches the build it is named after for ever.
      const router = await get(routerId(fleet));
      need(router?.template.containers[0].args?.[1]?.includes('REQUEST_ROUTER_BUILD_RETIRED'), 'ROUTER_TOO_OLD', 'finish one succession first');
      const check = await assess(build);
      need(check.eligible, 'BUILD_STILL_NEEDED', check.reasons.join('; '));
      op = await db.runTransaction(async (tx) => {
        const all = await readAll(tx);
        assertRelease(all, releaseId, anyTime);
        const current = checkFleet(all.fleet);
        need(!current.operation && current.draining.includes(build), 'FLEET_CHANGED');
        const claimed = await claim(tx, operationId);
        const next = {
          id: operationId,
          kind: 'retire',
          phase: 'unwatching',
          from: build,
          to: current.activeBuild,
          startedAt: now(),
          lease: { holder, expiresAt: now() + LEASE_MS },
        };
        claimed();
        tx.update(fleetRef, { operation: next });
        return next;
      });
    } else op = await hold(anyTime);
    need(op.kind === 'retire' && op.from === build, 'WRONG_PHASE', op.kind);
    fleet = await readFleet();
    const others = fleet.draining.filter((b) => b !== build);
    if (op.phase === 'unwatching') {
      await reviseRouter(op, anyTime, fleet, 'route', { active: fleet.activeBuild, draining: others, image: fleet.router.image });
      await confirmRouter(fleet, op);
      // Let a wake that was already sent arrive and finish before looking again.
      await sleep(30_000);
      for (let i = 0; ; i++) {
        const active = await polling(build);
        if (!active.length) break;
        need(i < 40, 'BUILD_STILL_POLLING', active.join(', '));
        await sleep(15_000);
        await renew(op.id, anyTime);
      }
      const again = await assess(build);
      if (!again.eligible) {
        // Something still needs it. Watch it again and leave everything running.
        await patch(op.id, anyTime, { phase: 'rewatching', reasons: again.reasons });
        op = (await readFleet()).operation;
      } else op = await patch(op.id, anyTime, { phase: 'deleting' });
    }
    if (op.phase === 'rewatching') {
      await rewatch(op);
      refuse('BUILD_STILL_NEEDED', op.reasons.join('; '));
    }
    await owned(op.id, anyTime, async (tx) => {
      const ref = generationRef(build);
      const saved = await tx.get(ref);
      need(saved.exists, 'BUILD_ALREADY_RECORDED', build);
      if (saved.get('phase') !== 'retired') tx.set(ref, { ...saved.data(), phase: 'retired', retiredAt: now() });
    });
    const generation = (await generationRef(build).get()).data();
    const router = await confirmRouter(fleet, op);
    await remove(op, build, (s, role) => last(s.latestReadyRevision) === generation.workers[role].revision);
    await owned(op.id, anyTime, async (tx, current) => {
      const { operation, ...rest } = current;
      tx.set(fleetRef, { ...rest, router, draining: current.draining.filter((b) => b !== build), retired: [...current.retired, build] });
    });
    log('retired ' + short(build));
    await verifyFleet();
  }

  /** The whole running system, after any number of successions. Reads only. */
  async function verifyFleet() {
    const fleet = checkFleet(await readFleet());
    need(!fleet.operation, 'OPERATION_ACTIVE', fleet.operation?.id);
    const [live, router, dispatcher] = await Promise.all([routes(), get(routerId(fleet)), get(dispatcherId(fleet))]);
    need(roles.every((r) => live[r].current === fleet.activeBuild && !live[r].ramping), 'ROUTES_NOT_UNIFORM');
    await Promise.all([fleet.activeBuild, ...fleet.draining].map(verifyBuild));
    for (const s of [router, dispatcher]) {
      need(s && ready(s), 'SERVICE_DRIFT');
      requireLatest(s);
      private_(s, await api(base + area + last(s.name) + ':getIamPolicy'));
    }
    const r = envOf(router.template.containers[0]),
      d = envOf(dispatcher.template.containers[0]),
      expected = fleet.dispatchers[fleet.activeBuild];
    need(
      r.REQUEST_BUILD === fleet.anchors.router &&
        r.REQUEST_ENABLED !== 'false' &&
        (r.REQUEST_ACTIVE_BUILD || r.REQUEST_BUILD) === fleet.activeBuild &&
        digest(alsoWatched(r).sort()) === digest([...fleet.draining].sort()),
      'ROUTER_DRIFT'
    );
    need(digest(routerIdentity(router)) === digest(fleet.router), 'ROUTER_DRIFT', 'another program or image');
    need(
      d.TEMPORAL_BUILD_ID === expected.build &&
        dispatcher.template.containers[0].image === expected.image &&
        digest(limitsOf(dispatcher.template)) === digest(expected.limits) &&
        d.TEMPORAL_DISPATCH_ADMISSION === 'enabled',
      'DISPATCHER_DRIFT'
    );
    await confirmRouter(fleet);
    return fleet;
  }
  async function status() {
    const fleet = await readFleet();
    const live = await routes();
    const runs = await openRuns();
    const builds = fleet ? [fleet.activeBuild, ...fleet.draining] : [...new Set(Object.values(live).map((r) => r.current))];
    return {
      fleet: fleet ?? null,
      routes: Object.fromEntries(roles.map((r) => [r, live[r].current])),
      runs: runs.map(({ workflowId, type, build, activities }) => ({ workflowId, type, build, activities })),
      repairs: await repairsIn(runs),
      retirement: await Promise.all(builds.filter((b) => b !== live.orchestration.current).map(assess)),
    };
  }
  return { begin, prepare, register, switchOver, planReturn, rollback, abandon, retire, assess, polling, status, release, verifyBuild, verifyFleet, observeFleet, requireTraffic, openRuns, readFleet };
}

/** For the release controller, after it has taken its own lock. It may still pause,
 * resume or restore the interface during a succession, but nothing else. */
export function assertNoSuccession(fleet, action) {
  if (!fleet?.operation || ['pause', 'resume', 'rollback-ui', 'restore-reviewed-ui'].includes(action)) return;
  refuse('WORKER_SUCCESSION_ACTIVE', fleet.operation.kind + ' ' + fleet.operation.id);
}
