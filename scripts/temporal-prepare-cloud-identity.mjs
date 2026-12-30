import { usesStagingDispatch, usesStagingRolePair, pinnedPrincipal, verifyPinnedPrincipal } from './temporal-staging-identities.mjs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { validateCloudRunReleasePlatform } from './temporal-release-cloud-run.mjs';
import { preparationIdentityEmail } from './temporal-preparation-resources.mjs';

const fail = () => { throw new Error('CLOUD_RUN_IDENTITY_PREPARATION_UNCONFIRMED'); };
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
function identityPlan({ platform, role, kind, operationId, creator, evidenceDigest }) {
  validateCloudRunReleasePlatform(platform);
  if (!uuid.test(operationId ?? '') ||
    typeof creator !== 'string' || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+$/.test(creator) ||
    !/^[a-f0-9]{64}$/.test(evidenceDigest ?? '')) fail();
  const email = preparationIdentityEmail(platform, role, kind);
  const accountId = email.split('@')[0];
  const binding = platform.roleBindings.find(item => item.role === role);
  if (role === 'dispatch' ? usesStagingDispatch(platform.dispatch) : binding && usesStagingRolePair(binding)) {
    const expected = pinnedPrincipal(role, kind);
    if (expected.email !== email) fail();
    return {schemaVersion: 2, operationId, creator, buildId: platform.workerBuildId, role, kind, email, evidenceDigest,
      resource: `projects/urm-app-staging/serviceAccounts/${email}`, expected};
  }
  const marker = digest({ operationId, build: platform.workerBuildId, image: platform.workerImage, role, kind, evidenceDigest });
  return { schemaVersion: 1, operationId, creator, buildId: platform.workerBuildId, role, kind, email, evidenceDigest,
    resource: `projects/urm-app-staging/serviceAccounts/${email}`,
    request: { accountId, serviceAccount: {
      displayName: `Temporal staging ${role} ${kind}`,
      description: `urm-preparation:${operationId}:${marker}`,
    } } };
}
function nativeAccount(plan, value) {
  if (!value || value.projectId !== 'urm-app-staging' || value.email !== plan.email || value.disabled === true ||
    !/^[0-9]{10,30}$/.test(value.uniqueId ?? '') || value.description !== plan.request.serviceAccount.description ||
    value.displayName !== plan.request.serviceAccount.displayName) fail();
  return { email: value.email, uniqueId: value.uniqueId, description: value.description, displayName: value.displayName };
}

/** Recover a lost account-create acknowledgement only from an exact native audit
 * request/actor/response join plus the current unique ID. Name/marker alone is insufficient.
 */
async function creationAudit(plan, attempt, current, api) {
  const from = new Date(Date.parse(attempt.attemptedAt) - 60000).toISOString();
  const to = new Date(Date.parse(attempt.attemptedAt) + 24 * 60 * 60 * 1000).toISOString();
  const response = await api('https://logging.googleapis.com/v2/entries:list', 'POST', {
    resourceNames: ['projects/urm-app-staging'], pageSize: 100,
    filter: `logName="projects/urm-app-staging/logs/cloudaudit.googleapis.com%2Factivity" AND ` +
      `protoPayload.methodName="google.iam.admin.v1.CreateServiceAccount" AND ` +
      `protoPayload.authenticationInfo.principalEmail=${JSON.stringify(plan.creator)} AND ` +
      `timestamp >= ${JSON.stringify(from)} AND timestamp <= ${JSON.stringify(to)}`,
  });
  if (response.nextPageToken || !Array.isArray(response.entries)) fail();
  const matches = response.entries.filter(entry => {
    const payload = entry.protoPayload;
    return entry.insertId && Number.isFinite(Date.parse(entry.timestamp)) &&
      Date.parse(entry.timestamp) >= Date.parse(from) && Date.parse(entry.timestamp) <= Date.parse(to) &&
      payload?.serviceName === 'iam.googleapis.com' && payload.methodName === 'google.iam.admin.v1.CreateServiceAccount' &&
      payload.authenticationInfo?.principalEmail === plan.creator && (!payload.status?.code || payload.status.code === 0) &&
      payload.request?.accountId === plan.request.accountId &&
      isDeepStrictEqual(payload.request?.serviceAccount, plan.request.serviceAccount) &&
      payload.response?.email === plan.email && payload.response?.uniqueId === current.uniqueId;
  });
  if (matches.length !== 1) fail();
  return { insertId: matches[0].insertId, timestamp: matches[0].timestamp, auditSHA256: digest(matches[0]) };
}

/** Verify an existing role identity or create a dedicated build account. No key, grant, pool, worker,
 * compute association, dispatch wake or phase transition. Save callbacks are the
 * release operator's snapshot-fenced transactions, not caller-supplied descriptor code.
 */
export async function prepareCloudRunIdentity(options) {
  const { api, saved, save } = options;
  const plan = identityPlan(options);
  if (typeof api !== 'function' || typeof save !== 'function') fail();
  let state = saved;
  try {
    if (state !== undefined && (!state || !isDeepStrictEqual(state.plan, plan) ||
      !['planned', 'attempted', 'acknowledged', 'completed', 'rejected'].includes(state.stage))) fail();
    if (state === undefined) {
      state = { plan, stage: 'planned' };
      await save(state); // An unknown transaction acknowledgement cannot reach HTTP.
    }
    const read = async () => {
      try { return await api(`https://iam.googleapis.com/v1/${plan.resource}`); }
      catch (error) { if (error?.status === 404) return null; throw error; }
    };
    if (plan.schemaVersion === 2) {
      if (!['planned','completed'].includes(state.stage)) fail();
      const account = verifyPinnedPrincipal(plan.role, plan.kind, await read());
      const keys = await api(`https://iam.googleapis.com/v1/${plan.resource}/keys?keyTypes=USER_MANAGED`);
      if (!keys || keys.nextPageToken || !Array.isArray(keys.keys ?? []) || keys.keys?.length) fail();
      if (state.stage === 'planned') {
        state = {plan, stage: 'completed', account, verifiedAt: new Date().toISOString()};
        await save(state);
      } else if (!isDeepStrictEqual(state.account, account) || !Number.isFinite(Date.parse(state.verifiedAt))) fail();
      return {schemaVersion: 2, operationId: plan.operationId, role: plan.role, kind: plan.kind, account,
        evidenceDigest: plan.evidenceDigest, verifiedAt: state.verifiedAt, identitySHA256: digest(plan.expected),
        scope: 'read-only verification of pinned role identity'};
    }
    if (state.stage === 'planned') {
      if (await read()) fail(); // Never adopt a pre-existing similarly named identity.
      state = { plan, stage: 'attempted', attemptedAt: new Date().toISOString() };
      await save(state);
      let response;
      try {
        response = await api('https://iam.googleapis.com/v1/projects/urm-app-staging/serviceAccounts', 'POST', plan.request);
      } catch (error) {
        if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status)) {
          await save({ ...state, stage: 'rejected', status: error.status });
          return fail();
        }
        // Transport-unknown remains attempted. GET/audit only from this point.
      }
      if (response) {
        const account = nativeAccount(plan, response);
        state = { ...state, stage: 'acknowledged', account };
        await save(state); // Do not proceed if acknowledgement persistence is unknown.
      }
    }
    if (state.stage === 'rejected') fail();
    if (!Number.isFinite(Date.parse(state.attemptedAt ?? ''))) fail();
    // A saved create acknowledgement authorizes bounded GET-only propagation checks.
    const deadline = state.stage === 'acknowledged' ? performance.now() + 15_000 : undefined;
    let observedAccount = await read();
    while (deadline !== undefined && observedAccount === null) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(500, remaining));
      if (performance.now() >= deadline) break;
      observedAccount = await read();
    }
    if (deadline !== undefined && performance.now() >= deadline) fail();
    const current = nativeAccount(plan, observedAccount);
    if (state.stage === 'attempted') {
      const audit = await creationAudit(plan, state, current, api);
      state = { ...state, stage: 'acknowledged', account: current, audit };
      await save(state);
    }
    if (!isDeepStrictEqual(state.account, current)) fail();
    if (state.stage !== 'completed') {
      state = { ...state, stage: 'completed', verifiedAt: new Date().toISOString() };
      await save(state);
    }
    return { schemaVersion: 1, operationId: plan.operationId, role: plan.role, kind: plan.kind,
      account: current, requestSHA256: digest(plan.request), evidenceDigest: plan.evidenceDigest,
      verifiedAt: state.verifiedAt, scope: 'dedicated identity creation only; no keys, permissions or compute activation' };
  } catch { return fail(); }
}
