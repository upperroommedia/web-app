'use strict';
const assert = require('node:assert/strict');
const project = process.env.REQUEST_PROJECT ?? 'urm-app-staging';
assert(['urm-app-staging', 'urm-app'].includes(project));
const production = project === 'urm-app';
const source = '//firestore.googleapis.com/projects/' + project + '/databases/(default)';
const moses = production
  ? 'https://moses-guest.upperroommedia.org/internal/production-youtube'
  : 'https://yt-moses-staging.upperroommedia.org/internal/staging-youtube';
function earlyFile(job, now) {
  const age = now - Number(job.createdAt?.integerValue ?? job.createdAt?.doubleValue);
  return (
    job.kind?.stringValue === 'upload.create' &&
    job.state?.stringValue === 'awaiting_source' &&
    !!job.result?.mapValue?.fields?.sourceUpload?.mapValue?.fields?.storagePath?.stringValue &&
    age >= -5000 &&
    age < 30000
  );
}
function roles(kind, queue) {
  if (queue === 'urm-moses-youtube' && kind === 'audio.process') return ['moses'];
  if (queue === 'urm-media' && ['audio.process', 'youtube.authRecovery'].includes(kind)) return ['media'];
  if (queue !== 'urm-orchestration') return [];
  const family = kind.split('.')[0];
  const target = new Map([
    ['bundle', []],
    ['search', ['search']],
    ['image', ['images']],
    ['email', ['email', 'controls']],
    ['audio', ['media']],
    ['invite', ['controls', 'email']],
    ['youtube', ['media', 'controls']],
  ]);
  return ['orchestration', ...(target.get(family) || ['controls'])];
}
async function metadata(path) {
  const result = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/' + path,
    { headers: { 'Metadata-Flavor': 'Google' }, redirect: 'error', signal: AbortSignal.timeout(4000) }
  );
  assert(result.ok && result.headers.get('metadata-flavor') === 'Google');
  return result.text();
}
async function readDoc(collection, id, token) {
  assert(['durableJobs', 'durableJobOutbox'].includes(collection) || Object.hasOwn(dispatchQueues, collection));
  if (typeof id !== 'string' || !/^[A-Za-z0-9_.:-]{1,256}$/.test(id) || id === '.' || id === '..')
    throw Error('Invalid document ID');
  const r = await fetch(
    'https://firestore.googleapis.com/v1/projects/' +
      project +
      '/databases/(default)/documents/' +
      collection +
      '/' +
      encodeURIComponent(id),
    { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(5000) }
  );
  if (r.status === 404) return;
  assert(r.ok);
  return (await r.json()).fields;
}
async function handle(h, targets) {
  assert(h['ce-source'] === source && h['ce-type'] === 'google.cloud.firestore.document.v1.created');
  const match = /^documents\/(durableJobOutbox|durableUploadSessions)\/([a-zA-Z0-9_-]{1,200})$/.exec(h['ce-subject']);
  assert(match);
  const id = match[2];
  const token = JSON.parse(await metadata('token')).access_token;
  const read = (collection) => readDoc(collection, id, token);
  if (match[1] === 'durableUploadSessions') {
    const job = await read('durableJobs');
    if (job && job.projectId?.stringValue === project && job.jobId?.stringValue === id && earlyFile(job, Date.now())) {
      console.log(JSON.stringify({ stage: 'file-accepted' }));
      await wake(['media'], targets);
    }
    return;
  }
  const [job, outbox] = await Promise.all([read('durableJobs'), read('durableJobOutbox')]);
  if (!job || !outbox || !['queued', 'running', 'retrying'].includes(job.state.stringValue)) return;
  for (const doc of [job, outbox]) assert(doc.projectId.stringValue === project && doc.jobId.stringValue === id);
  const queue = outbox.dispatch.mapValue.fields.taskQueue.stringValue;
  const work = roles(job.kind.stringValue, queue);
  await Promise.all([
    wake(work, targets, needsObservation(job.kind.stringValue, queue) ? id : undefined),
    ...(work.length ? [scheduleCheck(targets, Date.now() + 20000)] : []),
  ]);
}
// One named request per role per five-second burst. The task only wakes
// a poller. No provider operation or workflow input is carried in the task.
function wakeTask(role, uri, buildId, account, now) {
  assert(/^[a-f0-9]{40}$/.test(buildId));
  assert(['orchestration', 'controls', 'images', 'media', 'search', 'email', 'moses'].includes(role));
  assert(
    production
      ? account === 'td-r-ed7bb1ad1f94e673533c@urm-app.iam.gserviceaccount.com'
      : /^td-r-[a-f0-9]{20}@urm-app-staging[.]iam[.]gserviceaccount[.]com$/.test(account)
  );
  const suffix = buildId.slice(0, 12);
  if (role === 'moses') assert.equal(uri, moses);
  else assert(new RegExp('^https://urm-http-' + role + '-' + suffix + '-[a-z0-9-]+[.]a[.]run[.]app$').test(uri));
  const parent = 'projects/' + project + '/locations/us-central1/queues/urm-wake-' + suffix + '/tasks';
  const name = parent + '/' + role + '-' + Math.floor(now / 5000);
  return {
    parent,
    task: {
      name,
      dispatchDeadline: '1800s',
      httpRequest: {
        httpMethod: 'POST',
        url: uri + '/wake',
        oidcToken: { serviceAccountEmail: account, audience: uri },
      },
    },
  };
}
// Long-running HTTP wakes can fill every slot or trigger queue-wide backoff.
// Isolate roles, but keep queue ownership on the router build across rollovers.
// followTask uses wakeTask directly and keeps its independent observer queue.
function routedWakeTask(role, uri, routerBuild, account, now, workerBuild) {
  const request = wakeTask(role, uri, routerBuild, account, now);
  const parent = request.parent.replace('/queues/urm-wake-', '/queues/urm-wake-' + role + '-');
  request.task.name = request.task.name.replace(request.parent, parent);
  request.parent = parent;
  if (!workerBuild || workerBuild === routerBuild || role === 'moses') return request;
  assert(/^[a-f0-9]{40}$/.test(workerBuild));
  const routed = uri.replace('-' + routerBuild.slice(0, 12) + '-', '-' + workerBuild.slice(0, 12) + '-');
  assert.notEqual(routed, uri);
  const target = wakeTask(role, routed, workerBuild, account, now);
  request.task.httpRequest = target.task.httpRequest;
  request.task.name += '-' + workerBuild.slice(0, 12);
  return request;
}
// The router keeps the name and queues of the build it was created with. Later
// builds are pinned in its own revision: one takes new work, the others only
// finish theirs. An event can never add a build to this list.
function workerBuilds(env = process.env) {
  const active = env.REQUEST_ACTIVE_BUILD || env.REQUEST_BUILD;
  const builds = [active, ...(env.REQUEST_DRAIN_BUILD || '').split(',').filter(Boolean)];
  // Keep checking the original build until the release controller retires it.
  const retired = env.REQUEST_ROUTER_BUILD_RETIRED === 'true';
  if (retired) assert(!builds.includes(env.REQUEST_BUILD));
  else if (!builds.includes(env.REQUEST_BUILD)) builds.push(env.REQUEST_BUILD);
  assert(builds.every((id) => /^[a-f0-9]{40}$/.test(id)) && new Set(builds).size === builds.length);
  return { active, builds };
}
// Temporal sends an activity to the current version of its own deployment, but
// a workflow task only to the version its run is pinned to. Wake that build.
// An unknown pin wakes every listed build rather than guessing one.
function observedWakes(work, active, builds, pinned) {
  const known = builds.includes(pinned);
  return builds
    .map((build) => ({
      build,
      work: work.filter((role) => (role === 'orchestration' ? !known || build === pinned : build === active)),
    }))
    .filter((w) => w.work.length);
}
async function pinnedBuild(connection, workflowId) {
  const { workflowExecutionInfo: info } = await connection.withDeadline(Date.now() + 5000, () =>
    connection.workflowService.describeWorkflowExecution({
      namespace: project + '.qwejt',
      execution: { workflowId },
    })
  );
  return info?.versioningInfo?.deploymentVersion?.buildId;
}
async function wake(work, targets, followId, workerBuild = process.env.REQUEST_ACTIVE_BUILD, delivery) {
  if (!work.length) return;
  const [token, account] = await Promise.all([metadata('token'), metadata('email')]);
  const access = JSON.parse(token).access_token;
  const results = await Promise.allSettled(
    [...work, ...(followId ? ['follow'] : [])].map(async (role) => {
      const { parent, task } =
        role === 'follow'
          ? followTask(followId, targets, process.env.REQUEST_BUILD, account.trim(), delivery)
          : routedWakeTask(
              role,
              role === 'moses' ? moses : targets[role],
              process.env.REQUEST_BUILD,
              account.trim(),
              Date.now(),
              workerBuild
            );
      const r = await fetch('https://cloudtasks.googleapis.com/v2/' + parent, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + access, 'Content-Type': 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({ task }),
      });
      console.log(JSON.stringify({ stage: 'enqueue', role, status: r.status }));
      await r.body?.cancel();
      assert(r.ok || r.status === 409);
    })
  );
  if (results.some((r) => r.status === 'rejected')) throw Error('Wake failed');
}
// No work is dispatched by this path. Read only version-specific backlog,
// including due retries, timers and signals that produce no Firestore event.
function mosesBacklog(q) {
  const rows = q.versionsInfo?.['']?.typesInfo;
  assert(rows?.[1]?.stats && rows?.[2]?.stats);
  return [1, 2].some((k) => Number(rows[k].stats.approximateBacklogCount) > 0);
}
// Scheduling a remote activity and returning to the coordinator can both occur
// after the original worker request drained. Observe committed Temporal events,
// never issue workflow commands or use activity input as a destination.
function pendingRoles(events) {
  const pending = new Map();
  for (const e of events) {
    if (e.workflowTaskScheduledEventAttributes) pending.set('workflow', 'orchestration');
    if (e.workflowTaskStartedEventAttributes) pending.delete('workflow');
    const a = e.activityTaskScheduledEventAttributes;
    if (a) {
      const role = a.taskQueue?.name?.replace(/^urm-/, '');
      if (
        a.taskQueue?.name === 'urm-' + role &&
        ['controls', 'images', 'search', 'email', 'media', 'orchestration'].includes(role)
      )
        pending.set(String(e.eventId), role);
    }
    for (const name of ['Started', 'Completed', 'Failed', 'TimedOut', 'Canceled']) {
      const attr = e['activityTask' + name + 'EventAttributes'];
      if (attr) pending.delete(String(attr.scheduledEventId));
    }
  }
  return [...new Set(pending.values())];
}
// Document syncs use persistent, signalled workflows shared by many outbox records.
// Never replay one shared history per indexed document. A rebuild is a single workflow, so it is followed.
function needsObservation(kind, queue) {
  return queue === 'urm-orchestration' && kind !== 'search.sync' && roles(kind, queue).length > 1;
}
function followTask(id, targets, buildId, account, delivery) {
  assert(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id));
  const { parent: wakeParent, task } = wakeTask('orchestration', targets.orchestration, buildId, account, 0);
  const parent = wakeParent.replace('/queues/urm-wake-', '/queues/urm-follow-');
  const uri = targets.orchestration.replace('https://urm-http-orchestration-', 'https://urm-http-router-');
  const key = require('node:crypto')
    .createHash('sha256')
    .update(delivery ? JSON.stringify([id, delivery]) : id)
    .digest('hex');
  task.name = parent + '/follow-' + key;
  task.dispatchDeadline = '240s';
  task.httpRequest = {
    httpMethod: 'POST',
    url: uri + '/follow',
    oidcToken: { serviceAccountEmail: account, audience: uri },
    headers: { 'X-Job-Id': id },
  };
  return { parent, task };
}
async function observe(connection, workflowId, send, now = Date.now) {
  const started = now(),
    expires = started + 180000;
  let token,
    empty = 0,
    pollMs = 30000;
  const sent = new Map(),
    scheduled = new Map();
  for (let i = 0; i < 250 && now() < expires; i++) {
    let page;
    try {
      page = await connection.withDeadline(Math.min(expires, now() + pollMs), () =>
        connection.workflowService.getWorkflowExecutionHistory({
          namespace: project + '.qwejt',
          execution: { workflowId },
          nextPageToken: token,
          maximumPageSize: 128,
          waitNewEvent: true,
        })
      );
    } catch (e) {
      if (!token && e.code === 5 && now() - started < 15000) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        continue;
      }
      if (e.code === 4 && now() >= expires) return;
      // A deadline on an established cursor is a quiet poll, not lost history.
      // Keep the cursor so events racing cancellation are read on the next pass.
      if (e.code !== 4 || !token?.length) throw e;
      page = { nextPageToken: token };
    }
    const events = page.history?.events ?? [];
    token = page.nextPageToken;
    if (!token?.length) return;
    for (const e of events) {
      const a = e.activityTaskScheduledEventAttributes;
      if (a && a.activityId) scheduled.set(a.activityId, pendingRoles([e])[0]);
    }
    if (!events.length) {
      // Intermediate retry attempts need not appear in workflow history.
      // Check only outstanding scheduled activities after a quiet long poll.
      let nearRetry = false;
      pollMs = 30000;
      if (scheduled.size) {
        const state = await connection.withDeadline(now() + 5000, () =>
          connection.workflowService.describeWorkflowExecution({
            namespace: project + '.qwejt',
            execution: { workflowId },
          })
        );
        const due = new Set();
        for (const a of state.pendingActivities ?? []) {
          const role = scheduled.get(a.activityId);
          const when = a.nextAttemptScheduleTime ?? a.scheduledTime;
          if (!role || a.state !== 1 || !when) continue;
          const remaining = Number(when.seconds) * 1000 + Number(when.nanos ?? 0) / 1e6 - now();
          // A cold first pickup can consume most of two normal history polls.
          // Do not abandon a retry due just after that window or wake it early.
          if (remaining > 30000 || !Number.isFinite(remaining)) continue;
          nearRetry = true;
          pollMs = Math.min(pollMs, remaining > 0 ? Math.max(500, Math.ceil(remaining) + 100) : 10000);
          if (remaining <= 0 && now() - (sent.get(role) ?? -Infinity) >= 10000) due.add(role);
        }
        if (due.size) {
          await send([...due]);
          for (const role of due) sent.set(role, now());
        }
      }
      if (nearRetry) empty = 0;
      else if (++empty >= 2) return;
      continue;
    }
    empty = 0;
    pollMs = events.some((e) => e.activityTaskScheduledEventAttributes) ? 10000 : 30000;
    const time = now();
    const work = pendingRoles(events).filter((role) => time - (sent.get(role) ?? -Infinity) >= 8000);
    if (work.length) {
      await send(work);
      for (const role of work) sent.set(role, time);
    }
  }
}
async function follow(id, targets) {
  assert(typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id));
  let workflowId;
  if (!production && /^worker-wake-[a-f0-9]{32}$/.test(id)) workflowId = id;
  else {
    const access = JSON.parse(await metadata('token')).access_token;
    const job = await readDoc('durableJobs', id, access);
    if (!job || !observableStates.has(job.state?.stringValue)) return;
    assert(job.projectId.stringValue === project && job.jobId.stringValue === id);
    if (job.kind.stringValue === 'search.sync') return;
    workflowId = job.workflowId.stringValue;
    assert(workflowId && workflowId.length <= 1024);
  }
  const connection = await connect();
  try {
    const { active, builds } = workerBuilds();
    await observe(connection, workflowId, async (roles) => {
      if (builds.length === 1) return wake(roles, targets);
      const pinned = await pinnedBuild(connection, workflowId).catch(() => undefined);
      const plan = observedWakes(roles, active, builds, pinned);
      await Promise.all(plan.map((w) => wake(w.work, targets, undefined, w.build)));
    });
  } finally {
    await connection.close();
  }
}

async function connect() {
  const sdk = require('node:module').createRequire('/workspace/apps/temporal-worker/package.json');
  const { Connection } = sdk('@temporalio/client');
  const namespace = project + '.qwejt',
    buildId = process.env.REQUEST_BUILD;
  assert(/^[a-f0-9]{40}$/.test(buildId));
  const connection = await Connection.connect({
    address: 'us-central1.gcp.api.temporal.io:7233',
    tls: true,
    apiKey: require('node:fs').readFileSync('/run/temporal-cloud/api-key', 'utf8').trim(),
    metadata: { 'temporal-namespace': namespace },
  });
  return connection;
}
// One check per time bucket, shared across uploads. A task never starts a
// workflow. Only the authoritative versioned backlog can wake a worker here.
function checkTask(targets, buildId, account, due) {
  assert(Number.isSafeInteger(due) && due > 0);
  const request = followTask('reconcile', targets, buildId, account);
  const seconds = Math.ceil(due / 10000) * 10;
  request.task.name = request.parent + '/backlog-' + seconds;
  request.task.scheduleTime = new Date(seconds * 1000).toISOString();
  request.task.httpRequest.url = request.task.httpRequest.oidcToken.audience + '/reconcile';
  delete request.task.httpRequest.headers;
  return request;
}
// Eventarc still delivers the primary dispatch. Re-read current state because
// write events can arrive late or out of order. Only a deadline goes into Tasks.
const dispatchQueues = {
  durableJobOutbox: 'outbox',
  durableJobCommands: 'commands',
  ...(production
    ? {}
    : { temporalSandboxListCommitReviewRequests: 'review', temporalSandboxListPartialStopPending: 'settlement' }),
};
function dispatchDeadline(collection, fields, now) {
  assert(Object.hasOwn(dispatchQueues, collection));
  const state = fields?.state?.stringValue;
  if (state !== 'pending' && state !== 'dispatching') return;
  if (collection.startsWith('temporal')) return state === 'pending' ? now + 5000 : undefined;
  const deadline = fields[state === 'pending' ? 'nextAttemptAt' : 'leaseExpiresAt'];
  const due = Number(deadline?.integerValue ?? deadline?.doubleValue ?? 0);
  assert(Number.isSafeInteger(due));
  return Math.max(now + 10000, Math.min(now + 86400000, due + 1000));
}
const observableStates = new Set(['queued', 'running', 'retrying', 'cancel_requested', 'needs_attention']);
// A signal resumes an existing execution. No new outbox document is
// created, and the original observer task name may still be reserved.
function commandWake(command, job, outbox, commandId) {
  if (command?.state?.stringValue !== 'dispatched' || !observableStates.has(job?.state?.stringValue)) return;
  const id = command.jobId?.stringValue;
  if (!id || !job.workflowId?.stringValue || command.workflowId?.stringValue !== job.workflowId.stringValue) return;
  if (![command, job, outbox].every((d) => d?.projectId?.stringValue === project && d.jobId?.stringValue === id))
    return;
  const queue = outbox.dispatch?.mapValue?.fields?.taskQueue?.stringValue;
  const kind = job.kind?.stringValue;
  if (!kind || !queue) return;
  const work = roles(kind, queue);
  if (!work.length) return;
  return {
    work,
    followId: needsObservation(kind, queue) ? id : undefined,
    delivery: commandId + ':' + (command.acknowledgedAt?.integerValue ?? command.acknowledgedAt?.doubleValue ?? ''),
  };
}

async function watchDispatch(headers, targets) {
  assert(headers['ce-source'] === source && headers['ce-type'] === 'google.cloud.firestore.document.v1.written');
  const match = /^documents\/([A-Za-z]+)\/([A-Za-z0-9_.:-]{1,256})$/.exec(headers['ce-subject']);
  assert(match && Object.hasOwn(dispatchQueues, match[1]));
  const token = JSON.parse(await metadata('token')).access_token;
  const fields = await readDoc(match[1], match[2], token);
  if (match[1] === 'durableJobCommands' && fields?.state?.stringValue === 'dispatched') {
    const id = fields.jobId?.stringValue;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) return;
    const [job, outbox] = await Promise.all(['durableJobs', 'durableJobOutbox'].map((c) => readDoc(c, id, token)));
    const plan = commandWake(fields, job, outbox, match[2]);
    if (plan) {
      // The signalled run may be pinned to a build that takes no new work.
      const { active, builds } = workerBuilds();
      const pinned = plan.work.filter((role) => ['orchestration', 'media'].includes(role));
      await Promise.all([
        wake(plan.work, targets, plan.followId, active, plan.delivery),
        ...builds.filter((id) => id !== active).map((id) => wake(pinned, targets, undefined, id)),
        scheduleCheck(targets, Date.now() + 20000),
      ]);
    }
    return;
  }
  const due = dispatchDeadline(match[1], fields, Date.now());
  if (due) await scheduleCheck(targets, due, true);
}
function dueQueries(now) {
  return Object.keys(dispatchQueues).flatMap((collectionId) => {
    const pending = { fieldFilter: { field: { fieldPath: 'state' }, op: 'EQUAL', value: { stringValue: 'pending' } } };
    const base = { from: [{ collectionId }], select: { fields: [{ fieldPath: '__name__' }] }, limit: 1 };
    if (collectionId.startsWith('temporal')) return [{ ...base, where: pending }];
    return ['pending', 'dispatching'].map((state) => ({
      ...base,
      where: {
        compositeFilter: {
          op: 'AND',
          filters: [
            { fieldFilter: { field: { fieldPath: 'state' }, op: 'EQUAL', value: { stringValue: state } } },
            {
              fieldFilter: {
                field: { fieldPath: state === 'pending' ? 'nextAttemptAt' : 'leaseExpiresAt' },
                op: 'LESS_THAN_OR_EQUAL',
                value: { integerValue: String(now) },
              },
            },
          ],
        },
      },
    }));
  });
}
// The production dispatcher is named for the immutable release build. Its
// service account is stable across releases. Never accept a target from an event.
function dispatchJob(account, buildId) {
  let suffix;
  if (production) {
    assert.equal(account, 'td-r-ed7bb1ad1f94e673533c@urm-app.iam.gserviceaccount.com');
    assert(/^[a-f0-9]{40}$/.test(buildId));
    suffix = buildId.slice(0, 20);
  } else {
    suffix = /^td-r-([a-f0-9]{20})@urm-app-staging[.]iam[.]gserviceaccount[.]com$/.exec(account)?.[1];
    assert(suffix);
  }
  return 'projects/' + project + '/locations/us-central1/jobs/urm-dispatch-reconcile-' + suffix;
}
async function recoverDispatch(targets) {
  const token = JSON.parse(await metadata('token')).access_token;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  const checks = await Promise.all(
    dueQueries(Date.now()).map(async (structuredQuery) => {
      const response = await fetch(
        'https://firestore.googleapis.com/v1/projects/' + project + '/databases/(default)/documents:runQuery',
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ structuredQuery }),
          redirect: 'error',
          signal: AbortSignal.timeout(7000),
        }
      );
      assert(response.ok);
      const rows = await response.json();
      assert(Array.isArray(rows) && rows.length && rows.every((row) => !row.error && (row.readTime || row.document)));
      return rows.some((row) => row.document);
    })
  );
  console.log(JSON.stringify({ stage: 'dispatch-deadline', due: checks.some(Boolean) }));
  if (!checks.some(Boolean)) return;
  // Run the original authenticated job, retaining the dispatcher's caller
  // validation, admission gates and lease ownership. No synthetic events.
  const account = (await metadata('email')).trim();
  const response = await fetch(
    'https://cloudscheduler.googleapis.com/v1/' + dispatchJob(account, process.env.REQUEST_BUILD) + ':run',
    {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    }
  );
  await response.body?.cancel();
  assert(response.ok);
  // A pass is bounded. Check again for overflow or an interrupted pass.
  await scheduleCheck(targets, Date.now() + 60000, true);
  await scheduleCheck(targets, Date.now() + 20000);
}

async function scheduleCheck(targets, due, dispatch = false) {
  const [token, account] = await Promise.all([metadata('token'), metadata('email')]);
  const { parent, task } = checkTask(targets, process.env.REQUEST_BUILD, account.trim(), due);
  if (dispatch) {
    task.name = task.name.replace('/backlog-', '/dispatch-');
    task.httpRequest.url = task.httpRequest.oidcToken.audience + '/dispatch-due';
  }
  const r = await fetch('https://cloudtasks.googleapis.com/v2/' + parent, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + JSON.parse(token).access_token, 'Content-Type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(6000),
    body: JSON.stringify({ task }),
  });
  await r.body?.cancel();
  assert(r.ok || r.status === 409);
  console.log(
    JSON.stringify({ stage: dispatch ? 'dispatch-check' : 'recovery-check', due: task.scheduleTime, status: r.status })
  );
}
// A review may sleep for hours. Only defer if its whole history proves
// a single timer is the sole outstanding work. Signals and new outbox
// documents can still request an immediate wake independently.
function reviewDeadline(events, now) {
  const timers = new Map(),
    activities = new Set();
  for (const e of events) {
    const t = e.timerStartedEventAttributes;
    if (t)
      timers.set(
        t.timerId,
        (Number(e.eventTime?.seconds) + Number(t.startToFireTimeout?.seconds)) * 1000 +
          Math.ceil((Number(e.eventTime?.nanos ?? 0) + Number(t.startToFireTimeout?.nanos ?? 0)) / 1e6)
      );
    const done = e.timerCanceledEventAttributes ?? e.timerFiredEventAttributes;
    if (done) timers.delete(done.timerId);
    if (e.activityTaskScheduledEventAttributes) activities.add(String(e.eventId));
    const end =
      e.activityTaskCompletedEventAttributes ??
      e.activityTaskTimedOutEventAttributes ??
      e.activityTaskFailedEventAttributes ??
      e.activityTaskCanceledEventAttributes;
    if (end) activities.delete(String(end.scheduledEventId));
  }
  const next = [...timers.values()][0];
  if (
    !events.at(-1)?.timerStartedEventAttributes ||
    timers.size !== 1 ||
    activities.size ||
    !Number.isSafeInteger(next) ||
    next <= now + 30000
  )
    return now + 30000;
  return Math.min(next + 2000, now + 86400000);
}
async function nextCheck(connection, now) {
  const namespace = project + '.qwejt';
  const rpc = (fn) => connection.withDeadline(Date.now() + 6000, () => fn(connection.workflowService));
  const page = await rpc((s) =>
    s.listWorkflowExecutions({ namespace, query: "ExecutionStatus = 'Running'", pageSize: 16 })
  );
  const runs = page.executions ?? [];
  if (page.nextPageToken?.length || runs.some((w) => w.type?.name !== 'publishingWorkflow')) return now + 30000;
  if (!runs.length) return;
  const times = await Promise.all(
    runs.map(async (w) => {
      // Cap the read per tick. Never interpret a partial history as idle.
      const result = await rpc((s) =>
        s.getWorkflowExecutionHistory({ namespace, execution: w.execution, maximumPageSize: 256 })
      );
      if (result.nextPageToken?.length) return now + 30000;
      return reviewDeadline(result.history?.events ?? [], now);
    })
  );
  return Math.min(...times);
}
async function continueChecks(targets, hasBacklog) {
  if (hasBacklog) return scheduleCheck(targets, Date.now() + 30000);
  const connection = await connect();
  try {
    const due = await nextCheck(connection, Date.now());
    if (due) await scheduleCheck(targets, due);
  } finally {
    await connection.close();
  }
}
async function reconcile(targets, buildId, includeMoses) {
  const namespace = project + '.qwejt';
  const connection = await connect();
  const work = [];
  let failed = false;
  try {
    const reports = await Promise.allSettled(
      [...Object.keys(targets), 'moses'].map(async (role) => {
        if (role === 'moses') {
          if (!includeMoses) return;
          // This queue belongs to the release-gated desktop only. Include
          // timers and activity retries even when Firestore emits no event.
          const q = await connection.withDeadline(Date.now() + 6000, () =>
            connection.workflowService.describeTaskQueue({
              namespace,
              taskQueue: { name: 'urm-moses-youtube' },
              apiMode: 1,
              reportStats: true,
              versions: { unversioned: true },
              taskQueueTypes: [1, 2],
            })
          );
          if (mosesBacklog(q)) work.push(role);
          return;
        }
        const deploymentName =
          'urm-worker-' + (role === 'orchestration' ? '' : role + '-') + (production ? 'production' : 'staging');
        const response = await connection.withDeadline(Date.now() + 6000, () =>
          connection.workflowService.describeWorkerDeploymentVersion({
            namespace,
            deploymentVersion: { deploymentName, buildId },
            reportTaskQueueStats: true,
          })
        );
        const info = response.workerDeploymentVersionInfo;
        assert(info.deploymentVersion.buildId === buildId && info.deploymentVersion.deploymentName === deploymentName);
        const rows = response.versionTaskQueues;
        assert(rows.length && rows.every((row) => row.name === 'urm-' + role && row.stats));
        if (rows.some((row) => Number(row.stats.approximateBacklogCount) > 0)) work.push(role);
      })
    );
    failed = reports.some((r) => r.status === 'rejected');
  } finally {
    await connection.close();
  }
  console.log(JSON.stringify({ stage: 'backlog', work, failed }));
  await wake(work, targets, undefined, buildId);
  assert(!failed);
  return work.length;
}
if (require.main === module || (!require.main && !module.parent)) {
  const targets = JSON.parse(process.env.REQUEST_TARGETS);
  require('node:http')
    .createServer(async (req, res) => {
      req.resume();
      if ((production || process.env.REQUEST_ENABLED !== undefined) && process.env.REQUEST_ENABLED !== 'true')
        return res.writeHead(503).end();
      if (req.method === 'POST' && ['/dispatch-watch', '/dispatch-due'].includes(req.url)) {
        try {
          if (req.url === '/dispatch-watch') await watchDispatch(req.headers, targets);
          else await recoverDispatch(targets);
          return res.writeHead(204).end();
        } catch (error) {
          console.error(
            JSON.stringify({
              stage: 'dispatch-recovery-failed',
              path: req.url,
              line: error.stack?.split('\n')[1]?.match(/:(\d+):\d+/)?.[1],
            })
          );
          return res.writeHead(503).end();
        }
      }
      if (req.method === 'POST' && req.url === '/follow') {
        try {
          await follow(req.headers['x-job-id'], targets);
          return res.writeHead(204).end();
        } catch (e) {
          console.error(JSON.stringify({ stage: 'follow-failed', code: e.code }));
          return res.writeHead(503).end();
        }
      }
      if (req.method === 'POST' && req.url === '/reconcile') {
        try {
          const { active, builds } = workerBuilds();
          const results = await Promise.allSettled(builds.map((id) => reconcile(targets, id, id === active)));
          assert(results.every((r) => r.status === 'fulfilled'));
          await continueChecks(
            targets,
            results.some((r) => r.value > 0)
          );
          return res.writeHead(204).end();
        } catch {
          console.error(JSON.stringify({ stage: 'reconcile-failed' }));
          return res.writeHead(503).end();
        }
      }
      if (req.method !== 'POST' || req.url !== '/created') return res.writeHead(404).end();
      // The durable outbox dispatcher and backlog recovery run independently.
      // A failed latency hint must never start a retry storm.
      try {
        await handle(req.headers, targets);
      } catch {
        console.error(JSON.stringify({ stage: 'wake-failed' }));
      }
      res.writeHead(204).end();
    })
    .listen(Number(process.env.PORT || 8080));
}
module.exports = {
  workerBuilds,
  observedWakes,
  commandWake,
  dispatchJob,
  dispatchDeadline,
  dueQueries,
  checkTask,
  reviewDeadline,
  nextCheck,
  routedWakeTask,
  needsObservation,
  pendingRoles,
  followTask,
  observe,
  roles,
  wakeTask,
  earlyFile,
  mosesBacklog,
};
