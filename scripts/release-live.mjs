// Reads which commit runs in each part of an environment, from the running services.
// Rules have no such mark, so their deployment writes one (release-record.mjs).
import { execFileSync } from 'node:child_process';
import { searchDeploymentBlocker } from './temporal-staging-search-env.mjs';
import { inventory } from './release-functions.mjs';
import { retryingReads } from './release-github.mjs';
import { COMMIT, parts } from './release-parts.mjs';

export const RECORDS = '_control/deployedParts';
export const LOCK = '_control/temporalReleaseOperation';
const region = 'us-central1';

/** Tokens last an hour and a full deployment can take longer. */
function accessToken() {
  let token, expires = 0;
  return () => {
    if (Date.now() >= expires) {
      token = execFileSync('gcloud', ['auth', 'print-access-token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
      expires = Date.now() + 5 * 60_000;
    }
    return token;
  };
}

export function decode(value) {
  const [kind, v] = Object.entries(value)[0];
  if (kind === 'mapValue') return decodeFields(v.fields);
  if (kind === 'arrayValue') return (v.values ?? []).map(decode);
  if (kind === 'integerValue') return Number(v);
  return kind === 'nullValue' ? null : v;
}
const decodeFields = (fields = {}) => Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, decode(v)]));

export function google({ project, token = accessToken(), request = fetch }) {
  const send = retryingReads(request);
  async function call(url, { method = 'GET', body, missing = false } = {}) {
    const response = await send(url, {
      method,
      headers: { Authorization: 'Bearer ' + token(), 'x-goog-user-project': project, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (missing && response.status === 404) return undefined;
    if (!response.ok) throw new Error(`${method} ${new URL(url).pathname} answered ${response.status}`);
    return response.json();
  }
  async function pages(url, key) {
    const found = [];
    let pageToken = '';
    do {
      const page = await call(url + (url.includes('?') ? '&' : '?') + 'pageSize=100' + (pageToken && '&pageToken=' + encodeURIComponent(pageToken)));
      if (page.unreachable?.length) throw new Error('Google could not list every ' + key);
      found.push(...(page[key] ?? []));
      pageToken = page.nextPageToken ?? '';
    } while (pageToken);
    return found;
  }
  const documents = `https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/documents/`;
  const functions = `https://cloudfunctions.googleapis.com/v2/projects/${project}/locations/${region}/`;
  return {
    async document(path) {
      const found = await call(documents + path, { missing: true });
      return found && { ...decodeFields(found.fields), updateTime: found.updateTime };
    },
    /** Replaces one top-level map in a document and leaves the others alone. */
    setField: (path, field, fields) =>
      call(documents + path + '?updateMask.fieldPaths=' + encodeURIComponent('`' + field + '`'), {
        method: 'PATCH',
        body: {
          fields: { [field]: { mapValue: { fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])) } } },
        },
      }),
    /** Deletes the exact version that was inspected, or fails. */
    deleteUnchanged: (path, updateTime) =>
      call(documents + path + '?currentDocument.updateTime=' + encodeURIComponent(updateTime), { method: 'DELETE' }),
    functions: () => pages(functions + 'functions', 'functions'),
    unfinishedOperations: () => pages(functions + 'operations?filter=' + encodeURIComponent('done=false'), 'operations'),
    apiEnabled: async (name) => (await call(`https://serviceusage.googleapis.com/v1/projects/${project}/services/${name}`)).state === 'ENABLED',
    /** Index builds go on after the command that started them. */
    unfinishedIndexes: () =>
      pages(`https://firestore.googleapis.com/v1/projects/${project}/databases/(default)/operations?filter=` + encodeURIComponent('done=false'), 'operations'),
    /** Which of these permissions this account does not have on one resource. */
    async missingPermissions(kind, name, permissions) {
      const body = { permissions };
      const { permissions: granted = [] } = await (kind === 'bucket'
        ? call(`https://storage.googleapis.com/storage/v1/b/${name}/iam/testPermissions?` + permissions.map((p) => 'permissions=' + p).join('&'))
        : call(
            {
              project: `https://cloudresourcemanager.googleapis.com/v1/projects/${name}`,
              account: `https://iam.googleapis.com/v1/projects/-/serviceAccounts/${name}`,
              secret: `https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}`,
            }[kind] + ':testIamPermissions',
            { method: 'POST', body }
          ));
      return permissions.filter((p) => !granted.includes(p));
    },
    /** Who was given access to this secret itself. Access given on the project is not in here. */
    async secretReaders(name) {
      const policy = await call(`https://secretmanager.googleapis.com/v1/projects/${project}/secrets/${name}:getIamPolicy`, { missing: true });
      return policy && (policy.bindings ?? []).filter((b) => b.role === 'roles/secretmanager.secretAccessor').flatMap((b) => b.members ?? []);
    },
    service: (id) => call(`https://run.googleapis.com/v2/projects/${project}/locations/${region}/services/${id}`, { missing: true }),
    hostingReleases: async (site) =>
      (await call(`https://firebasehosting.googleapis.com/v1beta1/sites/${site}/releases?pageSize=100`)).releases ?? [],
  };
}

/** `commits` are all versions that the part can be running, when that much is certain. */
const problem = (text, commit = null, commits) => ({ commit, problem: text, ...(commits?.length && commits.every((c) => COMMIT.test(c ?? '')) ? { commits } : {}) });

/** One commit for a set of codebases, or the reason there is none. */
export function functionsCommit(functions, codebases) {
  const commits = new Set();
  let failed;
  for (const codebase of codebases) {
    const members = functions.filter((f) => f.labels?.['firebase-functions-codebase'] === codebase);
    if (!members.length) return problem(`no live function belongs to ${codebase}`);
    // A failed function serves nothing. Any other state can still end in either version.
    const unsettled = members.find((f) => !['ACTIVE', 'FAILED'].includes(f.state));
    if (unsettled) return problem(`${unsettled.name.split('/').at(-1)} is ${unsettled.state}`);
    failed ??= members.find((f) => f.state === 'FAILED');
    for (const f of members) commits.add(f.serviceConfig?.environmentVariables?.TEMPORAL_RELEASE_COMMIT);
  }
  if (failed) return problem(`${failed.name.split('/').at(-1)} is FAILED`, null, [...commits]);
  if (commits.size > 1) return problem('its functions run different commits, so a deployment stopped halfway', null, [...commits]);
  const [commit] = commits;
  return COMMIT.test(commit ?? '') ? { commit } : problem('its functions carry no commit');
}

/** Follows a rollback made in the Firebase console back to the version it restored. */
export function hostingCommit(releases, state) {
  const live = releases[0]?.version?.name;
  if (!live) return problem('the site has no release');
  // Releases are listed newest first, and one version is deployed once.
  const message = releases.filter((r) => r.version?.name === live && r.type === 'DEPLOY').at(-1)?.message;
  if (COMMIT.test(message ?? '')) return { commit: message };
  // A controlled release publishes the site itself and keeps the commit in its own record.
  if (state?.uiBuild === live && COMMIT.test(state.uiCommit ?? '')) return { commit: state.uiCommit };
  return problem('the live site does not name its commit');
}

/** Named after the first build of the release and kept for later ones. */
const routerId = (state) => 'urm-http-router-' + state.workerBuildId.slice(0, 12);

/** Worker releases happen elsewhere. The release record keeps naming the first build after
 * later ones replaced it, so without a fleet record only the router knows which one runs. */
export function workersCommit({ project, control, state, fleet, router }) {
  if (!state || !control || state.releaseId !== control.releaseId) return problem('the worker release records disagree');
  if (state.phase !== 'complete' || control.admission !== 'open') return problem(`a controlled release is at "${state.phase}"`);
  const value = (name) => router?.template?.containers?.[0]?.env?.find((e) => e.name === name)?.value;
  const routed = [value('REQUEST_ACTIVE_BUILD') || value('REQUEST_BUILD')].find((c) => COMMIT.test(c ?? ''));
  // A fleet left by an earlier release no longer describes what runs.
  if (fleet && fleet.releaseId === state.releaseId) {
    if (fleet.schemaVersion !== 1 || fleet.projectId !== project || !COMMIT.test(fleet.activeBuild ?? ''))
      return problem('the worker fleet record has a shape this check does not know');
    if (fleet.operation) return problem('a worker replacement is in progress', fleet.activeBuild);
    if (routed !== fleet.activeBuild) return problem('the worker router and the fleet record name different builds', fleet.activeBuild);
    return { commit: fleet.activeBuild };
  }
  return routed ? { commit: routed } : problem('the worker router does not name its build');
}

/** Every version that rules can have after the deployments that a record describes. Empty when a
 * version before them is not known. */
export const possible = ({ commit, pending, previous } = {}) => (pending && !previous ? [] : [...new Set([...(previous?.split(',') ?? []), pending, commit].filter(Boolean))]);

export function recordedCommit(record) {
  if (!record) return problem('no live commit is recorded');
  if (record.pending) return problem(`a deployment of ${record.pending.slice(0, 8)} did not finish`, null, possible(record));
  return COMMIT.test(record.commit ?? '') ? { commit: record.commit } : problem('no live commit is recorded');
}

export async function readLive(environment, api) {
  const [functions, releases, control, state, fleet, records] = await Promise.all([
    api.functions(),
    api.hostingReleases(environment.hostingSite),
    api.document('_control/temporalRelease'),
    api.document('_control/temporalReleaseState'),
    api.document('_control/requestWorkerFleet'),
    api.document(RECORDS),
  ]);
  const router = COMMIT.test(state?.workerBuildId ?? '') ? await api.service(routerId(state)) : undefined;
  const complete = state?.phase === 'complete' && state.releaseId === control?.releaseId;
  const searchBlocked = complete ? searchDeploymentBlocker(control) : 'a controlled release is not complete';
  return Object.fromEntries(
    parts.map((p) => {
      if (p.id === 'search') return [p.id, { ...functionsCommit(functions, p.codebases), functions: inventory(functions, p.codebases), blocked: searchBlocked }];
      if (p.codebases) return [p.id, { ...functionsCommit(functions, p.codebases), functions: inventory(functions, p.codebases) }];
      if (p.id === 'web') return [p.id, hostingCommit(releases, state)];
      if (p.id === 'workers') return [p.id, workersCommit({ project: environment.project, control, state, fleet, router })];
      return [p.id, recordedCommit(records?.[p.id])];
    })
  );
}

const SETTLE_MS = 2 * 60_000;
/** Why a lock left by a failed deployment must stay, or undefined when it can go. `wait` marks
 * reasons that pass by themselves. ops/temporal/DEPLOY_GUARD.md lists the same checks for an operator. */
export async function lockBlocker({ lock, api, github, now = Date.now() }) {
  const keep = (reason, wait = false) => ({ reason, wait });
  if (lock.action !== 'automatic-backend-deploy') return keep(`it belongs to "${lock.action}"`);
  if (!/^[1-9][0-9]*$/.test(lock.githubRunId ?? '') || !/^[1-9][0-9]*$/.test(lock.githubRunAttempt ?? ''))
    return keep('it was not taken by a GitHub run');
  const run = await github(`actions/runs/${lock.githubRunId}/attempts/${lock.githubRunAttempt}`);
  if (run.status !== 'completed') return keep(`run ${lock.githubRunId} is ${run.status}`, true);
  if (!(now - Date.parse(run.updated_at) >= SETTLE_MS)) return keep(`run ${lock.githubRunId} has only just ended`, true);
  const operations = await api.unfinishedOperations();
  if (operations.length) return keep(`${operations.length} Cloud Functions operations are still running`, true);
  const busy = (await api.functions()).find((f) => !['ACTIVE', 'FAILED'].includes(f.state));
  if (busy) return keep(`${busy.name.split('/').at(-1)} is ${busy.state}`, true);
  if ((await api.service('web-reads'))?.reconciling) return keep('web-reads is still being deployed', true);
  return undefined;
}

/** Only for staging. In production an operator inspects the lock and removes it. */
export async function settleLock({
  environment, api, github, now = Date.now, log = console.log, patience = 20 * 60_000,
  sleep = (ms) => new Promise((done) => setTimeout(done, ms)),
}) {
  const deadline = now() + patience;
  for (;;) {
    const lock = await api.document(LOCK);
    if (!lock) return;
    if (environment.name !== 'staging')
      throw new Error(
        `Deployment ${lock.operationId} holds the production lock. Nothing was deployed. If it failed, an operator looks at it with: ${unlockCommand(environment)}`
      );
    const blocker = await lockBlocker({ lock, api, github, now: now() });
    if (!blocker) {
      await api.deleteUnchanged(LOCK, lock.updateTime);
      log(`Removed the lock of failed run ${lock.githubRunId}. It has ended and nothing it started is still running.`);
      return;
    }
    if (!blocker.wait || now() >= deadline)
      throw new Error(`Another operation holds the staging deployment lock: ${blocker.reason}. Nothing was deployed.`);
    log(`Waiting for the deployment lock: ${blocker.reason}.`);
    await sleep(20_000);
  }
}

export const unlockCommand = (environment) => `node scripts/release-deploy.mjs unlock --environment ${environment.name}`;

/** For an operator: says why the lock has to stay, or how to remove it. Removes only the lock whose
 * operation the operator names, and only if nothing changed it since it was inspected. */
export async function unlock({ environment, api, github, confirm, now = Date.now, log = console.log }) {
  const lock = await api.document(LOCK);
  if (!lock) {
    if (confirm) throw new Error(`There is no deployment lock in ${environment.project}. Nothing was removed.`);
    return log(`There is no deployment lock in ${environment.project}.`);
  }
  log(`Operation ${lock.operationId} (${lock.action}) of commit ${lock.commit} took the lock at ${new Date(lock.createdAt ?? 0).toISOString()}${lock.githubRunId ? `, in GitHub run ${lock.githubRunId}` : ''}.`);
  if (confirm && confirm !== lock.operationId) throw new Error(`The lock belongs to operation ${lock.operationId}, not ${confirm}. Nothing was removed.`);
  const blocker = await lockBlocker({ lock, api, github, now: now() });
  const indexes = blocker ? [] : await api.unfinishedIndexes();
  const stay = blocker ?? (indexes.length ? { reason: `${indexes.length} Firestore index operations are still running`, wait: true } : undefined);
  if (stay)
    throw new Error(`The lock has to stay: ${stay.reason}. ${stay.wait ? 'Try again later.' : 'Follow "Reconcile a retained failed operation" in ops/temporal/DEPLOY_GUARD.md.'} Nothing was removed.`);
  const records = (await api.document(RECORDS)) ?? {};
  for (const { id, name } of parts)
    if (records[id]?.pending)
      log(
        `${name}: the deployment of ${records[id].pending} did not finish, so either version can be live. The next release deploys it again.` +
          (id === 'storage' ? ` To see the CORS settings now: gcloud storage buckets describe gs://${environment.bucket} --format='json(cors_config)'` : '')
      );
  if (!confirm) return log(`The run has ended, and no Functions, index or web-reads operation is running. Read the log of the run. To remove the lock: ${unlockCommand(environment)} --confirm ${lock.operationId}`);
  await api.deleteUnchanged(LOCK, lock.updateTime);
  log('Removed the lock. Start a new release to continue where the failed one stopped.');
}
