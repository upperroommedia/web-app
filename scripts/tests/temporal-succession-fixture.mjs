// A small production: six role services, one router, one dispatcher, Temporal
// routes and the control documents. Every outside write passes one counter, so a
// test can stop the process just before or just after any of them.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { planServingRevisions, prepare } from '../../ops/temporal/request-workers/production.mjs';
import { createSuccession, deploymentName, FLEET, generationPath, roles } from '../temporal-succession.mjs';
import { callRouter } from './router-program.mjs';

const require = createRequire(import.meta.url);
/** The program that production and staging routers run before their first succession. */
export const firstRouterProgram = readFileSync(new URL('router-5e462b0b.cjs.txt', import.meta.url), 'utf8');
export const newRouterProgram = readFileSync(new URL('../../ops/temporal/request-workers/router.cjs', import.meta.url), 'utf8');
const accounts = require('../../ops/temporal/request-workers/production-identities.json');
export const projectId = 'urm-app';
export const releaseId = '00000000-0000-4000-a000-000000000001';
export const [A, B, C] = ['a', 'b', 'c'].map((x) => x.repeat(40));
export const imageOf = (build) => 'us-central1-docker.pkg.dev/urm-app/urm-temporal/worker@sha256:' + build.slice(0, 1).repeat(64);
const versions = Object.fromEntries(
  'SUBSPLASH_EMAIL SUBSPLASH_PASSWORD SOUNDCLOUD_CLIENT_ID SOUNDCLOUD_CLIENT_SECRET ADMIN_BASE_URL RUNTIME_ALERT_RECIPIENTS TEMPORAL_SEARCH_CONFIG DEFAULT_FROM SMTP_CONNECTION_URI firestore-send-email-SMTP_PASSWORD TEMPORAL_WORKER_API_KEY TEMPORAL_EMAIL_EGRESS_DESCRIPTOR'
    .split(' ')
    .map((k) => [k, '1'])
);
const inputFor = (buildId, image) => ({ accounts, versions, releaseId, buildId, image });
/** Later builds report their failures. The first one was made before that. */
export const plansFor = async ({ buildId, image }) =>
  prepare({ ...inputFor(buildId, image), versions: { ...versions, FUNCTIONS_SENTRY_DSN: '1' } }).workers;
const firstPrograms = { service: readFileSync(new URL('../../ops/temporal/request-workers/service.cjs', import.meta.url), 'utf8') };
const uriOf = (id) => 'https://' + id + '-yshbijirxq-uc.a.run.app';
const area = 'projects/urm-app/locations/us-central1/services/';
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
export const seconds = (ms) => ({ seconds: Math.floor(ms / 1000), nanos: (ms % 1000) * 1e6 });
const latestTraffic = [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_LATEST', percent: 100 }];
const status = (code) => Object.assign(new Error('HTTP' + code), { status: code });

/** Enough of Firestore for one process: serial transactions and simple filters. */
export function memoryFirestore() {
  const docs = new Map();
  const read = (path, data) => {
    const get = (k) => k.split('.').reduce((v, part) => v?.[part], data);
    return { ref: { path }, id: path.split('/').at(-1), exists: data !== undefined, data: () => clone(data), get: (k) => clone(get(k)) };
  };
  const snap = (path) => read(path, docs.get(path));
  const legal = (value) => {
    if (value === undefined) throw new Error('Firestore rejects undefined');
    if (Array.isArray(value)) value.forEach(legal);
    else if (value && typeof value === 'object') Object.values(value).forEach(legal);
  };
  const write = {
    create(path, v) {
      if (docs.has(path)) throw new Error('ALREADY_EXISTS ' + path);
      legal(v);
      docs.set(path, clone(v));
    },
    set(path, v) {
      legal(v);
      docs.set(path, clone(v));
    },
    update(path, v) {
      if (!docs.has(path)) throw new Error('NOT_FOUND ' + path);
      legal(v);
      docs.set(path, { ...docs.get(path), ...clone(v) });
    },
  };
  return {
    docs,
    doc: (path) => ({
      path,
      get: async () => snap(path),
      set: async (v) => write.set(path, v),
      update: async (v) => write.update(path, v),
    }),
    collection: (name) => ({
      where: (field, op, value) => ({
        get: async () => {
          assert(['!=', '=='].includes(op));
          const found = [...docs.keys()].filter((p) => p.startsWith(name + '/')).map(snap);
          return { docs: found.filter((d) => d.get(field) !== undefined && (d.get(field) === value) === (op === '==')) };
        },
      }),
    }),
    async runTransaction(fn) {
      const pending = [];
      const tx = { get: async (r) => snap(r.path), getAll: async (...rs) => rs.map((r) => snap(r.path)) };
      for (const k of Object.keys(write))
        tx[k] = (r, v) => {
          legal(v);
          pending.push([k, r.path, clone(v)]);
        };
      const result = await fn(tx);
      for (const [k, path, v] of pending) write[k](path, v);
      return result;
    },
  };
}

/** @param real A rehearsal passes its two real builds, a real Temporal service and a real clock. */
export async function createWorld({ db = memoryFirestore(), real } = {}) {
  const [first, builds] = real ? [real.builds[0], real.builds] : [A, [A, B, C]];
  const world = {
    db,
    time: 1_800_000_000_000,
    services: new Map(),
    revisions: new Map(),
    policies: new Map(),
    deployments: new Map(),
    runs: [],
    pollers: new Map(),
    writes: [],
    failStart: new Map(),
    count: 0,
    crashAt: undefined,
    crashAfter: false,
  };
  let token = 1;
  // ---- one counter for every outside write
  let dead = 0;
  world.restart = () => dead++;
  const now = () => (real ? Date.now() : world.time);
  const step = async (life, label, write) => {
    if (life !== dead) throw new Error('process is gone');
    const crash = ++world.count === world.crashAt || Boolean(world.crashOn?.test(label));
    if (crash && !world.crashAfter) {
      dead++;
      throw new Error('CRASH before ' + label);
    }
    const result = await write();
    world.writes.push(label);
    if (crash) {
      dead++;
      throw new Error('CRASH after ' + label);
    }
    return result;
  };
  // ---- Cloud Run
  function deploy(id, body, revision) {
    const name = area + id;
    const prior = world.services.get(id);
    const full = name + '/revisions/' + revision;
    if (world.revisions.has(full)) throw status(409);
    const template = clone(body.template);
    template.revision = revision;
    const broken = (world.failStart.get(id) ?? 0) > 0;
    if (broken) world.failStart.set(id, world.failStart.get(id) - 1);
    world.revisions.set(full, { ...clone(body.template), name: full, uid: randomUUID(), conditions: [{ type: 'Ready', state: broken ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED' }] });
    const s = {
      ...(prior ?? { ...clone(body), name, uid: randomUUID(), uri: uriOf(id), generation: '0' }),
      template,
      etag: 'e' + token++,
      latestCreatedRevision: full,
      ...(broken ? {} : { latestReadyRevision: full }),
      terminalCondition: { state: broken ? 'CONDITION_FAILED' : 'CONDITION_SUCCEEDED', message: broken ? 'Quota exceeded for total allowable ephemeral disk' : '' },
    };
    s.traffic ??= latestTraffic;
    // Traffic pinned to a named revision stays there; otherwise it follows the newest ready one.
    // A service that never had a ready revision reports no traffic.
    if (s.traffic[0].type === latestTraffic[0].type && s.latestReadyRevision) s.trafficStatuses = [{ ...latestTraffic[0], revision: s.latestReadyRevision.split('/').at(-1) }];
    s.generation = s.observedGeneration = String(Number(s.generation) + 1);
    world.services.set(id, s);
    if (!world.policies.has(id)) world.policies.set(id, { etag: 'p' + token++ });
    return s;
  }
  /** `gcloud run services update-traffic`, to one named revision or to the latest. */
  world.setTraffic = (id, revision) => {
    const s = world.services.get(id);
    s.traffic = revision ? [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision, percent: 100 }] : latestTraffic;
    s.trafficStatuses = [{ ...s.traffic[0], revision: revision ?? s.latestReadyRevision.split('/').at(-1) }];
    s.etag = 'e' + token++;
  };
  const apiFor = (life) => async (url, method = 'GET', body, beforeSend) => {
    // A slow process can lose its lease between its last read and its next request.
    world.beforeSend?.(method, url);
    if (beforeSend) await beforeSend();
    const path = url.replace('https://run.googleapis.com/v2/', '');
    const [name, query = ''] = path.split('?');
    const parts = name.split('/services')[1].replace(/^\//, '');
    const [id, action] = parts.split('/')[0].split(':');
    if (name.includes('/revisions/')) return clone(world.revisions.get(name) ?? assert.fail('missing ' + name));
    if (action === 'getIamPolicy') return clone(world.policies.get(id));
    if (method === 'GET') {
      if (!world.services.has(id)) throw status(404);
      return clone(world.services.get(id));
    }
    return step(life, method + ' ' + parts + (query.startsWith('serviceId') ? query : ''), async () => {
      if (method === 'POST' && query.startsWith('serviceId=')) {
        const created = query.slice(10);
        if (world.services.has(created)) throw status(409);
        deploy(created, body, created + '-00001-abc');
        return {};
      }
      const s = world.services.get(id);
      if (!s) throw status(404);
      if (action === 'setIamPolicy') {
        if (body.policy.etag !== world.policies.get(id).etag) throw status(409);
        world.policies.set(id, { ...clone(body.policy), etag: 'p' + token++ });
      } else if (method === 'PATCH') {
        if (body.etag !== s.etag) throw status(409);
        deploy(id, { ...s, template: body.template }, body.template.revision);
        delete world.services.get(id).template.revision;
      } else if (method === 'DELETE') {
        if (decodeURIComponent(query.slice(5)) !== s.etag) throw status(409);
        world.services.delete(id);
      } else assert.fail(method);
      return {};
    });
  };
  // ---- Temporal
  const missing = () => Object.assign(new Error('NOT_FOUND'), { code: 5 });
  const types = (role) => (['orchestration', 'media'].includes(role) ? [1, 2] : [2]);
  world.registerVersion = (role, build) => {
    const name = deploymentName(role, 'production');
    const d = world.deployments.get(name) ?? { role, current: null, versions: new Map(), token: 'r' + token++, modifier: '' };
    if (!d.versions.has(build)) d.versions.set(build, { backlog: 0 });
    world.deployments.set(name, d);
  };
  const routeLabel = (request) => 'route ' + request.deploymentName + ' ' + request.buildId.slice(0, 1);
  /** The real server of a rehearsal, with its route changes among the counted writes. */
  const countedService = (life) =>
    new Proxy(real.service, {
      get: (target, name) =>
        name === 'setWorkerDeploymentCurrentVersion' ? (request) => step(life, routeLabel(request), () => target[name](request)) : (request) => target[name](request),
    });
  const temporalFor = (life) => ({
    async describeWorkerDeployment({ deploymentName: name }) {
      const d = world.deployments.get(name);
      return {
        conflictToken: Buffer.from(d.token),
        workerDeploymentInfo: {
          name,
          lastModifierIdentity: d.modifier,
          // Some queues can still use the previous route for a moment.
          routingConfigUpdateState: d.settling > 0 && d.settling-- ? 1 : 2,
          routingConfig: {
            ...(d.current && { currentDeploymentVersion: { deploymentName: name, buildId: d.current } }),
            ...(d.ramping && { rampingDeploymentVersion: { deploymentName: name, buildId: d.ramping } }),
          },
        },
      };
    },
    async describeWorkerDeploymentVersion({ deploymentVersion: v }) {
      const d = world.deployments.get(v.deploymentName);
      const known = d?.versions.get(v.buildId);
      if (!known) throw missing();
      return {
        workerDeploymentVersionInfo: {
          deploymentVersion: v,
          taskQueueInfos: types(d.role).map((type) => ({ name: 'urm-' + d.role, type })),
          // Like the real server, which leaves lastDeactivationTime empty.
          status: known.status ?? (d.current === v.buildId ? 2 : known.left ? (known.drainage?.status === 2 ? 5 : 4) : 1),
          routingChangedTime: d.current === v.buildId ? seconds(world.time) : known.left && seconds(known.left),
          drainageInfo: known.drainage,
        },
        versionTaskQueues: (known.unreported ? [] : types(d.role)).map((type) => ({ name: 'urm-' + d.role, type, stats: { approximateBacklogCount: known.backlog } })),
      };
    },
    async setWorkerDeploymentCurrentVersion(request) {
      return step(life, routeLabel(request), async () => {
        const d = world.deployments.get(request.deploymentName);
        world.onRoute?.();
        if (Buffer.from(request.conflictToken).toString() !== d.token) throw Object.assign(new Error('conflict'), { code: 9 });
        if (!d.versions.has(request.buildId)) throw missing();
        const left = d.versions.get(d.current);
        if (left) Object.assign(left, { left: world.time, drainage: { status: 1, lastChangedTime: seconds(world.time), lastCheckedTime: seconds(world.time) } });
        Object.assign(d.versions.get(request.buildId), { left: undefined, drainage: undefined });
        Object.assign(d, { current: request.buildId, token: 'r' + token++, modifier: request.identity, settling: world.settling });
      });
    },
    async listWorkflowExecutions({ nextPageToken }) {
      // One run on each page.
      const at = Number(nextPageToken ?? 0);
      return { nextPageToken: at + 1 < world.runs.length ? Buffer.from(String(at + 1)) : undefined, executions: world.runs.slice(at, at + 1).map((r) => ({ execution: { workflowId: r.workflowId, runId: r.listedAs ?? 'r' } })) };
    },
    async describeWorkflowExecution({ execution }) {
      const r = world.runs.find((x) => x.workflowId === execution.workflowId);
      if (!r) throw missing();
      return {
        workflowExecutionInfo: {
          // The list still names the run before its last continue-as-new.
          status: r.listedAs && execution.runId ? 6 : 1,
          type: { name: r.type },
          versioningInfo: {
            deploymentVersion: { deploymentName: 'urm-worker-production', buildId: r.build },
            versionTransition: r.moving && { deploymentVersion: { buildId: r.moving } },
            versioningOverride: r.override && { pinned: { version: { buildId: r.override } } },
          },
        },
        pendingActivities: r.activities ?? [],
      };
    },
    /** One signalled run: its next workflow task and one activity wait for a worker. */
    async getWorkflowExecutionHistory({ nextPageToken }) {
      if (nextPageToken) return { history: { events: [] } };
      const activity = { activityId: '1', taskQueue: { name: 'urm-controls' } };
      return {
        nextPageToken: Buffer.from('more'),
        history: { events: [{ eventId: 1, workflowTaskScheduledEventAttributes: {} }, { eventId: 2, activityTaskScheduledEventAttributes: activity }] },
      };
    },
    async describeTaskQueue({ taskQueue, apiMode }) {
      const waiting = { stats: { approximateBacklogCount: world.youtubeBacklog ?? 0 } };
      if (apiMode) return { versionsInfo: { '': { typesInfo: { 1: waiting, 2: waiting } } } };
      return { pollers: (world.pollers.get(taskQueue.name) ?? []).map(({ build, at }) => ({ lastAccessTime: seconds(at), deploymentOptions: { buildId: build } })) };
    },
  });
  /** Temporal decides on its own schedule that nothing is pinned any more. */
  world.drain = (build) => {
    for (const d of world.deployments.values()) {
      const v = d.versions.get(build);
      if (v?.left) v.drainage = { status: 2, lastChangedTime: seconds(world.time), lastCheckedTime: seconds(world.time) };
    }
  };
  // ---- the first production build, as the first cutover left it
  const input = { ...inputFor(first, imageOf(first)), programs: firstPrograms };
  const planned = prepare(input);
  const { createHash } = await import('node:crypto');
  const candidate = {
    projectId, releaseId, buildId: first, image: imageOf(first), phase: 'disabled-verified',
    workers: planned.workers.map((w) => ({
      role: w.body.labels['urm-role'], name: area + w.id, uri: uriOf(w.id),
      planDigest: createHash('sha256').update(JSON.stringify(w.body)).digest('hex'),
    })),
  };
  const serving = planServingRevisions(input, candidate, { phase: 'registered-unrouted', buildId: first, queues: roles.map((r) => 'urm-' + r) });
  for (const { id, template } of serving) {
    deploy(id, { template, scaling: { maxInstanceCount: 1 }, labels: {} }, id + '-serve-first');
    delete world.services.get(id).template.revision;
  }
  for (const role of real ? [] : roles) {
    world.registerVersion(role, A);
    Object.assign(world.deployments.get(deploymentName(role, 'production')), { current: A, modifier: 'request-handoff-first' });
  }
  const open = { owner: 'temporal', admission: 'open' };
  world.control = {
    releaseId, revision: 14, admission: 'open',
    domains: Object.fromEntries(['accounts', 'bundles', 'emails', 'images', 'media', 'publishing', 'search'].map((d) => [d, { ...open }])),
  };
  world.state = { releaseId, controlRevision: 14, phase: 'complete', compatibilityCommit: first };
  await db.doc('_control/temporalRelease').set(world.control);
  await db.doc('_control/temporalReleaseState').set(world.state);

  const routerService = () => world.services.get('urm-http-router-' + first.slice(0, 12));
  routerService().template.containers[0].args[1] = firstRouterProgram;
  /** One request to the router that is live now, answered by its real program. */
  world.callRouter = async (request) => {
    const service = real
      ? new Proxy(real.service, { get: (target, name) => (request) => target[name]({ ...request, namespace: 'default' }) })
      : temporalFor(dead);
    if (world.routerFails > 0) return world.routerFails--, { status: 503, tasks: [] };
    return callRouter({ container: routerService().template.containers[0], account: accounts.router.email, service, ...request });
  };
  world.router = () => Object.fromEntries(world.services.get('urm-http-router-' + first.slice(0, 12)).template.containers[0].env.map((e) => [e.name, e.value]));
  world.dispatcher = () => {
    const c = world.services.get('urm-dispatch-' + first.slice(0, 20)).template.containers[0];
    return { image: c.image, ...Object.fromEntries(c.env.map((e) => [e.name, e.value])) };
  };
  world.routes = () => Object.fromEntries(roles.map((r) => [r, world.deployments.get(deploymentName(r, 'production')).current]));
  world.has = (build) => roles.filter((r) => world.services.has('urm-http-' + r + '-' + build.slice(0, 12))).length;
  world.fleet = async () => (await db.doc(FLEET).get()).data();
  world.generation = async (build) => (await db.doc(generationPath(build)).get()).data();
  world.log = [];

  /** A fresh process. It dies with the crash and never writes again. */
  world.controller = (holder = randomUUID()) => {
    const life = dead;
    const counted = new Proxy(db, {
      get(target, key) {
        if (key === 'runTransaction') return (fn) => step(life, 'commit', () => target.runTransaction(fn));
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return createSuccession({
      db: counted, projectId, releaseId, plansFor, holder,
      api: apiFor(life),
      temporal: { namespace: 'default', service: real ? countedService(life) : temporalFor(life) },
      routerAccount: accounts.router.email,
      routerProgram: newRouterProgram,
      reconcile: async (uri) => {
        assert.equal(uri, routerService().uri);
        return (await world.callRouter()).status;
      },
      probe: async () => {},
      wake: async (uri) => {
        const [, role, build] = /urm-http-([a-z]+)-([a-f0-9]{12})-/.exec(uri);
        await step(life, 'wake ' + role, async () => {
          const full = builds.find((b) => b.startsWith(build));
          const generation = await world.generation(full);
          assert(['registering', 'serving'].includes(generation.phase), 'the worker gate refuses');
          await (real?.register ?? world.registerVersion)(role, full);
        });
      },
      now,
      sleep: async (ms) => {
        if (real) return void (await new Promise((done) => setTimeout(done, ms)));
        world.time += ms;
        world.onSleep?.(ms);
      },
      log: (line) => world.log.push(line),
    });
  };
  world.contracts = (from, to, backward = { workflowTypes: [], activities: [] }, removedWorkflowTypes = []) => [
    { schemaVersion: 2, from, to, digest: 'd'.repeat(64), backward, removedWorkflowTypes },
  ];
  world.anchors = { router: first, dispatcher: first };
  return world;
}
