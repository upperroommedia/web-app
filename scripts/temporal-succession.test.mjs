import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertNoSuccession, FLEET, generationPath, roles } from './temporal-succession.mjs';
import { A, B, C, createWorld, firstRouterProgram, imageOf, memoryFirestore, newRouterProgram, releaseId, seconds } from './tests/temporal-succession-fixture.mjs';

const all = (build) => Object.fromEntries(roles.map((r) => [r, build]));
const code = (value) => (e) => e.code === value || assert.fail('expected ' + value + ', got ' + e.stack);
const op1 = '11111111-1111-4111-8111-111111111111';
const op2 = '22222222-2222-4222-8222-222222222222';

/** What an operator does: read the recorded phase and run the matching command. */
async function deploy(world, { id = op1, to = B, from = A, stop, contracts = world.contracts(from, to) } = {}) {
  const s = world.controller();
  const done = async () => {
    const fleet = await world.fleet();
    return fleet && !fleet.operation && fleet.activeBuild === to;
  };
  if (await done()) return;
  await s.begin({ operationId: id, to, image: imageOf(to), anchors: world.anchors, contracts });
  for (const [phases, command] of [
    [['preparing'], 'prepare'],
    [['prepared', 'registering'], 'register'],
    [['ready', 'switching'], 'switchOver'],
  ]) {
    if (stop === command) return s.release();
    const { operation } = await world.fleet();
    if (operation && phases.includes(operation.phase)) await s[command]();
  }
}
async function retire(world, build, id = randomUUID()) {
  const fleet = await world.fleet();
  if (fleet.retired.includes(build)) return;
  await world.controller().retire({ operationId: id, build });
}
/** The live router, running its real program, must find work that waits on any
 * watched build, and send each wake to a service of that build which may work. */
async function findsWork(world, builds) {
  const queue = (build, count) => {
    for (const d of world.deployments.values()) if (d.versions.has(build)) d.versions.get(build).backlog = count;
  };
  for (const build of builds) {
    queue(build, 1);
    const { status, tasks } = await world.callRouter();
    queue(build, 0);
    assert.equal(status, 204, 'the router does not answer its recovery check');
    const woken = tasks.filter((url) => url.endsWith('/wake')).map((url) => /^https:..(urm-http-[a-z]+-[a-f0-9]{12})-/.exec(url)[1]);
    assert.deepEqual([...new Set(woken)].sort(), roles.map((r) => 'urm-http-' + r + '-' + build.slice(0, 12)), 'only the build with waiting work is woken');
    for (const id of woken) assert(world.services.has(id), id);
    assert.equal((await world.generation(build))?.phase ?? 'serving', 'serving');
  }
  // With nothing waiting it answers too, and wakes nobody.
  const idle = await world.callRouter();
  assert.deepEqual([idle.status, idle.tasks.filter((url) => url.endsWith('/wake'))], [204, []]);
}
const routerTemplate = (world) => {
  const { revision, ...template } = structuredClone(world.services.get('urm-http-router-' + A.slice(0, 12)).template);
  return template;
};
/** Repeat one command until it survives a crash at every outside write in turn. */
async function everyCrash(setup, command, verify) {
  let points = 0;
  for (const after of [false, true])
    for (let at = 1; ; at++) {
      const world = await createWorld();
      await setup(world);
      Object.assign(world, { count: 0, crashAt: at, crashAfter: after });
      let crashed = false;
      try {
        await command(world);
      } catch (e) {
        if (!/^CRASH|process is gone/.test(e.message)) throw e;
        crashed = true;
      }
      if (!crashed) break;
      points++;
      world.crashAt = undefined;
      // The dead process still holds its lease until it expires.
      world.time += 6 * 60_000;
      try {
        await command(world);
        await verify(world);
      } catch (e) {
        e.message = `crash ${after ? 'after' : 'before'} write ${at} (${world.writes.slice(0, at).at(-1)}): ${e.message}`;
        throw e;
      }
    }
  return points;
}
async function deployed(world) {
  assert.deepEqual(world.routes(), all(B));
  assert.equal(world.has(A), 6);
  assert.equal(world.has(B), 6);
  const router = world.router();
  assert.equal(router.REQUEST_BUILD, A);
  assert.equal(router.REQUEST_ACTIVE_BUILD, B);
  assert.equal(router.REQUEST_DRAIN_BUILD, A);
  const dispatcher = world.dispatcher();
  assert.equal(dispatcher.TEMPORAL_BUILD_ID, B);
  assert.equal(dispatcher.image, imageOf(B));
  assert.equal(dispatcher.TEMPORAL_DISPATCH_SERVICE_BUILD, A);
  // Both anchors started with a fixed version of the Temporal key and now follow it.
  const anchors = [...world.services].filter(([id]) => /^urm-(http-router|dispatch)-/.test(id));
  assert.equal(anchors.length, 2);
  for (const [, service] of anchors)
    assert.equal(service.template.volumes.find((v) => v.name === 'temporal-api').secret.items[0].version, 'latest');
  const fleet = await world.fleet();
  assert.equal(fleet.activeBuild, B);
  assert.deepEqual(fleet.draining, [A]);
  assert.equal(fleet.operation, undefined);
  assert.equal((await world.generation(B)).phase, 'serving');
  // The release itself is untouched: its compatibility commit is still A.
  assert.deepEqual((await world.db.doc('_control/temporalRelease').get()).data(), world.control);
  assert.deepEqual((await world.db.doc('_control/temporalReleaseState').get()).data(), world.state);
  assert.equal((await world.controller().verifyFleet()).activeBuild, B);
  await findsWork(world, [A, B]);
  for (const [id, s] of world.services) {
    assert(!s.scaling.minInstanceCount && !s.template.scaling?.minInstanceCount, id);
    assert(!JSON.stringify(world.policies.get(id)).includes('allUsers'));
  }
}

test('a second production build is deployed beside the first and takes new work', async () => {
  const world = await createWorld();
  await deploy(world);
  await deployed(world);
  const moved = world.writes.filter((w) => w.startsWith('route '));
  assert.deepEqual(moved.map((w) => w.split(' ')[1]), [
    'urm-worker-email-production',
    'urm-worker-images-production',
    'urm-worker-search-production',
    'urm-worker-media-production',
    'urm-worker-controls-production',
    'urm-worker-production',
  ]);
  // The router already watches both builds, and the dispatcher changes last.
  const order = world.writes.filter((w) => /^route|router|dispatch/.test(w));
  assert.match(order[0], /urm-http-router/);
  assert.match(order.at(-1), /urm-dispatch/);
});
test('a new build reports failures although the running one does not, and work can go back and forward', async () => {
  const service = (world, role, build) => world.services.get('urm-http-' + role + '-' + build.slice(0, 12));
  const reports = (world, build) =>
    roles.map((role) => service(world, role, build).template.containers[0].env.find((e) => e.name === 'TEMPORAL_SENTRY_DSN')?.valueSource.secretKeyRef);
  const pinned = roles.map(() => ({ secret: 'FUNCTIONS_SENTRY_DSN', version: '1' }));
  const world = await createWorld();
  assert.deepEqual(reports(world, A), roles.map(() => undefined));
  const before = roles.map((r) => structuredClone(service(world, r, A).template));
  await deploy(world);
  await deployed(world);
  assert.deepEqual(reports(world, B), pinned);
  for (const to of [A, B]) {
    world.time += 6 * 60_000;
    await world.controller().rollback({ operationId: randomUUID(), to });
    assert.deepEqual(world.routes(), all(to));
  }
  // The earlier services were never given the setting, or changed in any other way.
  assert.deepEqual(roles.map((r) => service(world, r, A).template), before);
  assert.deepEqual(reports(world, B), pinned);
});
test('a deployment resumes after a crash at every outside write', async () => {
  const points = await everyCrash(async () => {}, deploy, deployed);
  assert(points > 200, 'only ' + points + ' crash points');
});
/** Nothing may be left behind: every older build can go, and a new one can come. */
async function canGoOn(world) {
  const { activeBuild, draining } = await world.fleet();
  await findsWork(world, [activeBuild, ...draining]);
  world.time += 24 * 60 * 60_000;
  for (const build of draining) {
    world.drain(build);
    await retire(world, build);
  }
  const { retired } = await world.fleet();
  assert.deepEqual((await world.fleet()).draining, []);
  assert.equal(world.has(activeBuild), 6);
  for (const build of retired) assert.equal(world.has(build), 0);
  const youtube = { schemaVersion: 2, from: A, to: C, scope: 'messages', digest: 'd'.repeat(64) };
  await deploy(world, { id: randomUUID(), from: activeBuild, to: C, contracts: [...world.contracts(activeBuild, C), youtube] });
  assert.deepEqual(world.routes(), all(C));
  await findsWork(world, [C, activeBuild]);
}
/** Stop the switch just before or after one outside write. Undefined: it finished first. */
async function stoppedSwitch(at, after) {
  const world = await createWorld();
  world.original = routerTemplate(world);
  await deploy(world, { stop: 'switchOver' });
  Object.assign(world, { count: 0, crashAt: at, crashAfter: after });
  const stopped = await deploy(world).then(() => false, (e) => /^CRASH|process is gone/.test(e.message) || assert.fail(e.stack));
  world.crashAt = undefined;
  world.time += 6 * 60_000;
  return stopped && world;
}
for (const after of [false, true])
  test('recovery from a switch stopped ' + (after ? 'after' : 'before') + ' each outside write: repeat, abandon, roll back, and go forward again', async () => {
    const seen = {};
    const back = (world) => world.controller().rollback({ operationId: op2, to: A });
    const onA = async (world) => {
      const fleet = await world.fleet();
      assert.deepEqual([fleet.activeBuild, fleet.operation, world.routes()], [A, undefined, all(A)]);
      assert.equal(world.dispatcher().image, imageOf(A));
      assert.equal(world.dispatcher().TEMPORAL_BUILD_ID, A);
      assert.equal(world.dispatcher().TEMPORAL_DISPATCH_SERVICE_BUILD, undefined);
      assert.equal((await world.controller().verifyFleet()).activeBuild, A);
      assert.deepEqual((await world.db.doc('_control/temporalRelease').get()).data(), world.control);
    };
    for (let at = 1; await stoppedSwitch(at, after); at++) {
      const start = () => stoppedSwitch(at, after);
      let world = await start();
      const routed = roles.filter((r) => world.deployments.get('urm-worker-' + (r === 'orchestration' ? '' : r + '-') + 'production').versions.get(B).left !== undefined || world.routes()[r] === B);
      const open = Boolean((await world.fleet()).operation);
      seen[open ? routed.length : 'done'] = true;
      const label = ' at write ' + at + ', routes moved: ' + routed.length;
      const check = async (what, run) => {
        try {
          await run();
        } catch (e) {
          e.message = what + label + ': ' + e.message;
          throw e;
        }
      };
      await check('repeat', async () => {
        await deploy(world);
        await deployed(world);
        await canGoOn(world);
      });
      await check('abandon', async () => {
        world = await start();
        const run = world.controller().abandon();
        if (routed.length || !open) {
          // It changes nothing, so going back still works. That is the next case.
          const before = world.writes.length;
          await assert.rejects(run, code(open ? 'WRONG_PHASE' : 'NO_OPERATION'));
          assert.deepEqual(world.writes.slice(before).filter((w) => w !== 'commit'), []);
          return;
        }
        await run;
        await onA(world);
        assert.deepEqual(routerTemplate(world), world.original);
        assert.equal(world.has(B), 0);
        await canGoOn(world);
      });
      await check('rollback', async () => {
        world = await start();
        if (open && !routed.length) {
          const phase = (await world.fleet()).operation.phase;
          await assert.rejects(back(world), code(phase === 'ready' ? 'OPERATION_ACTIVE' : 'NOTHING_MOVED'));
          return;
        }
        await back(world);
        await onA(world);
        assert.deepEqual((await world.fleet()).draining, [B]);
        assert.equal(routerTemplate(world).containers[0].args[1], newRouterProgram);
        await findsWork(world, [A, B]);
        // Every role that never sent B any work is on record, and only those.
        assert.deepEqual((await world.fleet()).routed[B], routed);
        await canGoOn(world);
      });
      if (open && !routed.length) continue;
      await check('forward again', async () => {
        world = await start();
        await back(world);
        await world.controller().rollback({ operationId: randomUUID(), to: B });
        await deployed(world);
        await canGoOn(world);
      });
    }
    // Every state between no route and all routes was really reached.
    assert.deepEqual(Object.keys(seen).sort(), after ? ['0', '1', '2', '3', '4', '5', '6', 'done'] : ['0', '1', '2', '3', '4', '5', '6']);
  });
test('the first router program is the one that is live, and it refuses the names of other builds', async () => {
  assert.equal(createHash('sha256').update(firstRouterProgram).digest('hex'), 'fbe67a94dce157e4bfc904d7390e562122b047783cd33875006fcdb00218baa0');
  const world = await createWorld();
  await findsWork(world, [A]);
  const c = world.services.get('urm-http-router-' + A.slice(0, 12)).template.containers[0];
  c.env.push({ name: 'REQUEST_ACTIVE_BUILD', value: A }, { name: 'REQUEST_DRAIN_BUILD', value: B });
  assert.equal((await world.callRouter()).status, 503);
});
test('abandoning a switch that has moved nothing also resumes after a crash at every write', async () => {
  const setup = async (world) => {
    await deploy(world, { stop: 'switchOver' });
    world.original = routerTemplate(world);
    // The router has its new program, but it does not work, so no route moved.
    world.routerFails = 5;
    await assert.rejects(deploy(world), code('ROUTER_NOT_WORKING'));
    world.time += 6 * 60_000;
  };
  const command = async (world) => {
    if ((await world.fleet()).operation) await world.controller().abandon();
  };
  const points = await everyCrash(setup, command, async (world) => {
    assert.deepEqual(routerTemplate(world), world.original);
    assert.equal(world.has(B), 0);
    await findsWork(world, [A]);
  });
  assert(points > 40, String(points));
});
test('no command reports success while the router does not answer its recovery check', async () => {
  const broken = async (world, run) => {
    world.routerFails = Infinity;
    await assert.rejects(run(), code('ROUTER_NOT_WORKING'));
    world.routerFails = 0;
    world.time += 6 * 60_000;
  };
  const world = await createWorld();
  await deploy(world, { stop: 'switchOver' });
  await broken(world, () => deploy(world));
  assert.deepEqual(world.routes(), all(A), 'no route may move behind a router that does not work');
  await deploy(world);
  await broken(world, () => world.controller().verifyFleet());
  const back = () => world.controller().rollback({ operationId: op2, to: A });
  await broken(world, back);
  assert((await world.fleet()).operation);
  await back();
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  world.time += 10 * 60_000;
  world.drain(A);
  const last = randomUUID();
  await broken(world, () => retire(world, A, last));
  assert.equal(world.has(A), 6, 'nothing is deleted');
  await retire(world, A, last);
  await findsWork(world, [B]);
});
test('a new build gets the right dispatcher limits, and going back restores the earlier ones', async () => {
  const id = 'urm-dispatch-' + A.slice(0, 20);
  const former = { timeout: '30s', maxInstanceRequestConcurrency: 1 };
  const right = { timeout: '60s', maxInstanceRequestConcurrency: 8 };
  const setup = async (world) => {
    for (const template of [world.services.get(id).template, world.revisions.get(world.services.get(id).latestReadyRevision)]) Object.assign(template, former);
  };
  const limits = (world) => {
    const { timeout, maxInstanceRequestConcurrency } = world.services.get(id).template;
    return { timeout, maxInstanceRequestConcurrency };
  };
  // Whatever the running dispatcher has, and wherever the switch stopped.
  await everyCrash(setup, (world) => deploy(world), async (world) => {
    await deployed(world);
    assert.deepEqual(limits(world), right);
  });
  const world = await createWorld();
  await setup(world);
  await deploy(world);
  await world.controller().rollback({ operationId: op2, to: A });
  assert.deepEqual(limits(world), former);
  await world.controller().verifyFleet();
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  assert.deepEqual(limits(world), right);
  world.services.get(id).template.maxInstanceRequestConcurrency = 1;
  await assert.rejects(world.controller().verifyFleet(), code('DISPATCHER_DRIFT'));
  // Cloud Run serves other limits than the ones that were sent.
  const other = await createWorld();
  await deploy(other, { stop: 'switchOver' });
  other.beforeSend = () => {
    const { template } = other.services.get(id);
    if (template.containers[0].image === imageOf(B)) template.timeout = '30s';
  };
  await assert.rejects(deploy(other), /'30s'/);
  assert((await other.fleet()).operation);
});
const anchorIds = { router: 'urm-http-router-' + A.slice(0, 12), dispatcher: 'urm-dispatch-' + A.slice(0, 20) };
const last = (name) => name.split('/').at(-1);
async function begin(world, to = B) {
  const s = world.controller();
  await s.begin({ operationId: randomUUID(), to, image: imageOf(to), anchors: world.anchors, contracts: [A, B].filter((from) => from !== to).flatMap((from) => world.contracts(from, to)) });
  await s.release();
}
const serving = (world, id) => world.services.get(id).trafficStatuses[0].revision;
const pinnedError = (id) => (e) => {
  assert.equal(e.code, 'TRAFFIC_PINNED', e.message);
  assert(e.message.includes(id + ' must send 100% of its traffic to LATEST') && e.message.includes('update-traffic ' + id + ' ') && e.message.includes('--to-latest'), e.message);
  return true;
};
test('a router or dispatcher that does not send all traffic to its latest revision is refused before anything is written', async () => {
  for (const id of Object.values(anchorIds)) {
    for (const change of [
      (s, w) => w.setTraffic(id, serving(w, id)),
      (s) => (s.traffic = [{ ...s.traffic[0], percent: 50 }, { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'x', percent: 50 }]),
      (s) => (s.traffic = [s.traffic[0], { type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'x', tag: 'try' }]),
      (s) => (s.trafficStatuses = [{ ...s.trafficStatuses[0], type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION' }]),
      (s) => (s.trafficStatuses = []),
    ]) {
      const world = await createWorld();
      // Fixtures share the default, so give this service its own copy.
      const s = structuredClone(world.services.get(id));
      world.services.set(id, s);
      change(s, world);
      world.writes.length = 0;
      await assert.rejects(world.controller().observeFleet(world.anchors), pinnedError(id));
      await assert.rejects(begin(world), pinnedError(id));
      assert.deepEqual(world.writes, []);
      assert.equal(await world.fleet(), undefined);
    }
    // A later succession reads the record instead of the services. It looks at the traffic too.
    const world = await createWorld();
    await deploy(world);
    world.setTraffic(id, serving(world, id));
    const before = JSON.stringify(await world.fleet());
    await assert.rejects(world.controller().requireTraffic(world.anchors), pinnedError(id));
    await assert.rejects(begin(world, C), pinnedError(id));
    await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: A }), pinnedError(id));
    await assert.rejects(world.controller().verifyFleet(), pinnedError(id));
    assert.equal(JSON.stringify(await world.fleet()), before);
    world.setTraffic(id);
    await world.controller().verifyFleet();
  }
});
test('traffic pinned after begin stops each step before it moves anything, and the same command goes on once it is back', async () => {
  for (const id of Object.values(anchorIds)) {
    const world = await createWorld();
    await begin(world);
    const steps = [(s) => s.prepare(), (s) => s.register(), (s) => s.switchOver()];
    for (const step of steps) {
      world.setTraffic(id, serving(world, id));
      const writes = world.writes.length;
      await assert.rejects(step(world.controller()), pinnedError(id));
      assert.equal(world.writes.length, writes);
      assert.deepEqual(world.routes(), all(A));
      world.setTraffic(id);
      world.time += 6 * 60_000;
      await step(world.controller());
      world.time += 6 * 60_000;
    }
    await deployed(world);
  }
});
test('a new retirement stops before it writes anything while traffic is pinned', async () => {
  for (const id of Object.values(anchorIds)) {
    const world = await createWorld();
    await drained(world);
    world.setTraffic(id, serving(world, id));
    const writes = world.writes.length;
    await assert.rejects(retire(world, A), pinnedError(id));
    assert.equal(world.writes.length, writes);
    assert.equal((await world.fleet()).operation, undefined);
    world.setTraffic(id);
    await retire(world, A);
    assert.equal(world.has(A), 0);
  }
});
/** Runs `command` until its router change is about to be sent, and returns that change so
 * that it can arrive later. Cloud Run still refuses it once the service has changed. */
async function lostRouterChange(world, command) {
  const id = anchorIds.router;
  Object.assign(world, { count: 0, crashAt: undefined, crashAfter: false });
  let lost;
  world.beforeSend = (method) => {
    if (method !== 'PATCH' || lost) return;
    lost = true;
    throw new Error('CRASH');
  };
  await assert.rejects(command(), /CRASH/);
  world.beforeSend = undefined;
  world.time += 6 * 60_000;
  const { etag } = world.services.get(id);
  const operation = (await world.fleet()).operation.id;
  const { template } = world.db.docs.get([...world.db.docs.keys()].find((k) => k.includes(operation) && k.endsWith('revision-' + id + '-route')));
  return () => {
    const s = world.services.get(id);
    if (s.etag !== etag) return false;
    const name = [id, 'route', operation.slice(0, 8)].join('-'),
      full = s.name + '/revisions/' + name,
      generation = String(Number(s.generation) + 1);
    world.revisions.set(full, { ...structuredClone(template), name: full, uid: randomUUID() });
    world.services.set(id, { ...s, template: structuredClone(template), etag: 'late', latestCreatedRevision: full, latestReadyRevision: full, trafficStatuses: [{ ...s.trafficStatuses[0], revision: name }], generation, observedGeneration: generation });
    return true;
  };
}
test('a router change of a dead process that arrives while it is being taken back does not block that', async () => {
  const cases = [
    { start: (w) => deploy(w, { stop: 'switchOver' }), command: (w) => w.controller().switchOver(), left: B },
    { start: drained, command: (w) => retire(w, A, op2), left: undefined },
  ];
  for (const { start, command, left } of cases) {
    const world = await createWorld();
    await start(world);
    world.time += 6 * 60_000;
    const arrive = await lostRouterChange(world, () => command(world));
    let arrived = false;
    world.beforeSend = (method) => {
      if (method === 'PATCH' && !arrived) arrived = arrive();
    };
    // The first answer is that the service changed. Repeating the command goes on.
    await assert.rejects(world.controller().abandon(), code('SERVICE_DRIFT'));
    assert(arrived);
    world.time += 6 * 60_000;
    await world.controller().abandon();
    assert.equal((await world.fleet()).operation, undefined);
    if (left) assert.equal(world.has(left), 0);
    else assert.equal(world.has(A), 6);
    await world.controller().verifyFleet();
  }
});
test('traffic pinned while routes move leaves three ways out once it is back', async () => {
  // The dispatcher is the last to move forward. Pin it after the first check, as a person might.
  const stuck = async () => {
    const world = await createWorld();
    await begin(world);
    await world.controller().prepare();
    world.time += 6 * 60_000;
    await world.controller().register();
    world.time += 6 * 60_000;
    const old = serving(world, anchorIds.dispatcher);
    world.onRoute = () => world.setTraffic(anchorIds.dispatcher, old);
    await assert.rejects(world.controller().switchOver(), pinnedError(anchorIds.dispatcher));
    world.onRoute = undefined;
    world.time += 6 * 60_000;
    // No revision was created that nothing would use.
    assert.equal(serving(world, anchorIds.dispatcher), last(world.services.get(anchorIds.dispatcher).latestCreatedRevision));
    for (const command of [(s) => s.switchOver(), (s) => s.abandon(), (s) => s.rollback({ operationId: randomUUID(), to: A })])
      await assert.rejects(command(world.controller()), pinnedError(anchorIds.dispatcher));
    world.setTraffic(anchorIds.dispatcher);
    return world;
  };
  let world = await stuck();
  await world.controller().switchOver();
  await deployed(world);
  world = await stuck();
  await assert.rejects(world.controller().abandon(), code('WRONG_PHASE'));
  world.time += 6 * 60_000;
  await world.controller().rollback({ operationId: randomUUID(), to: A });
  assert.deepEqual(world.routes(), all(A));
  assert.equal(world.dispatcher().TEMPORAL_BUILD_ID, A);
  await world.controller().verifyFleet();
  // Pinned before a route moved: the way out without the new build.
  world = await createWorld();
  await begin(world);
  await world.controller().prepare();
  world.time += 6 * 60_000;
  world.setTraffic(anchorIds.router, serving(world, anchorIds.router));
  await assert.rejects(world.controller().abandon(), pinnedError(anchorIds.router));
  world.setTraffic(anchorIds.router);
  world.time += 6 * 60_000;
  await world.controller().abandon();
  assert.equal(world.has(B), 0);
});
test('the identifier of a finished operation cannot start another one', async () => {
  const world = await createWorld();
  await deploy(world);
  await world.controller().rollback({ operationId: op2, to: A });
  const fleet = await world.fleet();
  for (const id of [op1, op2]) await assert.rejects(world.controller().rollback({ operationId: id, to: B }), code('OPERATION_ID_USED'));
  world.time += 10 * 60_000;
  world.drain(B);
  await assert.rejects(retire(world, B, op2), code('OPERATION_ID_USED'));
  assert.deepEqual(await world.fleet(), fleet);
});
test('the fleet check compares the program and image of the router, not only its variables', async () => {
  for (const change of [(c) => (c.args[1] = firstRouterProgram), (c) => (c.args[1] += ' '), (c) => (c.image = imageOf(C))]) {
    const world = await createWorld();
    await deploy(world);
    change(world.services.get('urm-http-router-' + A.slice(0, 12)).template.containers[0]);
    await assert.rejects(world.controller().verifyFleet(), code('ROUTER_DRIFT'));
  }
});
test('a rollback also resumes after a crash at every outside write', async () => {
  const command = async (world) => {
    if ((await world.fleet()).activeBuild !== A) await world.controller().rollback({ operationId: op2, to: A });
  };
  const points = await everyCrash(deploy, command, async (world) => {
    assert.deepEqual(world.routes(), all(A));
    assert.deepEqual((await world.fleet()).draining, [B]);
  });
  assert(points > 40);
});
test('an interrupted way back can itself be turned round, wherever the switch and the way back stopped', async () => {
  const crash = async (world, at, run) => {
    Object.assign(world, { count: 0, crashAt: at });
    const crashed = await run().then(() => false, (e) => /^CRASH|process is gone/.test(e.message) || assert.fail(e.stack));
    world.crashAt = undefined;
    world.time += 6 * 60_000;
    return crashed;
  };
  let points = 0;
  // Every fifth write of the switch, and every third write of the return.
  for (let first = 1; ; first += 5) {
    let stopped = true;
    for (let second = 1; ; second += 3) {
      const world = await createWorld();
      await deploy(world, { stop: 'switchOver' });
      stopped = await crash(world, first, () => deploy(world));
      if (stopped && (await world.controller().planReturn(A).catch((e) => e.code)) === 'NOTHING_MOVED') break;
      if ((await world.fleet()).operation?.phase === 'ready') break;
      const interrupted = await crash(world, second, () => world.controller().rollback({ operationId: op2, to: A }));
      if (!interrupted) break;
      if ((await world.fleet()).operation?.id !== op2) continue;
      points++;
      await world.controller().rollback({ operationId: randomUUID(), to: B });
      await deployed(world);
    }
    if (!stopped) break;
  }
  assert(points > 40, String(points));
});
test('a retirement that cannot go on can be abandoned until something is deleted', async () => {
  const setup = async (world) => {
    await drained(world);
    world.routerFails = 5;
    await assert.rejects(world.controller().retire({ operationId: op2, build: A }), code('ROUTER_NOT_WORKING'));
    world.time += 6 * 60_000;
    await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: A }), code('OPERATION_ACTIVE'));
  };
  const command = async (world) => {
    if ((await world.fleet()).operation) await world.controller().abandon();
  };
  assert((await everyCrash(setup, command, deployed)) > 5);
  const world = await createWorld();
  await drained(world);
  const phases = async () => (await world.fleet()).operation?.phase;
  for (let at = 1; (await phases()) !== 'deleting'; at++) {
    world.crashAt = world.count + at;
    await world.controller().retire({ operationId: op2, build: A }).catch(() => {});
    world.time += 6 * 60_000;
    world.drain(A);
  }
  world.crashAt = undefined;
  await assert.rejects(world.controller().abandon(), code('WRONG_PHASE'));
});
test('after a rollback the same build can take over again', async () => {
  const world = await createWorld();
  await deploy(world);
  await world.controller().rollback({ operationId: op2, to: A });
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  await deployed(world);
});
test('abandoning before the switch removes only the new services, after a crash at every write', async () => {
  for (const stop of ['prepare', 'register', 'switchOver']) {
    const setup = (world) => deploy(world, { stop });
    const command = async (world) => {
      if ((await world.fleet()).operation) await world.controller().abandon();
    };
    await everyCrash(setup, command, async (world) => {
      assert.equal(world.has(B), 0);
      assert.equal(world.has(A), 6);
      assert.deepEqual(world.routes(), all(A));
      assert.equal(world.router().REQUEST_ACTIVE_BUILD, undefined);
      assert.deepEqual((await world.fleet()).retired, [B]);
    });
  }
  const world = await createWorld();
  await deploy(world);
  await assert.rejects(world.controller().abandon(), code('NO_OPERATION'));
});

const drained = async (world) => {
  await deploy(world);
  world.time += 10 * 60_000;
  world.drain(A);
};
test('the first build is retired only after it is drained, after a crash at every write', async () => {
  const command = (world) => retire(world, A, op2);
  const points = await everyCrash(drained, command, async (world) => {
    assert.equal(world.has(A), 0);
    assert.equal(world.has(B), 6);
    const fleet = await world.fleet();
    assert.deepEqual(fleet.draining, []);
    assert.deepEqual(fleet.retired, [A]);
    assert.equal(fleet.operation, undefined);
    // Its router keeps working under the first build's name.
    assert.equal(world.router().REQUEST_ROUTER_BUILD_RETIRED, 'true');
    assert.equal(world.router().REQUEST_DRAIN_BUILD, undefined);
    assert.equal(world.services.has('urm-http-router-' + A.slice(0, 12)), true);
  });
  assert(points > 30);
});
test('a build that anything still needs cannot be retired', async () => {
  const version = (world, role = 'orchestration') =>
    world.deployments.get('urm-worker-' + (role === 'orchestration' ? '' : role + '-') + 'production').versions.get(A);
  for (const [name, change, expected] of [
    ['a pinned run', (w) => w.runs.push({ workflowId: 'stuck', type: 'publishingWorkflow', build: A }), /run stuck .* is pinned/],
    [
      'an activity still running',
      (w) => w.runs.push({ workflowId: 'x', type: 't', build: B, activities: [{ activityType: { name: 'mergeMedia' }, state: 2, lastDeploymentVersion: { buildId: A } }] }),
      /mergeMedia .* is running on it/,
    ],
    [
      'an activity on an unknown build',
      (w) => w.runs.push({ workflowId: 'x', type: 't', build: B, activities: [{ activityType: { name: 'mergeMedia' }, state: 2 }] }),
      /unknown build/,
    ],
    ['still draining', (w) => (version(w).drainage.status = 1), /orchestration is still draining/],
    ['no drainage answer', (w) => (version(w).drainage = undefined), /drainage status is unknown/],
    ['an unspecified answer', (w) => (version(w, 'media').drainage.status = 0), /media drainage status is unknown/],
    [
      'an answer from an earlier drain',
      (w) => (version(w).drainage = { status: 2, lastChangedTime: seconds(version(w).left - 1000), lastCheckedTime: seconds(w.time) }),
      /out of date/,
    ],
    ['an answer without a check time', (w) => delete version(w).drainage.lastCheckedTime, /out of date/],
    ['an answer without a drain period', (w) => (version(w).left = undefined), /out of date/],
    ['an answer from the future', (w) => (version(w).drainage.lastCheckedTime = seconds(w.time + 3_600_000)), /out of date/],
    ['queued work', (w) => (version(w).backlog = 1), /queued work/],
    ['a queue without an answer', (w) => (version(w).unreported = true), /backlog is unknown/],
    ['a run held there by an override', (w) => w.runs.push({ workflowId: 'held', type: 't', build: B, override: A }), /run held .* is pinned/],
    ['a run on its way there', (w) => w.runs.push({ workflowId: 'moving', type: 't', build: B, moving: A }), /run moving .* is pinned/],
    ['a part of new work', (w) => (w.deployments.get('urm-worker-search-production').ramping = A), /search still routes new work/],
    [
      'a run on a later page',
      (w) => w.runs.push(...['x', 'y'].map((workflowId) => ({ workflowId, type: 't', build: B })), { workflowId: 'last', type: 't', build: A }),
      /run last .* is pinned/,
    ],
    ['a version Temporal cannot describe', (w) => w.deployments.get('urm-worker-email-production').versions.delete(A), /Role email could not be confirmed/],
  ]) {
    const world = await createWorld();
    await drained(world);
    change(world);
    const before = world.writes.filter((w) => w !== 'commit').length;
    await assert.rejects(retire(world, A), (e) => {
      assert.equal(e.code, 'BUILD_STILL_NEEDED', name);
      assert.match(e.message, expected, name);
      return true;
    });
    assert.equal(world.writes.filter((w) => w !== 'commit').length, before, name);
    assert.equal((await world.fleet()).operation, undefined);
  }
  const world = await createWorld();
  await drained(world);
  await assert.rejects(retire(world, B), code('BUILD_NOT_DRAINING'));
});
test('work that appears during retirement puts the old build back under watch', async () => {
  const world = await createWorld();
  await drained(world);
  const s = world.controller();
  // It arrives after the first check, once the router has stopped watching.
  world.onSleep = () => {
    if (world.router().REQUEST_DRAIN_BUILD === undefined && !world.runs.length)
      world.runs.push({ workflowId: 'late', type: 'publishingWorkflow', build: A });
  };
  await assert.rejects(s.retire({ operationId: op2, build: A }), code('BUILD_STILL_NEEDED'));
  assert.equal(world.has(A), 6);
  assert.equal(world.router().REQUEST_DRAIN_BUILD, A);
  const fleet = await world.fleet();
  assert.deepEqual(fleet.draining, [A]);
  assert.equal(fleet.operation, undefined);
});
test('a third build works after the first is retired, and never more than three run', async () => {
  const world = await createWorld();
  await drained(world);
  await retire(world, A);
  // The YouTube computer still runs the first build and signals the others.
  const youtube = { schemaVersion: 2, from: A, to: C, scope: 'messages', digest: 'd'.repeat(64) };
  await assert.rejects(deploy(world, { id: op2, from: B, to: C }), code('WORKER_CONTRACT_REQUIRED'));
  await deploy(world, { id: op2, from: B, to: C, contracts: [...world.contracts(B, C), youtube] });
  assert.deepEqual(world.routes(), all(C));
  assert.equal(world.router().REQUEST_DRAIN_BUILD, B);
  assert.equal(world.router().REQUEST_ROUTER_BUILD_RETIRED, 'true');
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  assert.equal(world.dispatcher().image, imageOf(B));
  assert.equal(world.dispatcher().TEMPORAL_DISPATCH_SERVICE_BUILD, A);

  const crowded = await createWorld();
  await deploy(crowded);
  const contracts = [...crowded.contracts(A, C), ...crowded.contracts(B, C)];
  await assert.rejects(deploy(crowded, { id: op2, from: B, to: C }), code('WORKER_CONTRACT_REQUIRED'));
  await deploy(crowded, { id: op2, from: B, to: C, contracts });
  assert.deepEqual((await crowded.fleet()).draining, [B, A]);
  assert.equal(crowded.router().REQUEST_DRAIN_BUILD, B + ',' + A);
  await assert.rejects(deploy(crowded, { id: randomUUID(), from: C, to: 'd'.repeat(40) }), code('TOO_MANY_DRAINING_BUILDS'));
});
test('nothing is deleted while a worker of the retired build still polls, or when a service is not its own', async () => {
  const world = await createWorld();
  await drained(world);
  const until = world.time + 5 * 60_000;
  world.onSleep = () => {
    if (world.time < until) world.pollers.set('urm-email', [{ build: A, at: world.time }]);
    assert.equal(world.time > until || world.has(A) === 6, true, 'deleted too early');
  };
  await retire(world, A);
  assert(world.time > until && world.has(A) === 0);

  const stuck = await createWorld();
  await drained(stuck);
  stuck.onSleep = () => stuck.pollers.set('urm-email', [{ build: A, at: stuck.time }]);
  await assert.rejects(retire(stuck, A), code('BUILD_STILL_POLLING'));
  assert.equal(stuck.has(A), 6);

  // A wake that was sent just before the router stopped watching arrives late.
  const late = await createWorld();
  await drained(late);
  let unwatched;
  late.onSleep = () => {
    if (late.router().REQUEST_ROUTER_BUILD_RETIRED) unwatched ??= late.time;
    const age = late.time - (unwatched ?? Infinity);
    if (age >= 20_000 && age <= 120_000) late.pollers.set('urm-email', [{ build: A, at: late.time }]);
  };
  late.beforeSend = (method) => method === 'DELETE' && assert(late.time - unwatched > 120_000, 'deleted too early');
  await retire(late, A);
  assert.equal(late.has(A), 0);

  const foreign = await createWorld();
  await drained(foreign);
  foreign.services.get('urm-http-email-' + A.slice(0, 12)).latestReadyRevision += 'x';
  await assert.rejects(retire(foreign, A), code('FOREIGN_SERVICE'));
  assert.equal(foreign.services.has('urm-http-email-' + A.slice(0, 12)), true);
});
test('a process that lost its lease just before it sends a request does not send it', async () => {
  for (const [command, setup] of [
    ['prepare', { stop: 'prepare' }],
    ['switchOver', { stop: 'switchOver' }],
    ['abandon', { stop: 'switchOver' }],
  ]) {
    for (const lose of [
      // Somebody else has it, and it is still good.
      (world, lease) => ({ holder: 'other', expiresAt: world.time + 60_000 }),
      // Nobody took it, but it ran out. Another process may take it at any moment.
      (world, lease) => ({ ...lease, expiresAt: world.time }),
    ]) {
      const world = await createWorld();
      await deploy(world, setup);
      let sent;
      world.beforeSend = (method) => {
        if (method === 'GET' || sent) return;
        sent = world.writes.length;
        const fleet = world.db.docs.get(FLEET);
        world.db.docs.set(FLEET, { ...fleet, operation: { ...fleet.operation, lease: lose(world, fleet.operation.lease) } });
      };
      await assert.rejects(world.controller()[command](), code('LEASE_LOST'), command);
      assert.deepEqual(world.writes.slice(sent).filter((w) => w !== 'commit'), [], command);
    }
  }
});
test('a rollback does not begin when the services it returns to are not intact', async () => {
  const world = await createWorld();
  await deploy(world);
  world.services.get('urm-http-media-' + A.slice(0, 12)).latestReadyRevision += 'x';
  await assert.rejects(world.controller().rollback({ operationId: op2, to: A }), code('SERVICE_DRIFT'));
  assert.equal((await world.fleet()).operation, undefined);
});
test('new services admit only the router, and a policy or template from someone else is refused', async () => {
  const id = 'urm-http-email-' + B.slice(0, 12);
  const world = await createWorld();
  await deploy(world);
  for (const role of roles) {
    const { bindings } = world.policies.get('urm-http-' + role + '-' + B.slice(0, 12));
    const router = world.services.get('urm-http-router-' + A.slice(0, 12)).template.serviceAccount;
    assert.deepEqual(bindings.find((b) => b.role === 'roles/run.invoker').members, ['serviceAccount:' + router]);
  }
  const during = async (change, expected) => {
    const other = await createWorld();
    await deploy(other, { stop: 'prepare' });
    other.beforeSend = (method, url) => method === 'GET' && other.services.has(id) && change(other, url);
    await assert.rejects(deploy(other), expected);
    assert.deepEqual(other.routes(), all(A));
    return (await other.fleet()).operation.phase;
  };
  await during((w) => (w.policies.get(id).bindings ??= [{ role: 'roles/run.invoker', members: ['user:someone'] }]), code('FOREIGN_POLICY'));
  // Cloud Run serves something else than what was sent.
  await during((w, url) => {
    const live = url.includes('-serve-') && [...w.revisions.entries()].find(([name]) => name.includes(id + '-serve-'))?.[1];
    if (live) live.containers[0].env.push({ name: 'EXTRA', value: '1' });
  }, /./);
  // Someone opens a service while its revision starts. It stops before the build
  // gets any permission to work.
  const phase = await during((w, url) => {
    if (url.includes('/revisions/' + id + '-serve-')) w.policies.get(id).bindings.push({ role: 'roles/run.invoker', members: ['allUsers'] });
  }, code('PUBLIC_SERVICE'));
  assert.equal(phase, 'prepared');
  // Someone replaces a revision that did not start. It must not be overwritten.
  const disturbed = await createWorld();
  await deploy(disturbed, { stop: 'register' });
  disturbed.failStart.set(id, 1);
  disturbed.beforeSend = () => {
    const service = disturbed.services.get(id);
    if (disturbed.log.some((l) => /did not become ready/.test(l))) service.latestCreatedRevision = service.latestCreatedRevision.replace(/[^/]+$/, 'theirs');
  };
  const before = disturbed.writes.length;
  await assert.rejects(disturbed.controller().register(), code('SERVICE_DRIFT'));
  assert.equal(disturbed.writes.slice(before).filter((w) => w === 'PATCH ' + id).length, 1);
});
test('the router runs the image of the newer build, whichever way work moves', async () => {
  const world = await createWorld();
  const image = () => routerTemplate(world).containers[0].image;
  assert.equal(image(), imageOf(A));
  await deploy(world);
  assert.equal(image(), imageOf(B));
  await world.controller().rollback({ operationId: op2, to: A });
  assert.equal(image(), imageOf(B));
});
test('a signal, a followed run and the YouTube queue each wake the build that must act', async () => {
  const world = await createWorld();
  await deploy(world);
  const text = (stringValue) => ({ stringValue });
  const job = { projectId: text('urm-app'), jobId: text('job1'), kind: text('sermon.publish'), state: text('needs_attention'), workflowId: text('run') };
  const docs = {
    'durableJobs/job1': job,
    'durableJobOutbox/job1': { projectId: text('urm-app'), jobId: text('job1'), dispatch: { mapValue: { fields: { taskQueue: text('urm-orchestration') } } } },
    'durableJobCommands/c1': { projectId: text('urm-app'), jobId: text('job1'), workflowId: text('run'), state: text('dispatched') },
  };
  const wakes = async (request) => {
    const { status, tasks } = await world.callRouter({ docs, ...request });
    assert.equal(status, 204);
    return tasks.filter((url) => url.endsWith('/wake')).map((url) => {
      const [, role, build] = /urm-http-([a-z]+)-([a-f0-9])/.exec(url);
      return role + ' ' + build;
    }).sort();
  };
  const follow = { path: '/follow', headers: { 'x-job-id': 'job1' } };
  // Only its own build can take a run's next step. Its activities go to the current one.
  for (const build of [A, B]) {
    world.runs = [{ workflowId: 'run', type: 'publishingWorkflow', build }];
    assert.deepEqual(await wakes(follow), ['controls b', 'orchestration ' + build[0]]);
  }
  const signal = {
    path: '/dispatch-watch',
    headers: {
      'ce-source': '//firestore.googleapis.com/projects/urm-app/databases/(default)',
      'ce-type': 'google.cloud.firestore.document.v1.written',
      'ce-subject': 'documents/durableJobCommands/c1',
    },
  };
  assert.deepEqual(await wakes(signal), ['controls b', 'orchestration a', 'orchestration b']);
  world.youtubeBacklog = 1;
  const { tasks } = await world.callRouter();
  assert.equal(tasks.filter((url) => url.includes('moses')).length, 1, 'exactly one build asks for it');
});
test('each route settles before the next one moves, controls and orchestration stay together, and a foreign change stops it', async () => {
  const world = await createWorld();
  world.settling = 4;
  const order = (from) => world.writes.slice(from).filter((w) => w.startsWith('route ')).map((w) => /urm-worker-(?:([a-z]+)-)?production/.exec(w)[1] ?? 'orchestration');
  await deploy(world, { stop: 'switchOver' });
  const settled = [];
  world.onRoute = () => settled.push([...world.deployments.values()].every((d) => !(d.settling > 0)));
  await deploy(world);
  assert.deepEqual(settled, Array(6).fill(true));
  const forward = ['email', 'images', 'search', 'media', 'controls', 'orchestration'];
  assert.deepEqual(order(0), forward);
  const from = world.writes.length;
  await world.controller().rollback({ operationId: op2, to: A });
  assert.deepEqual(order(from), forward.reverse());

  const slow = await createWorld();
  await deploy(slow, { stop: 'switchOver' });
  slow.settling = Infinity;
  await assert.rejects(deploy(slow), /ROUTING/);
  assert.deepEqual(slow.routes(), { ...all(A), email: B }, 'the next route waits for the first one');

  const other = await createWorld();
  await deploy(other, { stop: 'switchOver' });
  other.crashOn = /^route urm-worker-images/;
  await assert.rejects(deploy(other), /CRASH/);
  other.crashOn = undefined;
  other.time += 6 * 60_000;
  // Someone else touched the route that was about to move.
  other.deployments.get('urm-worker-images-production').modifier = 'someone';
  await assert.rejects(deploy(other), /FOREIGN_CHANGE/);
  assert.equal(other.routes().images, A);
});
test('while routes are half-way between two builds, no third build can be chosen', async () => {
  const world = await createWorld();
  await deploy(world);
  const contracts = [...world.contracts(A, C), ...world.contracts(B, C)];
  world.crashOn = /^route urm-worker-search/;
  await assert.rejects(deploy(world, { id: op2, from: B, to: C, contracts }), /CRASH/);
  world.crashOn = undefined;
  world.time += 6 * 60_000;
  await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: A }), code('OPERATION_ACTIVE'));
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  await world.controller().rollback({ operationId: randomUUID(), to: A });
  assert.deepEqual(world.routes(), all(A));
  assert.deepEqual((await world.fleet()).draining, [B, C]);
  await findsWork(world, [A, B, C]);
});
test('a build is used only after Temporal knows each of its queues', async () => {
  const world = await createWorld();
  await deploy(world, { stop: 'register' });
  const known = world.registerVersion;
  let wakes = 0;
  world.registerVersion = (role, build) => (role !== 'media' || ++wakes === 3) && known(role, build);
  await deploy(world);
  assert.equal(wakes, 3);
  await deployed(world);

  const never = await createWorld();
  await deploy(never, { stop: 'register' });
  const register = never.registerVersion;
  never.registerVersion = (role, build) => role !== 'media' && register(role, build);
  await assert.rejects(deploy(never), code('REGISTRATION_INCOMPLETE'));
  assert.deepEqual(never.routes(), all(A));
});
test('two controllers never act at once', async () => {
  const world = await createWorld();
  await deploy(world, { stop: 'prepare' });
  const [first, second] = [world.controller(), world.controller()];
  world.time += 6 * 60_000;
  await first.prepare();
  await assert.rejects(second.register(), code('LEASE_HELD'));
  await assert.rejects(deploy(world, { id: op2, to: C }), code('OPERATION_ACTIVE'));
  await first.release();
  await second.register();
  // The first one has lost the operation and cannot write any more.
  await assert.rejects(first.switchOver(), code('LEASE_HELD'));
  // Expiry hands it over; the process that lost it is refused at its next write.
  world.time += 6 * 60_000;
  world.onSleep = undefined;
  await first.switchOver();
  await assert.rejects(second.switchOver(), code('NO_OPERATION'));
});
test('a release operation, a pause or a changed release stops the succession', async () => {
  const lock = '_control/temporalReleaseOperation';
  const world = await createWorld();
  await world.db.doc(lock).set({ operationId: 'x' });
  await assert.rejects(deploy(world), code('RELEASE_OPERATION_ACTIVE'));
  world.db.docs.delete(lock);
  await deploy(world, { stop: 'switchOver' });
  await world.db.doc(lock).set({ operationId: 'x' });
  await assert.rejects(world.controller().switchOver(), code('RELEASE_OPERATION_ACTIVE'));
  assert.deepEqual(world.routes(), all(A));
  world.db.docs.delete(lock);
  // An emergency pause must not trap a half-moved system.
  const paused = structuredClone(world.control);
  paused.admission = 'paused';
  for (const d of Object.values(paused.domains)) d.admission = 'paused';
  await world.db.doc('_control/temporalRelease').set(paused);
  await world.db.doc('_control/temporalReleaseState').set({ ...world.state, phase: 'paused-for-recovery' });
  await deploy(world, { stop: undefined }).catch(() => {});
  world.time += 6 * 60_000;
  await world.controller().switchOver().catch((e) => assert.equal(e.code, 'NO_OPERATION'));
  assert.deepEqual(world.routes(), all(B));
  for (const change of [
    (c) => (c.domains.search.owner = 'legacy'),
    (c) => (c.releaseId = randomUUID()),
    (c) => (c.revision = 15),
  ]) {
    const other = await createWorld();
    const control = structuredClone(other.control);
    change(control);
    await other.db.doc('_control/temporalRelease').set(control);
    await assert.rejects(deploy(other));
    assert.equal(other.writes.length, 0);
  }
});
test('the release controller may pause during a succession but not start another release', () => {
  const fleet = { operation: { kind: 'deploy', id: op1 } };
  for (const action of ['pause', 'resume', 'rollback-ui', 'restore-reviewed-ui']) assertNoSuccession(fleet, action);
  for (const action of ['open', 'pause-existing', 'workers-ready', undefined])
    assert.throws(() => assertNoSuccession(fleet, action), code('WORKER_SUCCESSION_ACTIVE'));
  assertNoSuccession(undefined, 'open');
  assertNoSuccession({ activeBuild: B }, 'open');
});
test('the release controller really makes that check, after it has taken its own lock', async () => {
  const source = readFileSync(new URL('temporal-release.mjs', import.meta.url), 'utf8');
  const from = source.indexOf('operationAcquired = true;');
  const to = source.indexOf("if (action === 'prepare-cloud-run-dispatch-diagnostic'", from);
  assert(from > source.indexOf('lockRef.create(') && to > from);
  // The controller needs a cloud account to run whole, so this runs its own lines.
  const AsyncFunction = (async () => {}).constructor;
  const lines = new AsyncFunction('requestHosting', 'succession', 'firestore', 'action', 'let operationAcquired;' + source.slice(from, to));
  const run = (fleet, action) => {
    const db = memoryFirestore();
    if (fleet) db.docs.set(FLEET, fleet);
    return lines(true, { FLEET, assertNoSuccession }, db, action);
  };
  const busy = { operation: { kind: 'deploy', id: op1 } };
  await assert.rejects(run(busy, 'open'), code('WORKER_SUCCESSION_ACTIVE'));
  await run(busy, 'pause');
  await run(undefined, 'open');
});
test('an unverified or foreign service, route or version is never used', async () => {
  const id = 'urm-http-email-' + B.slice(0, 12);
  for (const [name, change] of [
    ['a public service', (w) => w.policies.get(id).bindings.push({ role: 'roles/run.invoker', members: ['allUsers'] })],
    ['another revision', (w) => (w.services.get(id).latestReadyRevision += 'x')],
    ['a changed image', (w) => (w.revisions.get(w.services.get(id).latestReadyRevision).containers[0].image = imageOf(C))],
    ['a reserved instance', (w) => (w.services.get(id).scaling.minInstanceCount = 1)],
    ['a missing version', (w) => w.deployments.get('urm-worker-email-production').versions.delete(B)],
    ['a route someone else moved', (w) => (w.deployments.get('urm-worker-email-production').current = B)],
  ]) {
    const world = await createWorld();
    await deploy(world, { stop: 'switchOver' });
    change(world);
    const before = world.routes();
    await assert.rejects(world.controller().switchOver(), undefined, name);
    assert.deepEqual(world.routes(), before, name);
  }
  // A service that already has the name but not this operation's label.
  const world = await createWorld();
  await deploy(world, { stop: 'prepare' });
  const s = structuredClone([...world.services.values()][0]);
  world.services.set(id, { ...s, labels: {} });
  world.policies.set(id, { etag: 'x' });
  await assert.rejects(world.controller().prepare(), code('FOREIGN_SERVICE'));
});
test('a media revision that cannot start is retried without touching the serving build', async () => {
  const world = await createWorld();
  await deploy(world, { stop: 'register' });
  world.failStart.set('urm-http-media-' + B.slice(0, 12), 2);
  await deploy(world);
  await deployed(world);
  assert.match(world.services.get('urm-http-media-' + B.slice(0, 12)).latestReadyRevision, /-serve-11111111-r3$/);
  assert(world.log.some((l) => /ephemeral disk/.test(l)));
});
test('a new service whose very first revision cannot start is retried, and repeating the command goes on', async () => {
  const id = 'urm-http-media-' + B.slice(0, 12);
  for (const failures of [1, 8]) {
    const world = await createWorld();
    world.failStart.set(id, failures);
    await deploy(world, { stop: 'prepare' });
    world.onSleep = () => {
      const s = world.services.get(id);
      if (s && !s.latestReadyRevision) assert.equal(s.trafficStatuses, undefined);
    };
    // The creation is one attempt, and each command makes six more.
    if (failures > 7) {
      await assert.rejects(world.controller().prepare(), code('REVISION_NOT_READY'));
      world.time += 6 * 60_000;
    }
    await world.controller().prepare();
    world.time += 6 * 60_000;
    assert.equal((await world.fleet()).operation.phase, 'prepared');
    await deploy(world);
    await deployed(world);
  }
  // It can also be given up.
  const world = await createWorld();
  world.failStart.set(id, 8);
  await deploy(world, { stop: 'prepare' });
  await assert.rejects(world.controller().prepare(), code('REVISION_NOT_READY'));
  world.time += 6 * 60_000;
  await world.controller().abandon();
  assert.equal(world.has(B), 0);
});
test('an operation that ran out of attempts goes on when it is repeated, whichever step it was', async () => {
  const router = 'urm-http-router-' + A.slice(0, 12);
  // Seven failures: more than one command survives.
  const second = async (world, service, command) => {
    world.failStart.set(service, 7);
    await assert.rejects(command(), code('REVISION_NOT_READY'));
    world.time += 6 * 60_000;
    world.drain(A);
    await command();
    assert.equal(world.failStart.get(service), 0);
  };
  const world = await createWorld();
  await deploy(world, { stop: 'register' });
  await second(world, 'urm-http-media-' + B.slice(0, 12), () => world.controller().register());
  world.time += 6 * 60_000;
  world.failStart.set(router, 6);
  await assert.rejects(world.controller().switchOver(), code('REVISION_NOT_READY'));
  world.time += 6 * 60_000;
  await second(world, router, () => world.controller().abandon());
  assert.equal((await world.controller().verifyFleet()).activeBuild, A);
  await findsWork(world, [A]);

  const other = await createWorld();
  await drained(other);
  other.failStart.set(router, 6);
  await assert.rejects(other.controller().retire({ operationId: op2, build: A }), code('REVISION_NOT_READY'));
  other.time += 6 * 60_000;
  await second(other, router, () => other.controller().abandon());
  await findsWork(other, [A, B]);
  other.drain(A);
  const again = randomUUID();
  await second(other, router, () => other.controller().retire({ operationId: again, build: A }));
  assert.deepEqual((await other.fleet()).retired, [A]);
});
test('rollback names the runs that would wait, and acts only after they are acknowledged', async () => {
  const world = await createWorld();
  const backward = { workflowTypes: ['SearchRebuild'], activities: [{ queue: 'urm-search', name: 'listSearchDocuments', reason: 'removed' }] };
  await deploy(world, { contracts: world.contracts(A, B, backward) });
  world.runs.push(
    { workflowId: 'rebuild', type: 'SearchRebuild', build: B },
    { workflowId: 'publish', type: 'publishingWorkflow', build: B },
    { workflowId: 'old', type: 'publishingWorkflow', build: A }
  );
  await world.db.doc('durableJobOutbox/q').set({ state: 'pending', dispatch: { workflowType: 'SearchRebuild', workflowId: 'queued' } });
  const plan = await world.controller().planReturn(A);
  assert.deepEqual(plan.waiting.map((w) => w.workflowId), ['rebuild', 'publish', 'queued']);
  const args = { operationId: op2, to: A };
  await assert.rejects(world.controller().rollback(args), code('RUNS_WOULD_WAIT'));
  await assert.rejects(world.controller().rollback({ ...args, acknowledged: '0'.repeat(64) }), code('RUNS_WOULD_WAIT'));
  assert.deepEqual(world.routes(), all(B));
  await world.controller().rollback({ ...args, acknowledged: plan.digest });
  assert.deepEqual(world.routes(), all(A));
});
test('a workflow type can disappear only when nothing uses it', async () => {
  const setup = async () => {
    const world = await createWorld();
    return { world, contracts: world.contracts(A, B, undefined, ['SearchDocument']) };
  };
  const open = await setup();
  open.world.runs.push({ workflowId: 'search:1', type: 'SearchDocument', build: A });
  await assert.rejects(deploy(open.world, { contracts: open.contracts }), code('WORKFLOW_TYPE_IN_USE'));
  const accepted = await setup();
  await accepted.world.db.doc('durableJobOutbox/q').set({ state: 'pending', dispatch: { workflowType: 'SearchDocument', workflowId: 's' } });
  await assert.rejects(deploy(accepted.world, { contracts: accepted.contracts }), code('WORKFLOW_TYPE_IN_USE'));
  // It is checked again just before the first route moves.
  const late = await setup();
  await deploy(late.world, { contracts: late.contracts, stop: 'switchOver' });
  late.world.runs.push({ workflowId: 'search:2', type: 'SearchDocument', build: A });
  await assert.rejects(late.world.controller().switchOver(), code('WORKFLOW_TYPE_IN_USE'));
  assert.deepEqual(late.world.routes(), all(A));
});
test('a route change that arrives late, after a way back was requested, is still reversed', async () => {
  // The process dies with the request to move one role sent but not yet applied.
  const lost = async (role) => {
    for (let at = 1; ; at++) {
      const world = await createWorld();
      await deploy(world, { stop: 'switchOver' });
      Object.assign(world, { count: 0, crashAt: at });
      const e = await deploy(world).catch((x) => x);
      assert(e, 'the crash point was not found');
      if (!e.message.startsWith('CRASH before route urm-worker-' + role)) continue;
      world.crashAt = undefined;
      await world.db.doc(FLEET).update({ operation: { ...(await world.fleet()).operation, lease: null } });
      const d = world.deployments.get('urm-worker-' + role + '-production');
      world.onSleep = () => {
        if (d.current === A && !d.late) Object.assign(d, { late: true, current: B, token: 'late', modifier: 'request-handoff-' + op1 });
      };
      return { world, d };
    }
  };
  const back = async (world, moved) => {
    await world.controller().rollback({ operationId: op2, to: A });
    assert.deepEqual(world.routes(), all(A));
    assert.deepEqual((await world.fleet()).routed[B], moved);
  };
  // Email is the first role, so nothing seems to have moved yet.
  const first = await lost('email');
  await assert.rejects(first.world.controller().rollback({ operationId: op2, to: A }), code('NOTHING_MOVED'));
  await assert.rejects(first.world.controller().abandon(), code('WRONG_PHASE'));
  assert.equal(first.d.late, true);
  assert.equal(first.world.has(B), 6, 'nothing was removed');
  first.world.time += 6 * 60_000;
  await back(first.world, ['email']);
  const second = await lost('images');
  await back(second.world, ['email', 'images']);
  assert.equal(second.d.late, true);
});
test('a version without a drain period is retired only when the record and Temporal agree that it never had work', async () => {
  const setup = async () => {
    let world;
    // Email moved, the other roles never did.
    for (let at = 1; !world || world.routes().email !== B; at++) world = await stoppedSwitch(at, false);
    await world.controller().rollback({ operationId: op2, to: A });
    world.time += 60 * 60_000;
    world.drain(B);
    return world;
  };
  const media = (world) => world.deployments.get('urm-worker-media-production').versions.get(B);
  const refused = async (change, expected) => {
    const world = await setup();
    await change(world);
    const { eligible, reasons } = await world.controller().assess(B);
    assert.equal(eligible, false);
    assert.match(reasons.join('; '), expected);
    await assert.rejects(retire(world, B), code('BUILD_STILL_NEEDED'));
  };
  assert.deepEqual((await (await setup()).controller().assess(B)).reasons, []);
  const record = (routed) => (world) => world.db.doc(FLEET).update({ routed });
  await refused(record({ [A]: roles }), /media drainage status is unknown/);
  await refused(record({ [B]: ['email', 'media'] }), /media drainage status is unknown/);
  // Our record alone is not enough either: someone else sent it work.
  await refused((w) => (media(w).left = w.time - 1000), /media drainage status is unknown/);
  await refused((w) => Object.assign(media(w), { left: w.time - 1000, drainage: { status: 1 } }), /media is still draining/);
  await refused((w) => (media(w).status = 0), /media drainage status is unknown/);
  await refused((w) => (media(w).backlog = 1), /media still has queued work/);
  await refused((w) => w.runs.push({ workflowId: 'x', type: 'publishingWorkflow', build: B }), /run x .* is pinned/);
  await refused((w) => w.pollers.set('urm-media', [{ build: B, at: w.time }]), /media is still polling/);
});
test('a run that continued as new while the runs were read still keeps its build', async () => {
  const world = await createWorld();
  await drained(world);
  world.runs.push({ workflowId: 'coordinator', type: 'SermonAudioCoordinator', build: A, listedAs: 'old' });
  await assert.rejects(retire(world, A), (e) => e.code === 'BUILD_STILL_NEEDED' && /run coordinator .* is pinned/.test(e.message));
});
test('going back or forward during a repair says what happens to it, and needs an acknowledgement', async () => {
  const world = await createWorld();
  await deploy(world);
  const put = (path, data) => world.db.doc(path).set(data);
  const repair = async (id, build, job) => {
    world.runs.push({ workflowId: 'run-' + id, type: 'publishingWorkflow', build });
    await put('durableJobs/' + id, { workflowId: 'run-' + id, ...job });
  };
  const waiting = { state: 'cancel_requested', actions: ['resolve'], attention: { resolutionKind: 'critical_repair', certificateId: 'c1' } };
  await repair('waiting', B, waiting);
  // The job keeps offering the approval while the approved repair runs.
  await repair('running', B, waiting);
  // It moved in the middle: the new proof differs from the approved one.
  await repair('again', B, waiting);
  await put('durableJobCriticalRepairGrants/again', { certificateId: 'c0' });
  await repair('finished', B, { state: 'succeeded', actions: [] });
  await repair('plain', B, { state: 'running', actions: ['cancel'] });
  await repair('elsewhere', A, waiting);
  for (const id of ['running', 'finished']) await put('durableJobCriticalRepairGrants/' + id, { certificateId: 'c1' });
  await put('temporalPublishingCriticalRepairs/c1', { certificate: { operations: [{ kind: 'provider_read' }, { kind: 'acknowledged_projection', sessionId: 's1' }] } });
  await put('temporalPublishingAcknowledgedRepairCandidates/old', { sessionId: 's1', phase: 'ready', programCount: 7 });
  await put('temporalPublishingAcknowledgedRepairCandidates/p1', { sessionId: 's1', phase: 'ready', programCount: 363 });
  await put('temporalPublishingAcknowledgedProjectionProgress/s1', { candidateId: 'p1', programIndex: 40 });
  const plan = await world.controller().planReturn(A);
  assert.deepEqual(plan.waiting, []);
  assert.deepEqual(plan.repairs.map((r) => [r.jobId, r.state, r.writes]), [
    ['waiting', 'waiting for approval', { done: 40, total: 363 }],
    ['running', 'approved and running', { done: 40, total: 363 }],
    ['again', 'waiting for approval', { done: 40, total: 363 }],
  ]);
  assert.match(plan.repairs[1].effect, /lists locked.*second approval/);
  const back = (acknowledged) => world.controller().rollback({ operationId: op2, to: A, acknowledged });
  await assert.rejects(back(), (e) => e.code === 'RUNS_WOULD_WAIT' && /repair approved and running: run-running/.test(e.message));
  // Its progress does not change the answer, but an approval in between does.
  await put('temporalPublishingAcknowledgedProjectionProgress/s1', { candidateId: 'p1', programIndex: 41 });
  assert.equal((await world.controller().planReturn(A)).digest, plan.digest);
  await put('durableJobs/waiting', { workflowId: 'run-waiting', ...waiting });
  await put('durableJobCriticalRepairGrants/waiting', { certificateId: 'c1' });
  await assert.rejects(back(plan.digest), code('RUNS_WOULD_WAIT'));
  assert.deepEqual(world.routes(), all(B));
  await back((await world.controller().planReturn(A)).digest);
  assert.equal((await world.controller().status()).repairs.length, 4);
  // The same holds in the other direction.
  const forward = await world.controller().planReturn(B);
  assert.deepEqual(forward.repairs.map((r) => r.jobId), ['elsewhere']);
  await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: B }), code('RUNS_WOULD_WAIT'));
});
test('a run that is on its way to a build counts as a run of that build', async () => {
  const world = await createWorld();
  await deploy(world);
  world.runs.push({ workflowId: 'arriving', type: 'publishingWorkflow', role: 'orchestration', build: A, moving: B, activities: [] });
  world.runs.push({ workflowId: 'leaving', type: 'publishingWorkflow', role: 'orchestration', build: B, moving: A, activities: [] });
  assert.deepEqual((await world.controller().planReturn(A)).pinned.map((r) => r.workflowId), ['arriving']);
});
test('going forward again names work of a type that the newer build no longer has', async () => {
  const world = await createWorld();
  await deploy(world, { contracts: world.contracts(A, B, undefined, ['SearchDocument']) });
  await world.controller().rollback({ operationId: op2, to: A });
  world.runs.push({ workflowId: 'search:1', type: 'SearchDocument', build: A });
  await world.db.doc('durableJobOutbox/q').set({ state: 'pending', dispatch: { workflowType: 'SearchDocument', workflowId: 'queued' } });
  assert.deepEqual((await world.controller().planReturn(B)).waiting.map((w) => w.workflowId), ['search:1', 'queued']);
  await assert.rejects(world.controller().rollback({ operationId: randomUUID(), to: B }), code('RUNS_WOULD_WAIT'));
});
test('a rollback names every other difference that a run could carry back', async () => {
  const world = await createWorld();
  const changes = ['workflow:publishingWorkflow:changed:0123456789ab'];
  await deploy(world, { contracts: world.contracts(A, B, { workflowTypes: [], activities: [], messages: [], changes }) });
  assert.deepEqual((await world.controller().planReturn(A)).acknowledge, false, 'no run could carry it');
  world.runs.push({ workflowId: 'p', type: 'publishingWorkflow', build: B });
  const plan = await world.controller().planReturn(A);
  assert.deepEqual(plan.differences, changes);
  await assert.rejects(world.controller().rollback({ operationId: op2, to: A }), code('RUNS_WOULD_WAIT'));
  await world.controller().rollback({ operationId: op2, to: A, acknowledged: plan.digest });
});
test('nothing depends on the order in which Firestore returns the fields of a map', async () => {
  const flip = (v) => (Array.isArray(v) ? v.map(flip) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().reverse().map((k) => [k, flip(v[k])])) : v);
  const db = memoryFirestore();
  const get = db.docs.get.bind(db.docs);
  db.docs.get = (path) => flip(get(path));
  const world = await createWorld({ db });
  await deploy(world, { stop: 'register' });
  // As if it had stopped just before this phase was recorded.
  const fleet = await world.fleet();
  await db.doc(FLEET).set({ ...fleet, operation: { ...fleet.operation, phase: 'preparing' } });
  await deploy(world);
  await deployed(world);
  await canGoOn(world);
});

test('the first record includes every build that the router already watches', async () => {
  // As staging was left: the router is named after A, B is active, and both are served.
  const world = await createWorld();
  await deploy(world);
  const { fleet, generation } = { fleet: await world.fleet(), generation: await world.generation(B) };
  assert.deepEqual([fleet.activeBuild, fleet.draining], [B, [A]]);
  world.db.docs.delete(FLEET);
  world.db.docs.delete(generationPath(A));
  const router = world.services.get('urm-http-router-' + A.slice(0, 12)).template.containers[0];
  router.env = router.env.filter((e) => e.name !== 'REQUEST_DRAIN_BUILD');
  const only = [world.contracts(B, C)[0]];
  await assert.rejects(deploy(world, { id: op2, from: B, to: C, contracts: only }), code('WORKER_CONTRACT_REQUIRED'));
  await deploy(world, { id: op2, from: B, to: C, contracts: [...only, ...world.contracts(A, C)] });
  const next = await world.fleet();
  assert.deepEqual([next.activeBuild, next.draining], [C, [B, A]]);
  assert.deepEqual(await world.generation(B), generation);
  assert.equal((await world.generation(A)).adopted, true);
  // Going back to the start leaves the first router program. It cannot let a build go.
  const early = await createWorld();
  await deploy(early, { stop: 'prepare' });
  await early.controller().abandon().catch(async (e) => {
    assert.equal(e.code, 'LEASE_HELD');
    early.time += 6 * 60_000;
    await early.controller().abandon();
  });
  await early.db.doc(FLEET).update({ draining: [C] });
  await assert.rejects(retire(early, C), code('ROUTER_TOO_OLD'));
  // Both can now be retired like any other build.
  world.time += 60 * 60_000;
  world.drain(A);
  await retire(world, A);
  assert.deepEqual((await world.fleet()).draining, [B]);
});

test('a build that earlier tooling patched in one role is watched and retired, but work cannot return to it', async () => {
  const world = await createWorld();
  await deploy(world);
  world.db.docs.delete(FLEET);
  world.db.docs.delete(generationPath(A));
  const patched = imageOf(A).replace('/worker@', '/patched@');
  const service = (build) => world.services.get('urm-http-orchestration-' + build.slice(0, 12));
  const setImage = (build, image) => {
    const s = service(build);
    s.template.containers[0].image = world.revisions.get(s.latestReadyRevision).containers[0].image = image;
  };
  setImage(A, patched);
  const contracts = [...world.contracts(B, C), ...world.contracts(A, C)];
  await deploy(world, { id: op2, from: B, to: C, contracts });
  const adopted = await world.generation(A);
  assert.equal(Object.hasOwn(adopted, 'image'), false);
  assert.deepEqual(Object.fromEntries(roles.map((r) => [r, adopted.workers[r].image])), { ...Object.fromEntries(roles.map((r) => [r, imageOf(A)])), orchestration: patched });
  await world.controller().verifyFleet();
  // Each service is compared with its own recorded image.
  setImage(A, imageOf(A));
  await assert.rejects(world.controller().verifyFleet(), code('SERVICE_DRIFT'));
  setImage(A, patched);
  // A build made by this command has one image, whatever its record says about a role.
  setImage(C, patched);
  await assert.rejects(world.controller().verifyFleet(), code('SERVICE_DRIFT'));
  const made = world.db.docs.get(generationPath(C));
  const claimed = structuredClone(made);
  claimed.workers.orchestration.image = patched;
  world.db.docs.set(generationPath(C), claimed);
  await assert.rejects(world.controller().verifyFleet(), code('SERVICE_DRIFT'));
  world.db.docs.set(generationPath(C), made);
  setImage(C, imageOf(C));
  // Not back to the patched build, and nothing is written when that is asked for.
  const before = JSON.stringify([await world.fleet(), world.routes(), world.router()]);
  for (const ask of [(s) => s.planReturn(A), (s) => s.rollback({ operationId: randomUUID(), to: A })])
    await assert.rejects(ask(world.controller()), (e) => e.code === 'BUILD_HAS_MIXED_IMAGES' && e.message.includes(A));
  assert.equal(JSON.stringify([await world.fleet(), world.routes(), world.router()]), before);
  // Back to the build that was live before, and forward again, still works.
  for (const to of [B, C]) {
    world.time += 6 * 60_000;
    await world.controller().rollback({ operationId: randomUUID(), to });
    assert.deepEqual(world.routes(), all(to));
    await world.controller().verifyFleet();
  }
  world.time += 60 * 60_000;
  world.drain(A);
  await retire(world, A);
  assert.equal(world.has(A), 0);
  // A record that exists already must agree with each service.
  const again = await createWorld();
  await deploy(again);
  again.db.docs.delete(FLEET);
  const s = again.services.get('urm-http-orchestration-' + A.slice(0, 12));
  again.revisions.get(s.latestReadyRevision).containers[0].image = patched;
  await assert.rejects(deploy(again, { id: op2, from: B, to: C, contracts }), code('BUILD_NOT_SERVING'));
});
test('a live build with mixed images cannot start a succession, because nothing could return to it', async () => {
  const world = await createWorld();
  const s = world.services.get('urm-http-media-' + A.slice(0, 12));
  world.revisions.get(s.latestReadyRevision).containers[0].image = imageOf(C);
  await assert.rejects(begin(world), code('BUILD_HAS_MIXED_IMAGES'));
  assert.equal(await world.fleet(), undefined);
});
test('the fleet record keeps the fields that the search deployment check reads', async () => {
  // scripts/temporal-sermon-trigger-worker.mjs refuses every functions:core deploy
  // when one of these changes. Change that file in the same release.
  const shape = async (world, activeBuild, draining, operation) => {
    const fleet = await world.fleet();
    assert.strictEqual(fleet.schemaVersion, 1);
    assert.strictEqual(fleet.projectId, 'urm-app');
    assert.strictEqual(fleet.releaseId, releaseId);
    assert.strictEqual(fleet.activeBuild, activeBuild);
    assert.deepStrictEqual(fleet.draining, draining);
    assert.deepStrictEqual(fleet.operation && [fleet.operation.kind, fleet.operation.phase, fleet.operation.from, fleet.operation.to], operation);
    if (!operation) assert(!('operation' in fleet));
  };
  const world = await createWorld();
  await deploy(world, { stop: 'prepare' });
  await shape(world, A, [], ['deploy', 'preparing', A, B]);
  world.time += 6 * 60_000;
  await deploy(world, { stop: 'switchOver' });
  await shape(world, A, [], ['deploy', 'ready', A, B]);
  // A process that stopped in the middle leaves the record as it is.
  const stop = async (after, run) => {
    world.time += 6 * 60_000;
    world.crashAt = world.count + after;
    await assert.rejects(run(world.controller()), /CRASH/);
    world.crashAt = undefined;
    world.time += 6 * 60_000;
  };
  await stop(16, (s) => s.switchOver());
  await shape(world, A, [], ['deploy', 'switching', A, B]);
  await stop(6, (s) => s.rollback({ operationId: op2, to: A }));
  await shape(world, A, [], ['return', 'returning', B, A]);
  await world.controller().rollback({ operationId: op2, to: A });
  await shape(world, A, [B], undefined);
  await world.controller().rollback({ operationId: randomUUID(), to: B });
  await shape(world, B, [A], undefined);
  world.time += 60 * 60_000;
  world.drain(A);
  const id = randomUUID();
  await stop(3, (s) => s.retire({ operationId: id, build: A }));
  await shape(world, B, [A], ['retire', 'unwatching', A, B]);
  await world.controller().retire({ operationId: id, build: A });
  await shape(world, B, [], undefined);

  const given = await createWorld();
  await deploy(given, { stop: 'register' });
  given.time += 6 * 60_000;
  given.crashAt = given.count + 4;
  await assert.rejects(given.controller().abandon(), /CRASH/);
  given.crashAt = undefined;
  await shape(given, A, [], ['deploy', 'abandoning', A, B]);
  given.time += 6 * 60_000;
  await given.controller().abandon();
  await shape(given, A, [], undefined);
});
