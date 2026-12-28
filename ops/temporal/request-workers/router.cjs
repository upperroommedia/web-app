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
async function handle(h, targets) {
  assert(h['ce-source'] === source && h['ce-type'] === 'google.cloud.firestore.document.v1.created');
  const match = /^documents\/(durableJobOutbox|durableUploadSessions)\/([a-zA-Z0-9_-]{1,200})$/.exec(h['ce-subject']);
  assert(match);
  const id = match[2];
  const token = JSON.parse(await metadata('token')).access_token;
  async function read(collection) {
    const r = await fetch(
      'https://firestore.googleapis.com/v1/projects/' +
        project +
        '/databases/(default)/documents/' +
        collection +
        '/' +
        id,
      { headers: { Authorization: 'Bearer ' + token }, redirect: 'error', signal: AbortSignal.timeout(5000) }
    );
    if (r.status === 404) return;
    assert(r.ok);
    return (await r.json()).fields;
  }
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
  await wake(work, targets);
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
async function wake(work, targets) {
  if (!work.length) return;
  const [token, account] = await Promise.all([metadata('token'), metadata('email')]);
  const access = JSON.parse(token).access_token;
  const results = await Promise.allSettled(
    work.map(async (role) => {
      const { parent, task } = wakeTask(
        role,
        role === 'moses' ? moses : targets[role],
        process.env.REQUEST_BUILD,
        account.trim(),
        Date.now()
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
async function reconcile(targets) {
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
  const work = [];
  let failed = false;
  try {
    const reports = await Promise.allSettled(
      [...Object.keys(targets), 'moses'].map(async (role) => {
        if (role === 'moses') {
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
  await wake(work, targets);
  assert(!failed);
}
if (require.main === module || !require.main) {
  const targets = JSON.parse(process.env.REQUEST_TARGETS);
  require('node:http')
    .createServer(async (req, res) => {
      req.resume();
      if (production && process.env.REQUEST_ENABLED !== 'true') return res.writeHead(503).end();
      if (req.method === 'POST' && req.url === '/reconcile') {
        try {
          await reconcile(targets);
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
module.exports = { roles, wakeTask, earlyFile, mosesBacklog };
