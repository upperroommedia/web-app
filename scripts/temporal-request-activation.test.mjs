import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import test from 'node:test';
import { activateRevision, verifyClassicHosting } from './temporal-request-activation.mjs';
import { pulseRequestBootstrap, bootstrapRequestId, BUNDLE_TYPES } from './temporal-bootstrap-bundles.mjs';
const digest = (v) => createHash('sha256').update(v).digest('hex');
function harness() {
  const name = 'projects/urm-app/locations/us-central1/services/service',
    revision = name + '/revisions/old';
  const pin = { uid: 'uid', etag: 'original', revision, revisionUid: 'oldUid', name, iamEtag: 'iam' };
  const template = {
    scaling: { maxInstanceCount: 1 },
    serviceAccount: 'media',
    containers: [{ image: 'pin', env: [{ name: 'REQUEST_ENABLED', value: 'true' }], resources: { cpuIdle: true } }],
  };
  const plan = { id: 'service', template };
  const service = {
    uid: pin.uid,
    etag: pin.etag,
    name,
    generation: '1',
    observedGeneration: '1',
    terminalCondition: { state: 'CONDITION_SUCCEEDED' },
    latestReadyRevision: revision,
    latestCreatedRevision: revision,
    trafficStatuses: [{ revision: 'old', percent: 100 }],
    template,
  };
  const journal = new Map();
  const tracker = { writes: 0, lose: true };
  const api = async (url, method, body, guard) => {
    if (method === 'PATCH') {
      await guard();
      assert.equal(body.etag, pin.etag);
      tracker.writes++;
      service.etag = 'new';
      service.latestCreatedRevision = service.latestReadyRevision = name + '/revisions/' + body.template.revision;
      service.trafficStatuses[0].revision = body.template.revision;
      if (tracker.lose) throw Error('lost response');
      return { done: true };
    }
    if (url.endsWith(':getIamPolicy')) return { etag: pin.iamEtag, bindings: [] };
    if (url.endsWith(revision)) return { uid: 'oldUid' };
    if (url.endsWith(name)) return structuredClone(service);
    if (url.endsWith(service.latestReadyRevision))
      return { ...template, name: service.latestReadyRevision, uid: 'newUid' };
    assert.fail('unexpected request');
  };
  return {
    service,
    journal,
    tracker,
    op: {
      pin,
      plan,
      operationId: randomUUID(),
      mutate: true,
      api,
      guard: async () => {},
      read: (key) => journal.get(key),
      save: (key, value) => {
        assert(!journal.has(key));
        journal.set(key, value);
      },
    },
  };
}
test('a lost Cloud Run acknowledgement resumes by observing the one journaled target', async () => {
  const { op, tracker, service, journal } = harness();
  await assert.rejects(activateRevision(op), /lost response/);
  const receipt = await activateRevision(op);
  assert.equal(receipt.revisionUid, 'newUid');
  assert.equal(tracker.writes, 1);
  assert.deepEqual(await activateRevision({ ...op, mutate: false }), receipt);
  service.scaling = { minInstanceCount: 1 };
  await assert.rejects(activateRevision(op));
  service.scaling = {};
  journal.clear();
  await assert.rejects(activateRevision(op), /unjournaled/);
});
test('authority loss before send and conflicting revision never repeat a write', async () => {
  const { op, tracker, journal } = harness();
  const guard = async () => {
    if (journal.size) throw Error('lease revoked');
  };
  await assert.rejects(activateRevision({ ...op, guard }), /revoked/);
  await assert.rejects(activateRevision(op), /Ambiguous/);
  assert.equal(tracker.writes, 0);
});
test('classic rollout verifies the live pinned HTML on both hosts and detects a concurrent replacement', async () => {
  const version = 'sites/urm-app/versions/123',
    commit = 'a'.repeat(40);
  const live = { name: 'sites/urm-app/releases/1', version: { name: version, status: 'FINALIZED' }, type: 'DEPLOY' };
  let count = 0;
  const op = {
    config: { projectId: 'urm-app', uiCommit: commit },
    receipt: { commit, version, indexSHA256: digest('app') },
    requireDomain: true,
    api: async (url) =>
      url.includes('/customDomains/')
        ? { ownershipState: 'OWNERSHIP_ACTIVE', hostState: 'HOST_ACTIVE', cert: { state: 'CERT_ACTIVE' } }
        : { releases: [live] },
    request: async () => {
      count++;
      return new Response('app');
    },
  };
  assert.equal((await verifyClassicHosting(op)).uiBuild, version);
  assert.equal(count, 8);
  const operationId = randomUUID();
  live.type = 'ROLLBACK';
  live.message = 'Controlled release ' + operationId;
  const restore = { ...op, operationId, expectedRelease: live.name };
  await assert.rejects(verifyClassicHosting(op));
  await assert.rejects(verifyClassicHosting({ ...restore, operationId: randomUUID() }));
  await assert.rejects(verifyClassicHosting({ ...restore, expectedRelease: 'sites/urm-app/releases/2' }));
  assert.equal((await verifyClassicHosting(restore)).uiBuild, version);
  live.type = 'DEPLOY';
  await assert.rejects(verifyClassicHosting({ ...op, request: async () => new Response('old') }));
  await assert.rejects(
    verifyClassicHosting({
      ...op,
      request: async () => {
        live.name = 'sites/urm-app/releases/other';
        return new Response('app');
      },
    })
  );
});
test('only the two pinned services receive bounded pulses for six deterministic jobs', async () => {
  const releaseId = randomUUID(),
    projectId = 'urm-app';
  const ids = BUNDLE_TYPES.map(
    (t) =>
      'job-' +
      digest(JSON.stringify([projectId, 'system:firebase-event', bootstrapRequestId(releaseId, t)])).slice(0, 48)
  );
  const platform = {
    firebaseProjectId: projectId,
    workerHosting: 'cloud-run-request-services',
    releaseId,
    workerBuildId: 'a'.repeat(40),
    workers: ['orchestration', 'controls'].map((role) => ({
      role,
      uri: 'https://urm-http-' + role + '-aaaaaaaaaaaa-yshbijirxq-uc.a.run.app',
    })),
  };
  const sent = [];
  const send = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    sent.push(url);
    return { status: 204 };
  };
  const run = (values) => pulseRequestBootstrap(platform, { projectId, releaseId }, values, () => 'local', send);
  await run(ids);
  assert.equal(sent.length, 2);
  const attempts = { controls: 0, orchestration: 0 };
  await pulseRequestBootstrap(platform, { projectId, releaseId }, ids, () => 'local', async url => {
    const role = url.includes('controls') ? 'controls' : 'orchestration';
    attempts[role]++;
    return { status: role === 'orchestration' && attempts[role] === 1 ? 503 : 204 };
  });
  assert.deepEqual(attempts, { controls: 1, orchestration: 2 });
  let forbidden = 0;
  await assert.rejects(pulseRequestBootstrap(platform, { projectId, releaseId }, ids, () => 'local', async () => {
    forbidden++;
    return { status: 403 };
  }), /WAKE_FAILED/);
  assert.equal(forbidden, 2);
  await assert.rejects(run(ids.slice(1)), /JOB_ID/);
  platform.workers[0].uri = 'https://example.invalid';
  await assert.rejects(run(ids), /URI/);
  assert.equal(sent.length, 2);
});

test('Hosting activation and maintenance rollback reconcile lost replies without repeating publication', async () => {
  const { publishClassic } = await import('./temporal-request-activation.mjs');
  const config = { projectId: 'urm-app', uiCommit: 'a'.repeat(40) };
  const version = (id) => 'sites/urm-app/versions/' + id;
  let current = { version: { name: version('legacy') }, name: 'sites/urm-app/releases/0' };
  let writes = 0;
  for (const [from, target] of [
    ['legacy', 'vite'],
    ['vite', 'maintenance'],
    ['maintenance', 'vite'],
  ]) {
    let journal;
    const input = {
      config,
      operationId: randomUUID(),
      from: version(from),
      to: { version: version(target), indexSHA256: digest(target), commit: config.uiCommit },
      read: () => journal,
      save: (v) => {
        assert(!journal);
        journal = v;
      },
      guard: async () => {},
      request: async () => new Response(target),
      api: async (url, method, body, guard) => {
        if (method !== 'POST') return { releases: [current] };
        await guard();
        const next = new URL(url).searchParams.get('versionName');
        current = {
          name: 'sites/urm-app/releases/' + ++writes,
          type: 'DEPLOY',
          version: { name: next, status: 'FINALIZED' },
          message: body.message,
        };
        throw Error('lost reply');
      },
    };
    await assert.rejects(publishClassic(input), /lost reply/);
    assert.equal((await publishClassic(input)).uiBuild, version(target));
  }
  assert.equal(writes, 3);
});
