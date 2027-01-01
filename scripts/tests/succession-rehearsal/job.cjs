// Reproduces the stuck production publish with the code that ran it: a real
// admission, two acknowledged changes of one list that were never written here,
// a second list whose usage index kept a leftover edge, and a run in review.
const { randomUUID } = require('node:crypto');
const publishing = 'functions/src/temporal/publishing/';
const LEFTOVER = 'remote-overflow';

function setup(tree) {
  process.env.TASK_ORCHESTRATOR_PUBLISHING = 'temporal';
  process.env.SUBSPLASH_EMAIL = 'synthetic@example.test';
  process.env.SUBSPLASH_PASSWORD = 'synthetic-local-secret';
  const admin = tree.functions('@upperroom/shared/firebase/firebaseAdmin').default;
  return { admin, db: admin.firestore(), projectId: admin.app().options.projectId };
}
exports.setup = setup;

exports.people = async (tree) => {
  const { admin } = setup(tree);
  const people = { publisher: 'publisher-' + randomUUID(), admin: 'admin-' + randomUUID() };
  for (const [role, uid] of Object.entries(people)) {
    await admin.auth().createUser({ uid });
    await admin.auth().setCustomUserClaims(uid, { role });
  }
  return people;
};

/** @param changes acknowledged changes of the first list: two reproduce the fault. */
exports.stuckPublish = async (tree, people, { changes }) => {
  const { db, projectId } = setup(tree);
  const guard = tree.source(publishing + 'providerMutationGuard.ts');
  const lists = tree.source(publishing + 'listDestinationAuthority.ts');
  const { prepareAcknowledgedProjectionPlan } = tree.source(publishing + 'criticalAcknowledgedRepair.ts');
  const { submitServerDurableJob } = tree.source('functions/src/temporal/bridge.ts');
  const usage = tree.functions('@upperroom/orchestration/provider-usage');
  const nonce = randomUUID();
  const sermonId = 'sermon-' + nonce,
    mediaId = 'media-' + nonce,
    listIds = ['a-' + nonce, 'b-' + nonce];
  const leftover = LEFTOVER + '-' + nonce;
  const canonical = {
    ['sermons/' + sermonId]: {
      id: sermonId, title: 'Sermon', subtitle: '', description: '', speakers: [], topics: [], images: [], dateMillis: 1_700_000_000_000,
      editedAtMillis: 1000, durationSeconds: 3, uploaderId: people.publisher, subsplashId: mediaId,
      status: { audioStatus: 'PROCESSED', subsplash: 'UPLOADED', soundCloud: 'NOT_UPLOADED' },
    },
    ...Object.fromEntries(listIds.map((id) => ['lists/' + id, { id, name: id, title: 'Before', subsplashId: 'remote-' + id, count: 0 }])),
    // The index keeps this edge after the field is gone, as in production.
    ['lists/' + listIds[1]]: { id: listIds[1], name: listIds[1], title: 'Before', subsplashId: 'remote-' + listIds[1], count: 0, moreSermonsRef: leftover },
  };
  await db.runTransaction(async (tx) => {
    const indexed = await usage.prepareProviderUsageChanges(
      tx, db, Object.entries(canonical).map(([canonicalPath, after]) => ({ projectId, canonicalPath, before: undefined, after }))
    );
    for (const [path, data] of Object.entries(canonical)) tx.create(db.doc(path), data);
    indexed();
  });
  const { FieldValue } = tree.functions('firebase-admin/firestore');
  await db.doc('lists/' + listIds[1]).update({ moreSermonsRef: FieldValue.delete() });

  const receipt = await submitServerDurableJob({
    actorUid: people.publisher, requestId: 'publish-' + nonce, kind: 'sermon.publish', entity: { type: 'sermon', id: sermonId },
    payload: { destinations: { listIds, soundcloud: false } },
  });
  const ref = { projectId, jobId: receipt.jobId };
  const [intent, job] = (await db.getAll(db.doc('durableJobIntents/' + ref.jobId), db.doc('durableJobs/' + ref.jobId))).map((d) => d.data());
  await db.runTransaction((tx) => lists.chooseListDestinationFormat(tx, db, ref, { listIds, generation: intent.generation, mediaId }));
  let sends = 0;
  const sessions = [];
  const fence = async () => {};
  for (const [i, id] of listIds.entries()) {
    const operation = lists.listDestinationOperation(ref, id);
    const session = await guard.acquireProviderMutationSession({
      db, scope: { ...ref, operation }, assertCurrentInTransaction: fence,
      resources: [{ provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'list', resourceId: 'remote-' + id }],
      prepareAdmission: (tx, existing) => lists.prepareListDestinationSlot(tx, db, ref, operation, existing),
    });
    sessions.push(session.id);
    const target = session.resources[0];
    const payloads = i === 0 && changes === 2 ? [{ title: 'Between', subtitle: 'Kept' }, { title: 'After' }] : [{ title: 'After', subtitle: 'Kept' }];
    for (const [n, payload] of payloads.entries()) {
      const step = 'list-patch-' + n;
      await db.runTransaction(async (tx) => {
        const plan = await prepareAcknowledgedProjectionPlan(tx, session, {
          requests: [{ step, method: 'PATCH', target, payload, fingerprint: guard.providerMutationFingerprint(['PATCH', { target, body: payload }]) }],
          writes: [{ path: 'lists/' + id, expectedFields: { subsplashId: target.resourceId }, patch: { ...payload, ...(i === 1 ? { moreSermonsRef: leftover } : {}) } }],
          verifications: [{ ...target, expectedProviderFields: payload }],
          uiStepIds: ['lists'],
          completesActivity: false,
        });
        plan.commit();
      });
      await guard.executeProviderMutationOnce({
        session, step, method: 'PATCH', payload: { target, body: payload }, executionId: 'original', assertCurrentInTransaction: fence,
        send: async () => (sends++, { completion: 'acknowledged', result: { id: target.resourceId, ...payload } }),
      });
    }
  }
  // The original process stopped here. The job is waiting for an administrator.
  const outbox = (await db.collection('durableJobOutbox').get()).docs.filter((d) => JSON.stringify(d.data()).includes(ref.jobId));
  for (const d of outbox) await d.ref.update({ state: 'dispatched', leaseExpiresAt: 0 });
  await db.doc('durableJobCriticalSections/' + ref.jobId).set({
    ...ref, generation: intent.generation, workflowId: job.workflowId, reasonCode: 'PUBLISHING_ASSOCIATION_CRITICAL',
  });
  await db.doc('durableJobs/' + ref.jobId).update({
    state: 'needs_attention', actions: [], revision: job.revision + 1, steps: [{ id: 'lists', label: 'lists', state: 'waiting', attempt: 1 }],
    attention: { kind: 'remote_drift', message: 'Synthetic' },
  });
  return { ref, workflowId: job.workflowId, listIds, sessions, sends: () => sends, leftover };
};

exports.approve = async (tree, people, ref) => {
  const { db } = setup(tree);
  const { commandServerDurableJob } = tree.source('functions/src/temporal/admission.ts');
  const job = (await db.doc('durableJobs/' + ref.jobId).get()).data();
  return commandServerDurableJob(people.admin, {
    action: 'resolve', jobId: ref.jobId, requestId: 'review-' + randomUUID(), expectedRevision: job.revision,
    resolution: {
      decision: 'continue_critical_repair', certificateId: job.attention.certificateId,
      evidenceReference: 'Local rehearsal', reason: 'Original changes were acknowledged',
    },
  });
};
