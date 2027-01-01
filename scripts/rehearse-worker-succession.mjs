// Replace build A with build B under a real publish that is stuck on A.
//
// Real: both builds' compiled activities and Workflow bundles, Temporal, Firestore
// and Auth, the succession controller, and the review command. Replaced: Cloud Run
// (in memory, it starts and stops one local process per role service) and the
// provider. Needs no remote address and no credentials.
//
//   firebase emulators:exec --only auth,firestore,database,storage --config ../firebase.test.json \
//     "node ../scripts/rehearse-worker-succession.mjs <tree of A> <A> <B>"
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { deploymentName, roles } from './temporal-succession.mjs';
import { compareWorkerTrees } from './temporal-worker-contract.mjs';
import { createWorld, imageOf, projectId } from './tests/temporal-succession-fixture.mjs';

const [treeA, A, B] = process.argv.slice(2);
assert([A, B].every((v) => /^[a-f0-9]{40}$/.test(v)) && A !== B, 'Name the tree of A, then both builds');
assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^(127\.0\.0\.1|localhost):\d+$/);
const treeB = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
// Two more builds with the code of B. One switch to each of them fails.
const [D, E] = [randomBytes(20).toString('hex'), randomBytes(20).toString('hex')];
const trees = { [A]: treeA, [B]: treeB, [D]: treeB, [E]: treeB };
process.env.GCLOUD_PROJECT = process.env.FIREBASE_PROJECT_ID = projectId;
const require = createRequire(import.meta.url);
const { openTree } = require('./tests/succession-rehearsal/tree.cjs');
const jobs = require('./tests/succession-rehearsal/job.cjs');
const { workerBuilds } = require('../ops/temporal/request-workers/router.cjs');
const sdk = createRequire(new URL('../apps/temporal-worker/package.json', import.meta.url));
const { TestWorkflowEnvironment } = sdk('@temporalio/testing');
const { Runtime, DefaultLogger } = sdk('@temporalio/worker');
Runtime.install({ logger: new DefaultLogger('ERROR') });

const began = Date.now();
const say = (line) => console.log('[' + ((Date.now() - began) / 1000).toFixed(0).padStart(4) + 's] ' + line);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(label, check, ms = 120_000) {
  const start = Date.now();
  for (let last; ; await sleep(300)) {
    try {
      const value = await check();
      if (value) return say(label + ' (' + Math.round((Date.now() - start) / 1000) + 's)'), value;
      last = 'not yet';
    } catch (e) {
      last = e.message;
    }
    if (Date.now() - start > ms) throw new Error(label + ': ' + last + '\n' + events.slice(-12).map((e) => JSON.stringify(e).slice(0, 400)).join('\n'));
  }
}
const env = await TestWorkflowEnvironment.createLocal({
  server: {
    executable: { type: 'cached-download', version: 'v1.9.1' },
    // Cloud re-checks drainage every few minutes. Only the interval differs here.
    extraArgs: [
      '--dynamic-config-value', 'matching.wv.VersionDrainageStatusRefreshInterval="5s"',
      '--dynamic-config-value', 'matching.wv.VersionDrainageStatusVisibilityGracePeriod="5s"',
    ],
  },
});
const { address } = env.connection.options;
assert.match(address, /^(localhost|127[.]0[.]0[.]1):[0-9]+$/);
const service = env.client.workflowService;
const hosts = new Map();
const events = [];
const seen = new Set();
let hold;
function start(role, build) {
  const child = fork(fileURLToPath(new URL('./tests/succession-rehearsal/host.cjs', import.meta.url)), [trees[build], build, role, address, projectId], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const host = { child, role, build, since: Date.now() };
  hosts.set(role + ' ' + build, host);
  child.on('message', (m) => {
    if (!m.activity) return;
    events.push({ role, ...m, ms: Date.now() - began, buildId: m.buildId.slice(0, 8) });
    const key = [m.activity, build, m.reason].join();
    if (m.reason && !seen.has(key)) {
      seen.add(key);
      say('  ' + m.activity + ' on ' + (build === A ? 'A' : 'B') + ' failed: ' + m.reason.split('\n')[0].slice(0, 200) + ' ' + (m.code ?? '') + ' ' + m.at.replaceAll(trees[build], '').trim().slice(0, 300));
    }
  });
  child.on('exit', (code) => {
    host.exited = true;
    if (hosts.get(role + ' ' + build) === host) hosts.delete(role + ' ' + build);
    if (code && !closing) say(role + ' of ' + build.slice(0, 8) + ' exited with ' + code);
  });
  if (hold) child.send({ hold });
  return host;
}
const registered = async (role, build) => {
  if (!hosts.has(role + ' ' + build)) start(role, build);
  const types = ['orchestration', 'media'].includes(role) ? 2 : 1;
  for (let i = 0; i < 300; i++, await sleep(200))
    try {
      const { workerDeploymentVersionInfo: v } = await service.describeWorkerDeploymentVersion({
        namespace: 'default', deploymentVersion: { deploymentName: deploymentName(role, 'production'), buildId: build },
      });
      if (v.taskQueueInfos.length === types) return;
    } catch (e) {
      if (e.code !== 5) throw e;
    }
  throw new Error('no registration of ' + role);
};
let closing = false,
  keeper;
try {
  const tools = { [A]: openTree(treeA), [B]: openTree(trees[B]) };
  const { db, admin } = jobs.setup(tools[A]);
  await db.recursiveDelete(db.collection('_control'));
  for (const role of roles) start(role, A);
  await Promise.all(roles.map((r) => registered(r, A)));
  for (const role of roles) {
    const name = deploymentName(role, 'production');
    const { conflictToken } = await service.describeWorkerDeployment({ namespace: 'default', deploymentName: name });
    await service.setWorkerDeploymentCurrentVersion({ namespace: 'default', deploymentName: name, buildId: A, identity: 'first', conflictToken });
  }
  const world = await createWorld({ db, real: { builds: [A, B, D, E], service, register: registered } });
  await db.doc('_control/temporalRelease').set({ ...world.control, schemaVersion: 1, updatedAt: Date.now() });
  await db.doc('_control/temporalProviderUsage').set({ schemaVersion: 1, projectId, epoch: 'rehearsal', status: 'ready', releaseId: world.control.releaseId, controlRevision: 14 });
  // Cloud Run: a service of a build that the router watches has an instance.
  // Another one keeps the instance it was woken with for a few seconds. So do
  // the two failed builds, which nothing ever sends work to.
  keeper = setInterval(() => {
    const watched = workerBuilds(world.router()).builds;
    for (const build of [A, B, D, E])
      for (const role of roles) {
        const exists = world.services.has('urm-http-' + role + '-' + build.slice(0, 12));
        const host = hosts.get(role + ' ' + build);
        if (exists && [A, B].includes(build) && watched.includes(build) && !host) start(role, build);
        if (host && !host.stopping && (!exists || !watched.includes(build) || [D, E].includes(build)) && Date.now() - host.since > 12_000) {
          host.stopping = true;
          host.child.send('stop');
        }
      }
  }, 500);
  say('build A ' + A.slice(0, 8) + ' serves every role');

  const people = await jobs.people(tools[A]);
  const read = async (path) => (await db.doc(path).get()).data();
  const launch = async (job) => {
    await env.client.workflow.start('publishingWorkflow', {
      taskQueue: 'urm-orchestration', workflowId: job.workflowId, args: [job.ref, { reviewOnly: { step: 'lists' } }],
    });
    return job;
  };
  const buildOf = async (job) =>
    (await env.client.workflow.getHandle(job.workflowId).describe()).raw.workflowExecutionInfo.versioningInfo?.deploymentVersion?.buildId;
  const onBuild = (job, build) => async () => (await buildOf(job)) === build;
  const certificate = async (job) => {
    const id = (await read('durableJobs/' + job.ref.jobId)).attention?.certificateId;
    return id && (await read('temporalPublishingCriticalRepairs/' + id)).certificate;
  };
  const covers = async (job) => (await certificate(job))?.operations.filter((o) => o.kind === 'acknowledged_projection').length === 2;
  const list = async (job, i) => read('lists/' + job.listIds[i]);
  const has = (test) => () => events.some(test);

  const stuck = await launch(await jobs.stuckPublish(tools[A], people, { changes: 2 }));
  await until('A cannot compile the stuck publish', has((e) => e.activity === 'compilePublishingCriticalRepairEvidence' && e.reason));
  const reason = events.find((e) => e.activity === 'compilePublishingCriticalRepairEvidence' && e.reason);
  say('reason on A: ' + reason.reason.split('\n')[0].slice(0, 160));
  assert.equal(await buildOf(stuck), A);
  assert(!(await covers(stuck)));

  const { forward, backward } = compareWorkerTrees(trees[A], trees[B]);
  say('contract A to B: ' + JSON.stringify(forward) + ', B to A: ' + JSON.stringify(backward));
  // One holder: a new process may take the lease over without the five minute wait.
  const operator = randomUUID();
  const control = () => world.controller(operator);
  const crashIn = async (after, run) => {
    world.crashAt = world.count + after;
    world.crashAfter = after % 2 === 0;
    await assert.rejects(run(control()), /CRASH/);
    say('process stopped at outside write ' + world.count + ': ' + (world.writes.at(-1) ?? ''));
    world.crashAt = undefined;
  };
  const time = async (label, run) => {
    const at = Date.now();
    await run();
    say(label + ' took ' + ((Date.now() - at) / 1000).toFixed(1) + 's');
  };

  // ---- two switches that fail before the real one
  const failing = async (build, role) => {
    await control().begin({ operationId: randomUUID(), to: build, image: imageOf(build), anchors: world.anchors, contracts: world.contracts(A, build, backward) });
    await control().prepare();
    await control().register();
    world.crashOn = new RegExp('^route urm-worker-' + role);
    await assert.rejects(control().switchOver(), /CRASH/);
    world.crashOn = undefined;
  };
  const router = () => JSON.stringify(world.services.get('urm-http-router-' + A.slice(0, 12)).template.containers[0]);
  const original = router();
  await failing(E, 'email');
  assert.notEqual(router(), original);
  await assert.rejects(control().planReturn(A), /NOTHING_MOVED/);
  await time('abandon a switch that moved nothing', () => control().abandon());
  assert.equal(router(), original);
  assert.equal(world.has(E), 0);
  await failing(D, 'media');
  await assert.rejects(control().abandon(), /WRONG_PHASE/);
  await time('roll back a switch that moved three roles', () => control().rollback({ operationId: randomUUID(), to: A }));
  assert.deepEqual((await control().readFleet()).routed[D], ['email', 'images', 'search']);
  assert.equal(await buildOf(stuck), A);
  say('reasons to keep it: ' + JSON.stringify((await control().assess(D)).reasons));
  await until('Temporal and the record agree that it can go', async () => (await control().assess(D)).eligible, 300_000);
  await time('retire a build that never had every route', () => control().retire({ operationId: randomUUID(), build: D }));
  assert.equal(world.has(D), 0);

  const operation = randomUUID();
  await time('begin', () => control().begin({ operationId: operation, to: B, image: imageOf(B), anchors: world.anchors, contracts: world.contracts(A, B, backward) }));
  await crashIn(4, (c) => c.prepare());
  await time('prepare', () => control().prepare());
  await crashIn(9, (c) => c.register());
  await time('register', () => control().register());
  assert.equal(await buildOf(stuck), A);
  world.crashOn = /^route urm-worker-search/;
  await assert.rejects(control().switchOver(), /CRASH/);
  world.crashOn = undefined;
  say('routes after the crash: ' + JSON.stringify(Object.fromEntries(Object.entries((await control().status()).routes).map(([r, b]) => [r, b === B ? 'B' : 'A']))));
  await time('switch', () => control().switchOver());
  const switched = Date.now();
  await until('the stuck run moved itself to B', onBuild(stuck, B), 180_000);
  await until('a certificate covers both lists', () => covers(stuck), 180_000);
  say('from the end of the switch to the certificate: ' + Math.round((Date.now() - switched) / 1000) + 's');

  // ---- back to A before anyone approves
  let plan = await control().planReturn(A);
  say('plan-rollback: ' + JSON.stringify(plan));
  assert.deepEqual(plan.repairs.map((x) => [x.workflowId, x.state]), [[stuck.workflowId, 'waiting for approval']]);
  await assert.rejects(control().rollback({ operationId: randomUUID(), to: A }), /RUNS_WOULD_WAIT/);
  await time('rollback', () => control().rollback({ operationId: randomUUID(), to: A, acknowledged: plan.digest }));
  say('after the rollback the stuck run is on ' + ((await buildOf(stuck)) === B ? 'B, waiting for its review, and B still runs' : 'A'));
  // ---- the approval arrives after the rollback: the run repairs one list on B, moves to A, which refuses the second
  await until('B still serves', has((e) => e.buildId === B.slice(0, 8)));
  await jobs.approve(tools[B], people, stuck.ref);
  const { OutboxDispatcher } = tools[B].built('runtime/dispatcher.js');
  const dispatcher = new OutboxDispatcher({ db: jobs.setup(tools[B]).db, client: env.client, projectId });
  const outbox = () => dispatcher.tick();
  await outbox();
  await until('the first list is repaired', async () => (await list(stuck, 0)).title === 'After', 180_000);
  const repairs = async () => (await control().status()).repairs.filter((x) => x.workflowId === stuck.workflowId);
  const [running] = await repairs();
  say('status during the repair: ' + JSON.stringify(running));
  assert.equal(running.state, 'approved and running');
  assert(running.writes.done >= 1 && running.writes.total >= 2);
  say('second list now: ' + (await list(stuck, 1)).title + ', run on ' + ((await buildOf(stuck)) === B ? 'B' : 'A'));
  const settled = async () => ['cancelled', 'succeeded', 'failed'].includes((await read('durableJobs/' + stuck.ref.jobId)).state);
  await until('the run moved to A, or finished', async () => (await buildOf(stuck)) === A || settled(), 400_000);
  await until('A tried the second list, or the job finished', async () => (await settled()) || events.some((e) => e.activity === 'repairPublishingCritical' && e.buildId === A.slice(0, 8) && (e.reason || e.state)), 400_000);
  say('repair attempts: ' + JSON.stringify(events.filter((e) => e.activity === 'repairPublishingCritical' && (e.reason || e.state)).map((e) => [e.buildId === B.slice(0, 8) ? 'B' : 'A', e.state ?? e.reason, e.code])));
  const partly = await list(stuck, 1);
  say('second list after A: ' + JSON.stringify(partly));
  assert(partly.title === 'Before' ? !partly.moreSermonsRef && !partly.subtitle : partly.title === 'After' && partly.moreSermonsRef === stuck.leftover, 'a list was half written');

  // ---- forward again; the repair finishes on B
  plan = await control().planReturn(B);
  say('plan to return to B: ' + JSON.stringify(plan));
  await time('return to B', () => control().rollback({ operationId: randomUUID(), to: B, acknowledged: plan.acknowledge ? plan.digest : undefined }));
  // Approve again only when the tool says that this is needed.
  await until('the repair finished by itself, or its new proof waits for approval', async () => (await settled()) || ((await onBuild(stuck, B)()) && (await covers(stuck)) && (await repairs())[0]?.state === 'waiting for approval'), 700_000);
  if (await settled()) say('no second approval was needed');
  else {
    say('a second approval is needed: ' + JSON.stringify(await repairs()));
    await jobs.approve(tools[B], people, stuck.ref);
    await outbox();
  }
  await until('the stuck job finished', settled, 700_000);
  for (const i of [0, 1]) assert.equal((await list(stuck, i)).title, 'After');
  assert.equal((await list(stuck, 1)).moreSermonsRef, stuck.leftover);
  for (const id of stuck.sessions) assert.equal((await read('temporalProviderMutationSessions/' + id)).state, 'committed');
  assert.equal(stuck.sends(), 3);
  assert(tools[B].sent.concat(tools[A].sent).every((s) => s.startsWith('GET ')));
  say('both lists are complete, both locks released, no change was sent twice');

  // ---- a second run pinned to A keeps A alive, then A is retired
  say('refusals now: ' + JSON.stringify((await control().assess(A)).reasons));
  await until('Temporal reports A drained', async () => (await control().assess(A)).eligible, 300_000);
  await time('retire', () => control().retire({ operationId: randomUUID(), build: A }));
  assert.equal(world.has(A), 0);
  assert.equal([...hosts.values()].filter((h) => h.build === A).length, 0);
  const fleet = await control().verifyFleet();
  assert.deepEqual([fleet.activeBuild, fleet.draining, fleet.retired], [B, [], [E, D, A]]);
  const fresh = await launch(await jobs.stuckPublish(tools[B], people, { changes: 2 }));
  await until('a new run starts on B', onBuild(fresh, B));
  await until('and gets its certificate', () => covers(fresh));
  // The expected production path: one approval, no rollback.
  await jobs.approve(tools[B], people, fresh.ref);
  await outbox();
  await until('one approval finishes it', async () => ['cancelled', 'succeeded', 'failed'].includes((await read('durableJobs/' + fresh.ref.jobId)).state), 700_000);
  for (const i of [0, 1]) assert.equal((await list(fresh, i)).title, 'After');
  for (const id of fresh.sessions) assert.equal((await read('temporalProviderMutationSessions/' + id)).state, 'committed');
  await admin.auth().deleteUsers(Object.values(people));
  console.log('PASSED');
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  closing = true;
  clearInterval(keeper);
  for (const { child } of hosts.values()) child.kill('SIGKILL');
  await env.teardown();
  process.exit();
}
