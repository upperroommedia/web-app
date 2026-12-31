const { test } = require('node:test');
const assert = require('node:assert/strict');
const { roles } = require('./router.cjs');
test('one service owns the ordinary audio workflow and activities', () => {
  assert.deepEqual(roles('audio.process', 'urm-media'), ['media']);
  assert.deepEqual(roles('audio.process', 'urm-orchestration'), ['orchestration', 'media']);
});
test('search, images and email can start in parallel with their workflow', () => {
  assert.deepEqual(roles('bundle.regenerate', 'urm-orchestration'), ['orchestration']);
  assert.deepEqual(roles('search.sync', 'urm-orchestration'), ['orchestration', 'search']);
  assert.deepEqual(roles('image.ingest', 'urm-orchestration'), ['orchestration', 'images']);
  assert.deepEqual(roles('email.deliver', 'urm-orchestration'), ['orchestration', 'email', 'controls']);
  assert.deepEqual(roles('sermon.publish', 'urm-orchestration'), ['orchestration', 'controls']);
});
test('unknown queues cannot select an arbitrary service', () => {
  assert.deepEqual(roles('audio.process', 'https://example.invalid'), []);
  assert.deepEqual(roles('sermon.publish', 'urm-media'), []);
});
test('release templates preserve boundaries and reject cross-project substitutions', () => {
  const { worker, router } = require('./resources.cjs');
  const sha = '1'.repeat(40),
    project = 'urm-app-staging',
    release = '00000000-0000-4000-a000-000000000001';
  const image = 'us-central1-docker.pkg.dev/urm-app-staging/urm-temporal/worker@sha256:' + '2'.repeat(64);
  const account = 'worker@urm-app-staging.iam.gserviceaccount.com';
  const binding = {
    projectId: project,
    region: 'us-central1',
    namespace: project + '.qwejt',
    role: 'orchestration',
    taskQueue: 'urm-orchestration',
    buildId: sha,
    image,
    runnerServiceAccount: account,
  };
  const env = Object.entries({
    TEMPORAL_BUILD_ID: sha,
    TEMPORAL_TASK_QUEUES: binding.taskQueue,
    TEMPORAL_WORKER_IMAGE: image,
    STAGING_PROVIDER_MODE: 'sandbox',
    FIREBASE_PROJECT_ID: project,
  }).map(([name, value]) => ({ name, value }));
  const plan = {
    binding,
    body: {
      template: {
        serviceAccount: account,
        volumes: [{ name: 'temporal-api', secret: { secret: 'TEMPORAL_WORKER_API_KEY' } }],
        containers: [{ image, name: 'worker', env, resources: {}, volumeMounts: [{ name: 'temporal-api' }] }],
      },
    },
  };
  const { body } = worker(plan, release);
  assert.equal(body.template.scaling.minInstanceCount, 0);
  assert.equal(body.scaling.minInstanceCount, 0);
  assert.equal(body.template.containers[0].resources.cpuIdle, true);
  assert.equal(body.template.containers[0].env.at(-1).value, 'false');
  const targets = Object.fromEntries(
    ['orchestration', 'media', 'email', 'images', 'controls', 'search'].map((role) => [
      role,
      'https://urm-http-' + role + '-' + sha.slice(0, 12) + '-qa-uc.a.run.app',
    ])
  );
  const dispatch = { runnerServiceAccount: account, schedulerServiceAccount: account, eventServiceAccount: account };
  const r = router([plan], dispatch, targets);
  assert.equal(r.body.scaling.minInstanceCount, 0);
  assert.equal(r.trigger.eventFilters[2].value, 'google.cloud.firestore.document.v1.created');
  assert.equal(r.uploadTrigger.eventFilters[0].value, 'durableUploadSessions/*');
  assert.equal(r.trigger.eventFilters[0].value, 'durableJobOutbox/*');
  assert.throws(() => router([plan], dispatch, { ...targets, media: 'https://other.invalid' }));
  assert.throws(() => worker({ ...plan, binding: { ...binding, projectId: 'urm-app' } }, release));
  assert.throws(() => worker({ ...plan, binding: { ...binding, taskQueue: 'urm-media' } }, release));
});
test('coalesces bursts by role and never forwards credentials to an unbound target', () => {
  const { wakeTask } = require('./router.cjs');
  const build = 'a'.repeat(40),
    account = 'td-r-' + 'b'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const uri = 'https://urm-http-media-aaaaaaaaaaaa-qa-uc.a.run.app';
  const make = (t) => wakeTask('media', uri, build, account, t).task;
  assert.equal(make(0).name, make(4999).name);
  assert.notEqual(make(4999).name, make(5000).name);
  assert.equal(make(0).httpRequest.oidcToken.audience, uri);
  assert.throws(() => wakeTask('search', uri, build, account, 0));
  assert.throws(() => wakeTask('media', uri, build, account.replace('-staging', ''), 0));
});

test('only a fresh accepted file creates a speculative media wake', () => {
  const { earlyFile } = require('./router.cjs');
  const j = {
    kind: { stringValue: 'upload.create' },
    state: { stringValue: 'awaiting_source' },
    createdAt: { integerValue: '2000' },
    result: {
      mapValue: { fields: { sourceUpload: { mapValue: { fields: { storagePath: { stringValue: 'uploads/id' } } } } } },
    },
  };
  assert(earlyFile(j, 2500));
  assert(!earlyFile({ ...j, result: undefined }, 2500));
  assert(!earlyFile({ ...j, state: { stringValue: 'cancelled' } }, 2500));
  assert(!earlyFile(j, 32000));
});
test('Moses has a fixed authenticated route and independent recovery for both queue types', () => {
  const { wakeTask, mosesBacklog } = require('./router.cjs');
  const { permitted } = require('./moses-wake.cjs');
  const account = 'td-r-' + 'a'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const aud = 'https://yt-moses-staging.upperroommedia.org/internal/staging-youtube';
  const p = { aud, iss: 'https://accounts.google.com', email: account, email_verified: true };
  assert(permitted(p, account));
  assert(!permitted({ ...p, email_verified: false }, account));
  assert(!permitted({ ...p, aud: 'other' }, account));
  assert(!permitted({ ...p, email: 'another' }, account));
  assert.deepEqual(roles('audio.process', 'urm-moses-youtube'), ['moses']);
  assert.deepEqual(roles('search.sync', 'urm-moses-youtube'), []);
  assert.throws(() => wakeTask('moses', aud + '/redirect', 'a'.repeat(40), account, 5000));
  assert.equal(wakeTask('moses', aud, 'a'.repeat(40), account, 5000).task.httpRequest.url, aud + '/wake');
  for (const [a, b] of [
    [0, 0],
    [1, 0],
    [0, 1],
  ]) {
    const row = (n) => ({ stats: { approximateBacklogCount: n } });
    assert.equal(mosesBacklog({ versionsInfo: { '': { typesInfo: { 1: row(a), 2: row(b) } } } }), !!(a + b));
  }
  assert.throws(() => mosesBacklog({}));
});
test('long-poll handoffs wake only pending work and do not wake the desktop', async () => {
  const { observe, pendingRoles } = require('./router.cjs');
  const activity = (name) => ({
    eventId: 12,
    activityTaskScheduledEventAttributes: { activityId: 'a', taskQueue: { name } },
  });
  const schedule = { workflowTaskScheduledEventAttributes: {} };
  assert.deepEqual(
    pendingRoles([activity('urm-moses-youtube'), schedule, { workflowTaskStartedEventAttributes: {} }]),
    []
  );
  assert.deepEqual(
    pendingRoles([activity('urm-controls'), { activityTaskStartedEventAttributes: { scheduledEventId: 12 } }]),
    []
  );
  const pages = [[schedule], [activity('urm-controls')], [], [schedule], []];
  let time = 0;
  const work = [];
  const connection = {
    withDeadline: (_, fn) => fn(),
    workflowService: {
      getWorkflowExecutionHistory: async (req) => {
        assert(req.waitNewEvent);
        time += 15000;
        const events = pages.shift();
        return { history: { events }, nextPageToken: pages.length ? [1] : [] };
      },
      describeWorkflowExecution: async () => ({
        pendingActivities: [{ activityId: 'a', state: 1, scheduledTime: { seconds: 42 } }],
      }),
    },
  };
  await observe(
    connection,
    'fixture',
    async (roles) => work.push(roles),
    () => time
  );
  assert.deepEqual(work, [['orchestration'], ['controls'], ['controls'], ['orchestration']]);
});
test('observer stops after two empty polls without waking future retries or running activities', async () => {
  const { observe } = require('./router.cjs');
  let calls = 0;
  const scheduled = { activityTaskScheduledEventAttributes: { taskQueue: { name: 'urm-search' }, activityId: 'a' } };
  const connection = {
    withDeadline: (_, fn) => fn(),
    workflowService: {
      getWorkflowExecutionHistory: async () => ({
        history: { events: calls++ ? [] : [scheduled] },
        nextPageToken: [1],
      }),
      describeWorkflowExecution: async () => ({
        pendingActivities: [
          { activityId: 'a', state: 1, nextAttemptScheduleTime: { seconds: 100 } },
          { activityId: 'a', state: 2, scheduledTime: { seconds: 0 } },
        ],
      }),
    },
  };
  const sends = [];
  await observe(
    connection,
    'fixture',
    async (roles) => sends.push(roles),
    () => 1
  );
  assert.equal(calls, 3);
  assert.deepEqual(sends, [['search']]);
});
test('watch task uses only the pinned router, an opaque job ID and a deterministic name', () => {
  const { followTask } = require('./router.cjs'),
    build = 'a'.repeat(40),
    account = 'td-r-' + '1'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const make = (id) =>
    followTask(id, { orchestration: 'https://urm-http-orchestration-aaaaaaaaaaaa-qa-uc.a.run.app' }, build, account)
      .task;
  const t = make('job-123');
  assert.deepEqual(t, make('job-123'));
  assert(!t.name.includes('job-123'));
  assert.equal(t.httpRequest.url, 'https://urm-http-router-aaaaaaaaaaaa-qa-uc.a.run.app/follow');
  for (const bad of [null, undefined, '../other', 'x?y', 'x%2fy', 'a#b']) assert.throws(() => make(bad));
});
test('observers cannot starve the wake queue or fan out over a search batch', () => {
  const { needsObservation, followTask } = require('./router.cjs');
  assert.equal(needsObservation('search.sync', 'urm-orchestration'), false);
  assert.equal(needsObservation('search.backfill', 'urm-orchestration'), true);
  assert.equal(needsObservation('audio.process', 'urm-moses-youtube'), false);
  assert.equal(needsObservation('sermon.delete', 'urm-orchestration'), true);
  const request = followTask(
    'job-abc',
    { orchestration: 'https://urm-http-orchestration-aaaaaaaaaaaa-qa-uc.a.run.app' },
    'a'.repeat(40),
    'td-r-' + '1'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com'
  );
  assert.match(request.parent, /queues\/urm-follow-/);
  assert(request.task.name.startsWith(request.parent + '/'));
});
test('a late first pickup and a retry beyond two quiet polls keep the history cursor alive', async () => {
  const { observe } = require('./router.cjs');
  let time = 0,
    calls = 0;
  const sends = [];
  const connection = {
    withDeadline: (deadline, fn) => fn(deadline),
    workflowService: {
      getWorkflowExecutionHistory: async (req) => {
        calls++;
        if (calls === 1)
          return {
            history: {
              events: [{ activityTaskScheduledEventAttributes: { activityId: 'a', taskQueue: { name: 'urm-email' } } }],
            },
            nextPageToken: [9],
          };
        assert.deepEqual(req.nextPageToken, calls === 6 ? [10] : [9]);
        if (calls === 2) {
          time = 10000;
          throw Object.assign(Error(), { code: 4 });
        }
        if (calls === 3) {
          time = 20000;
          return { nextPageToken: [9] };
        }
        if (calls === 4) {
          time = 26100;
          throw Object.assign(Error(), { code: 4 });
        }
        if (calls === 5)
          return { history: { events: [{ workflowTaskScheduledEventAttributes: {} }] }, nextPageToken: [10] };
        return {};
      },
      describeWorkflowExecution: async () => ({
        pendingActivities: [{ activityId: 'a', state: 1, attempt: 2, scheduledTime: { seconds: 26 } }],
      }),
    },
  };
  await observe(
    connection,
    'test',
    async (roles) => sends.push([time, ...roles]),
    () => time
  );
  assert.deepEqual(sends, [
    [0, 'email'],
    [26100, 'email'],
    [26100, 'orchestration'],
  ]);
});

test('a retained route uses its own deduplication key and same-project OIDC audience', () => {
  const { routedWakeTask } = require('./router.cjs');
  const from = '1'.repeat(40),
    to = '2'.repeat(40);
  const uri = 'https://urm-http-media-111111111111-abc-uc.a.run.app';
  const args = ['media', uri, from, 'td-r-' + 'a'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com', 10000];
  const old = routedWakeTask(...args, from),
    next = routedWakeTask(...args, to);
  assert.equal(old.parent, next.parent);
  assert.notEqual(old.task.name, next.task.name);
  const expected = uri.replace(from.slice(0, 12), to.slice(0, 12));
  assert.equal(next.task.httpRequest.url, expected + '/wake');
  assert.equal(next.task.httpRequest.oidcToken.audience, expected);
  assert.throws(() => routedWakeTask(...args, 'bad'));
});
test('staging recovery checks coalesce without suppressing later checks or carrying job data', () => {
  const { checkTask } = require('./router.cjs');
  const targets = { orchestration: 'https://urm-http-orchestration-aaaaaaaaaaaa-qa-uc.a.run.app' };
  const check = (t) =>
    checkTask(targets, 'a'.repeat(40), 'td-r-' + 'a'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com', t).task;
  assert.deepEqual(check(20001), check(29999));
  assert.notEqual(check(30001).name, check(29999).name);
  assert.equal(check(29999).scheduleTime, new Date(30000).toISOString());
  assert.equal(check(29999).httpRequest.headers, undefined);
  assert.equal(check(29999).httpRequest.url, check(29999).httpRequest.oidcToken.audience + '/reconcile');
});
test('committed timers defer checks only for quiet reviews with complete evidence', async () => {
  const { reviewDeadline, nextCheck } = require('./router.cjs');
  const timer = {
    eventTime: { seconds: 10, nanos: 100 },
    timerStartedEventAttributes: { timerId: '1', startToFireTimeout: { seconds: 3600 } },
  };
  const activity = { eventId: 3, activityTaskScheduledEventAttributes: {} };
  const end = { activityTaskCompletedEventAttributes: { scheduledEventId: 3 } };
  assert.equal(reviewDeadline([timer], 1000), 3612001);
  assert.equal(reviewDeadline([activity, end, timer], 1000), 3612001);
  for (const events of [
    [activity, timer],
    [timer, { workflowExecutionSignaledEventAttributes: {} }],
    [],
    [timer, { timerCanceledEventAttributes: { timerId: '1' } }],
  ])
    assert.equal(reviewDeadline(events, 1000), 31000);
  const run = { execution: {}, type: { name: 'publishingWorkflow' } };
  const check = (executions, partial = false) =>
    nextCheck(
      {
        withDeadline: (_, fn) => fn(),
        workflowService: {
          listWorkflowExecutions: () => ({ executions }),
          getWorkflowExecutionHistory: () => ({ history: { events: [timer] }, nextPageToken: partial ? [1] : [] }),
        },
      },
      1000
    );
  assert.equal(await check([]), undefined);
  assert.equal(await check([run]), 3612001);
  assert.equal(await check([run], true), 31000);
  assert.equal(await check([run, { type: { name: 'SearchDocument' } }]), 31000);
});
test('dispatch recovery follows the live lease or retry, not a stale written event', () => {
  const { dispatchDeadline, dueQueries } = require('./router.cjs');
  const pending = { state: { stringValue: 'pending' }, nextAttemptAt: { integerValue: '62000' } };
  const claimed = { state: { stringValue: 'dispatching' }, leaseExpiresAt: { integerValue: '89000' } };
  for (const queue of ['durableJobOutbox', 'durableJobCommands']) {
    assert.equal(dispatchDeadline(queue, pending, 1000), 63000);
    assert.equal(dispatchDeadline(queue, claimed, 1000), 90000);
    assert.equal(dispatchDeadline(queue, claimed, 92000), 102000);
    assert.equal(dispatchDeadline(queue, undefined, 1000), undefined);
    assert.equal(dispatchDeadline(queue, { state: { stringValue: 'acknowledged' } }, 1000), undefined);
  }
  assert.throws(() => dispatchDeadline('other', pending, 1000));
  const queries = dueQueries(56000);
  assert.equal(queries.length, 6);
  assert(queries.every((q) => q.limit === 1 && q.select.fields[0].fieldPath === '__name__'));
  for (const q of queries.slice(0, 4)) {
    const [state, deadline] = q.where.compositeFilter.filters.map((f) => f.fieldFilter);
    assert.equal(deadline.field.fieldPath, state.value.stringValue === 'pending' ? 'nextAttemptAt' : 'leaseExpiresAt');
    assert.equal(deadline.value.integerValue, '56000');
    assert.equal(deadline.op, 'LESS_THAN_OR_EQUAL');
  }
  for (const q of queries.slice(4)) assert.equal(dispatchDeadline(q.from[0].collectionId, pending, 1000), 6000);
});

test('search saturation cannot consume another role’s wake queue or change an authenticated target', () => {
  const { routedWakeTask } = require('./router.cjs');
  const { stagingWakeQueues } = require('./resources.cjs');
  const build = '1'.repeat(40),
    account = 'td-r-' + 'a'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com';
  const queues = stagingWakeQueues(build);
  const parents = new Set();
  for (const role of ['orchestration', 'controls', 'media', 'images', 'email', 'search', 'moses']) {
    const uri =
      role === 'moses'
        ? 'https://yt-moses-staging.upperroommedia.org/internal/staging-youtube'
        : 'https://urm-http-' + role + '-111111111111-abc-uc.a.run.app';
    const { parent, task } = routedWakeTask(role, uri, build, account, 12000, build);
    const queue = queues.find((q) => q.name + '/tasks' === parent);
    assert.ok(queue && queue.rateLimits.maxConcurrentDispatches < 16);
    assert.ok(task.name.startsWith(parent + '/' + role + '-'));
    assert.equal(task.httpRequest.oidcToken.audience, uri);
    parents.add(parent);
  }
  assert.equal(parents.size, 7);
});
test('a dispatched resolution wakes a sleeping cancellation with a fresh, deduplicated observer', () => {
  const { commandWake, followTask } = require('./router.cjs');
  const str = (stringValue) => ({ stringValue });
  const common = { projectId: str('urm-app-staging'), jobId: str('job-123'), workflowId: str('publish-1') };
  const command = { ...common, state: str('dispatched'), acknowledgedAt: { integerValue: '123' } };
  const job = { ...common, state: str('cancel_requested'), kind: str('sermon.publish') };
  const outbox = { ...common, dispatch: { mapValue: { fields: { taskQueue: str('urm-orchestration') } } } };
  const plan = commandWake(command, job, outbox, 'command1');
  assert.deepEqual(plan.work, ['orchestration', 'controls']);
  assert.equal(plan.followId, 'job-123');
  const observe = (delivery) =>
    followTask(
      plan.followId,
      { orchestration: 'https://urm-http-orchestration-aaaaaaaaaaaa-qa-uc.a.run.app' },
      'a'.repeat(40),
      'td-r-' + '1'.repeat(20) + '@urm-app-staging.iam.gserviceaccount.com',
      delivery
    ).task;
  assert.notEqual(observe().name, observe(plan.delivery).name);
  assert.deepEqual(observe(plan.delivery), observe(commandWake(command, job, outbox, 'command1').delivery));
  assert.notEqual(observe(plan.delivery).name, observe(commandWake(command, job, outbox, 'command2').delivery).name);
  assert.equal(commandWake({ ...command, state: str('pending') }, job, outbox, 'c'), undefined);
  for (const patch of [
    { state: str('cancelled') },
    { projectId: str('urm-app') },
    { workflowId: str('new') },
    { jobId: str('different') },
  ])
    assert.equal(commandWake(command, { ...job, ...patch }, outbox, 'c'), undefined);
  assert.equal(commandWake(command, job, undefined, 'c'), undefined);
});
test('a retained router lists the builds it may wake and fails closed on an ambiguous list', () => {
  const { workerBuilds } = require('./router.cjs');
  const [first, second, third] = ['1', '2', '3'].map((c) => c.repeat(40));
  const plain = (env) => JSON.parse(JSON.stringify(workerBuilds(env)));
  assert.deepEqual(plain({ REQUEST_BUILD: first }), { active: first, builds: [first] });
  // The original build stays covered until its retirement is explicit.
  assert.deepEqual(plain({ REQUEST_BUILD: first, REQUEST_ACTIVE_BUILD: second }), {
    active: second,
    builds: [second, first],
  });
  assert.deepEqual(plain({ REQUEST_BUILD: first, REQUEST_ACTIVE_BUILD: second, REQUEST_DRAIN_BUILD: first }), {
    active: second,
    builds: [second, first],
  });
  const later = { REQUEST_BUILD: first, REQUEST_ACTIVE_BUILD: third, REQUEST_ROUTER_BUILD_RETIRED: 'true' };
  assert.deepEqual(plain({ ...later, REQUEST_DRAIN_BUILD: second }), { active: third, builds: [third, second] });
  for (const env of [
    { ...later, REQUEST_DRAIN_BUILD: first },
    { ...later, REQUEST_ACTIVE_BUILD: '' },
    { ...later, REQUEST_DRAIN_BUILD: third },
    { REQUEST_BUILD: first, REQUEST_ACTIVE_BUILD: 'latest' },
    { REQUEST_BUILD: first, REQUEST_DRAIN_BUILD: second + ', ' + third },
  ])
    assert.throws(() => workerBuilds(env));
});
test('a pinned run wakes its own coordinator while its activities follow the current version', () => {
  const { observedWakes } = require('./router.cjs');
  const [active, drain] = ['2'.repeat(40), '1'.repeat(40)];
  const plan = (pinned, work = ['orchestration', 'controls']) => observedWakes(work, active, [active, drain], pinned);
  assert.deepEqual(plan(drain), [
    { build: active, work: ['controls'] },
    { build: drain, work: ['orchestration'] },
  ]);
  assert.deepEqual(plan(active), [{ build: active, work: ['orchestration', 'controls'] }]);
  assert.deepEqual(plan(drain, ['controls']), [{ build: active, work: ['controls'] }]);
  // A missing or unlisted pin never selects an unlisted service.
  for (const unknown of [undefined, '9'.repeat(40)])
    assert.deepEqual(plan(unknown), [
      { build: active, work: ['orchestration', 'controls'] },
      { build: drain, work: ['orchestration'] },
    ]);
});
test('production can wake a later build through its original queues and identity', () => {
  const path = require.resolve('./router.cjs');
  const cached = require.cache[path];
  const before = process.env.REQUEST_PROJECT;
  process.env.REQUEST_PROJECT = 'urm-app';
  delete require.cache[path];
  try {
    const { routedWakeTask } = require(path);
    const from = '1'.repeat(40),
      to = '2'.repeat(40);
    const uri = 'https://urm-http-controls-111111111111-yshbijirxq-uc.a.run.app';
    const args = ['controls', uri, from, 'td-r-ed7bb1ad1f94e673533c@urm-app.iam.gserviceaccount.com', 10000];
    const old = routedWakeTask(...args, from),
      next = routedWakeTask(...args, to);
    assert.equal(next.parent, 'projects/urm-app/locations/us-central1/queues/urm-wake-controls-111111111111/tasks');
    assert.equal(next.parent, old.parent);
    assert.notEqual(next.task.name, old.task.name);
    assert.equal(next.task.httpRequest.url, uri.replace('111111111111', '222222222222') + '/wake');
    assert.throws(() => routedWakeTask(...args, 'latest'));
  } finally {
    delete require.cache[path];
    if (cached) require.cache[path] = cached;
    if (before === undefined) delete process.env.REQUEST_PROJECT;
    else process.env.REQUEST_PROJECT = before;
  }
});
