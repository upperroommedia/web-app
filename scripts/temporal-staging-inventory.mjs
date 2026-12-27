import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createReleaseApi } from './temporal-release-api.mjs';
import { stagingAccountInventory } from './temporal-staging-quota.mjs';
import { stagingRolePair, stagingDispatchAccounts, verifyPinnedPrincipal } from './temporal-staging-identities.mjs';

const roles = ['orchestration', 'controls', 'email', 'images', 'search'];
const project = 'urm-app-staging';

// A name or a zero replica count cannot prove that a version is drainable.
// Report allocation only. This command has no write or delete mode.
export async function stagingIdentityReport(api) {
  const { limit, accounts } = await stagingAccountInventory(api);
  const pinned = new Set();
  function protect(role, kind, email) {
    verifyPinnedPrincipal(role, kind, accounts.get(email));
    pinned.add(email);
  }
  for (const role of roles) {
    const pair = stagingRolePair(role);
    protect(role, 'runner', pair.runnerServiceAccount);
    protect(role, 'scaler', pair.invokerServiceAccount);
  }
  const dispatch = stagingDispatchAccounts();
  for (const kind of ['runner', 'event', 'scheduler']) protect('dispatch', kind, dispatch[kind + 'ServiceAccount']);

  const counts = { runners: 0, scalers: 0, dispatch: 0, firstTask: 0, other: 0 };
  const byBuild = new Map();
  for (const email of accounts.keys()) {
    const id = email.split('@')[0];
    const match = /^(?:t[ws]-[ocmeis]|td-[ers])-([a-f0-9]{20})$/.exec(id);
    if (!match) {
      counts[id.startsWith('tw-first-') ? 'firstTask' : 'other']++;
      continue;
    }
    const kind = id.startsWith('tw-') ? 'runners' : id.startsWith('ts-') ? 'scalers' : 'dispatch';
    counts[kind]++;
    const suffix = match[1];
    const row = byBuild.get(suffix) ?? { suffix, runners: 0, scalers: 0, dispatch: 0, protectedIdentities: 0 };
    row[kind]++;
    if (pinned.has(email)) row.protectedIdentities++;
    byBuild.set(suffix, row);
  }
  return {
    project,
    limit,
    used: accounts.size,
    available: limit - accounts.size,
    counts,
    protectedAcrossBuilds: pinned.size,
    groups: [...byBuild.values()].sort((a, b) => a.suffix.localeCompare(b.suffix)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) throw new Error('This command is read-only and accepts no arguments.');
  const getAccessToken = () =>
    execFileSync('gcloud', ['auth', 'print-access-token', '--project', project], { encoding: 'utf8' }).trim();
  const result = await stagingIdentityReport(createReleaseApi({ getAccessToken }));
  console.log(JSON.stringify(result, null, 2));
}
