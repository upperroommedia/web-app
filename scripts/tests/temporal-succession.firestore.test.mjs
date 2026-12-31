// Real Firestore transactions: exclusion, leases and the recorded states.
// Run inside firebase emulators:exec with firebase.test.json.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { after, beforeEach, test } from 'node:test';
import { assertNoSuccession, FLEET, roles } from '../temporal-succession.mjs';
import { A, B, C, createWorld, imageOf } from './temporal-succession-fixture.mjs';

assert.match(process.env.FIRESTORE_EMULATOR_HOST ?? '', /^(127\.0\.0\.1|localhost):\d+$/, 'Use the emulator');
const require = createRequire(new URL('../../functions/package.json', import.meta.url));
const { initializeApp, deleteApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const app = initializeApp({ projectId: 'demo-succession' });
const db = getFirestore(app);
after(() => deleteApp(app));
beforeEach(async () => {
  for (const name of ['_control', 'durableJobOutbox', 'durableJobs', 'durableJobCriticalRepairGrants']) await db.recursiveDelete(db.collection(name));
});
const code = (value) => (e) => e.code === value || assert.fail('expected ' + value + ', got ' + e.stack);
const all = (build) => Object.fromEntries(roles.map((r) => [r, build]));
const lock = db.doc('_control/temporalReleaseOperation');
const args = (world, operationId, to = B, from = A) => ({ operationId, to, image: imageOf(to), anchors: world.anchors, contracts: world.contracts(from, to) });
async function finish(s) {
  await s.prepare();
  await s.register();
  await s.switchOver();
}

test('a full succession, rollback, return and retirement in real documents', async () => {
  const world = await createWorld({ db });
  await world.controller().begin(args(world, randomUUID())).catch(assert.fail);
  world.time += 6 * 60_000;
  await finish(world.controller());
  assert.deepEqual(world.routes(), all(B));
  await world.controller().rollback({ operationId: randomUUID(), to: A });
  assert.deepEqual(world.routes(), all(A));
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  world.time += 60 * 60_000;
  world.drain(A);
  await world.controller().retire({ operationId: randomUUID(), build: A });
  const fleet = await world.fleet();
  assert.equal(fleet.activeBuild, B);
  assert.deepEqual(fleet.retired, [A]);
  assert.equal(world.has(A), 0);
  assert.equal((await world.controller().verifyFleet()).activeBuild, B);
});
test('of several operators starting at once, exactly one gets the operation', async () => {
  const world = await createWorld({ db });
  const attempts = await Promise.allSettled(
    Array.from({ length: 6 }, (_, i) => world.controller().begin(args(world, randomUUID(), i % 2 ? B : C)))
  );
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert(attempts.filter((a) => a.status === 'rejected').every((a) => ['OPERATION_ACTIVE', 'FLEET_CHANGED'].includes(a.reason.code)), String(attempts.find((a) => a.reason)?.reason));
});
test('of several processes resuming after a crash, exactly one continues', async () => {
  const world = await createWorld({ db });
  await world.controller().begin(args(world, randomUUID()));
  world.time += 6 * 60_000;
  const attempts = await Promise.allSettled(Array.from({ length: 5 }, () => finish(world.controller())));
  assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
  assert(attempts.filter((a) => a.status === 'rejected').every((a) => ['LEASE_HELD', 'LEASE_LOST', 'NO_OPERATION'].includes(a.reason.code)), String(attempts.find((a) => a.reason)?.reason.stack));
  assert.deepEqual(world.routes(), all(B));
  assert.equal(world.writes.filter((w) => w.startsWith('route ')).length, 6);
});
test('a release operation and a succession can never both start', async () => {
  for (let round = 0; round < 12; round++) {
    await db.recursiveDelete(db.collection('_control'));
    const world = await createWorld({ db });
    // The release controller takes its lock first and then reads the fleet.
    const release = async () => {
      await lock.create({ operationId: 'release' });
      assertNoSuccession((await db.doc(FLEET).get()).data(), 'open');
    };
    const [r, s] = await Promise.allSettled([release(), world.controller().begin(args(world, randomUUID()))]);
    assert(r.status === 'rejected' || s.status === 'rejected', 'both started');
  }
});
test('a pause taken in the middle of the switch stops it at once, and it can still be finished or reversed', async () => {
  const world = await createWorld({ db });
  await world.controller().begin(args(world, randomUUID()));
  world.time += 6 * 60_000;
  const s = world.controller();
  await s.prepare();
  await s.register();
  await lock.create({ operationId: 'emergency pause' });
  await assert.rejects(s.switchOver(), code('RELEASE_OPERATION_ACTIVE'));
  assert.deepEqual(world.routes(), all(A));
  await lock.delete();
  const paused = structuredClone(world.control);
  paused.admission = 'paused';
  await db.doc('_control/temporalRelease').set(paused);
  await db.doc('_control/temporalReleaseState').update({ phase: 'paused-for-recovery' });
  await s.switchOver();
  assert.deepEqual(world.routes(), all(B));
});
test('a switch that stopped before its first route is abandoned, and the router gets its program back', async () => {
  const world = await createWorld({ db });
  await world.controller().begin(args(world, randomUUID()));
  world.time += 6 * 60_000;
  const s = world.controller();
  await s.prepare();
  await s.register();
  const program = () => world.services.get('urm-http-router-' + A.slice(0, 12)).template.containers[0].args[1];
  const before = program();
  world.routerFails = 5;
  await assert.rejects(s.switchOver(), code('ROUTER_NOT_WORKING'));
  assert.notEqual(program(), before);
  await s.abandon();
  assert.equal(program(), before);
  assert.equal((await s.verifyFleet()).activeBuild, A);
  assert.equal(world.has(B), 0);
});
test('a half-finished switch is rolled back during a repair, and its build can be retired', async () => {
  const world = await createWorld({ db });
  await world.controller().begin(args(world, randomUUID()));
  world.time += 6 * 60_000;
  const s = world.controller();
  await s.prepare();
  await s.register();
  world.crashOn = /^route urm-worker-media/;
  await assert.rejects(s.switchOver(), /CRASH/);
  world.crashOn = undefined;
  world.time += 6 * 60_000;
  world.runs.push({ workflowId: 'run', type: 'publishingWorkflow', build: B });
  await db.doc('durableJobs/job').set({ workflowId: 'run', state: 'cancel_requested', actions: [] });
  await db.doc('durableJobCriticalRepairGrants/job').set({ certificateId: 'c1' });
  const plan = await world.controller().planReturn(A);
  assert.deepEqual(plan.repairs.map((r) => [r.jobId, r.state]), [['job', 'approved and running']]);
  await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: A }), code('RUNS_WOULD_WAIT'));
  await world.controller().rollback({ operationId: randomUUID(), to: A, acknowledged: plan.digest });
  assert.deepEqual((await world.fleet()).routed[B], ['email', 'images', 'search']);
  world.runs.pop();
  world.time += 60 * 60_000;
  world.drain(B);
  await world.controller().retire({ operationId: randomUUID(), build: B });
  assert.equal(world.has(B), 0);
  assert.equal((await world.controller().verifyFleet()).activeBuild, A);
});
