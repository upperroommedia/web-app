import { pinnedPrincipal } from './temporal-staging-identities.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { stagingDispatchResourceNames } from './temporal-serverless-dispatch-resources.mjs';
import { serverlessResourceNames, legacyServerlessResourceNames } from './temporal-serverless-platform.mjs';
import { stagingAccountInventory, checkStagingAccountCapacity } from './temporal-staging-quota.mjs';
const id = 'b'.repeat(40);
function fixture(count, limit = 205) {
  const projectId = 'urm-app-staging';
  const platform = {
    environment: 'staging',
    firebaseProjectId: projectId,
    workerHosting: 'cloud-run',
    dispatch: stagingDispatchResourceNames(id),
    roleBindings: ['email', 'media'].map((role) => ({ role, ...serverlessResourceNames(id, role) })),
  };
  const { runnerServiceAccount, invokerServiceAccount } = platform.roleBindings[0];
  const accounts = Array.from({ length: count }, (_, i) => ({
    projectId,
    uniqueId: String(1000000000000 + i),
    disabled: i === 7,
    email: [runnerServiceAccount, invokerServiceAccount][i] ?? `unrelated-${i}@${projectId}.iam.gserviceaccount.com`,
  }));
  ['runner', 'event', 'scheduler'].forEach((kind, i) =>
    Object.assign(accounts[i + 2], pinnedPrincipal('dispatch', kind))
  );
  ['runner', 'scaler'].forEach((kind, i) => Object.assign(accounts[i], pinnedPrincipal('email', kind)));
  const api = async (url, method = 'GET') => {
    assert.equal(method, 'GET');
    const u = new URL(url);
    if (u.hostname === 'cloudquotas.googleapis.com')
      return {
        name: u.pathname.slice(4),
        quotaId: 'ServiceAccountsPerProject',
        metric: 'iam.googleapis.com/quota/service-account-count',
        dimensionsInfos: [{ applicableLocations: ['global'], details: { value: String(limit) } }],
      };
    assert.equal(u.pathname, '/v1/projects/urm-app-staging/serviceAccounts');
    const start = Number(u.searchParams.get('pageToken') ?? 0);
    return {
      accounts: accounts.slice(start, start + 100),
      nextPageToken: start + 100 < count ? String(start + 100) : undefined,
    };
  };
  return { platform, accounts, api };
}
test('counts every page, including disabled accounts, and budgets both media identities before a write', async () => {
  const { platform, api } = fixture(198);
  assert.deepEqual(await checkStagingAccountCapacity(platform, api), { used: 198, limit: 205, needed: 2, reserve: 5 });
  await assert.rejects(checkStagingAccountCapacity(platform, fixture(199).api), /HEADROOM_REQUIRED/);
  await assert.rejects(checkStagingAccountCapacity(platform, fixture(198, 199).api), /HEADROOM_REQUIRED/);
  const live = fixture(205);
  const media = live.platform.roleBindings[1];
  live.accounts[5].email = media.runnerServiceAccount;
  live.accounts[6].email = media.invokerServiceAccount;
  assert.equal((await checkStagingAccountCapacity(live.platform, live.api)).needed, 0);
});
test('rejects duplicate pages, missing quota, foreign accounts and legacy creation for a reusable role', async () => {
  const f = fixture(103);
  await assert.rejects(
    stagingAccountInventory(async (url) => (url.includes('pageToken') ? f.api(url.split('&')[0]) : f.api(url))),
    /UNCONFIRMED/
  );
  await assert.rejects(
    stagingAccountInventory(async () => ({})),
    /UNCONFIRMED/
  );
  f.accounts[101].projectId = 'urm-app';
  await assert.rejects(stagingAccountInventory(f.api), /UNCONFIRMED/);
  Object.assign(f.platform.roleBindings[0], legacyServerlessResourceNames(id, 'email'));
  await assert.rejects(checkStagingAccountCapacity(f.platform, f.api), /PINNED_WORKER/);
});

test('missing pinned account halts before any media creation', async () => {
  const f = fixture(90);
  f.accounts[1].disabled = true;
  await assert.rejects(checkStagingAccountCapacity(f.platform, f.api), /IDENTITY_CHANGED/);
  f.platform.dispatch.eventServiceAccount = f.platform.dispatch.runnerServiceAccount;
  await assert.rejects(checkStagingAccountCapacity(f.platform, f.api), /PINNED_DISPATCH/);
});

import { stagingIdentityReport } from './temporal-staging-inventory.mjs';

test('inventory reports a role cohort once, preserves all pins, and counts unrelated accounts without inferring retirement', async () => {
  const f = fixture(205);
  let next = 5;
  for (const role of ['orchestration', 'controls', 'images', 'search'])
    for (const kind of ['runner', 'scaler']) {
      Object.assign(f.accounts[next++], pinnedPrincipal(role, kind), { disabled: false });
    }
  f.accounts[next++].email = f.platform.roleBindings[1].runnerServiceAccount;
  f.accounts[next++].email = f.platform.roleBindings[1].invokerServiceAccount;
  f.accounts[next++].email = 'tw-first-example@urm-app-staging.iam.gserviceaccount.com';
  const report = await stagingIdentityReport(f.api);
  assert.equal(report.protectedAcrossBuilds, 13);
  assert.deepEqual(report.counts, { runners: 6, scalers: 6, dispatch: 3, firstTask: 1, other: 189 });
  assert.equal(report.available, 0);
  assert.equal(report.groups.length, 3);
  assert.equal(
    report.groups.reduce((total, row) => total + row.protectedIdentities, 0),
    13
  );
});
