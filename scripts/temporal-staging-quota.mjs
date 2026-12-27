// Count disabled accounts too. Only IAM deletion frees service-account quota.
// Including all IAM pages is important when several retired builds coexist.
import {
  usesStagingDispatch,
  usesStagingRolePair,
  pinnedPrincipal,
  verifyPinnedPrincipal,
} from './temporal-staging-identities.mjs';
const project = 'urm-app-staging';
const quotaName =
  'projects/251680231116/locations/global/services/iam.googleapis.com/quotaInfos/ServiceAccountsPerProject';
const invalid = () => {
  throw new Error('STAGING_SERVICE_ACCOUNT_INVENTORY_UNCONFIRMED');
};

export async function stagingAccountInventory(api) {
  const quota = await api('https://cloudquotas.googleapis.com/v1/' + quotaName);
  const info = quota?.dimensionsInfos;
  const raw = info?.[0]?.details?.value;
  if (
    quota?.name !== quotaName ||
    quota.metric !== 'iam.googleapis.com/quota/service-account-count' ||
    quota.quotaId !== 'ServiceAccountsPerProject' ||
    info?.length !== 1 ||
    info[0].applicableLocations?.join(',') !== 'global' ||
    !/^[1-9]\d*$/.test(raw) ||
    !Number.isSafeInteger(Number(raw))
  )
    invalid();
  const accounts = new Map(),
    ids = new Set(),
    tokens = new Set();
  let token;
  do {
    const suffix = token ? '&pageToken=' + encodeURIComponent(token) : '';
    const page = await api(`https://iam.googleapis.com/v1/projects/${project}/serviceAccounts?pageSize=100${suffix}`);
    if (!Array.isArray(page?.accounts) || page.accounts.length > 100) invalid();
    for (const a of page.accounts) {
      if (
        a?.projectId !== project ||
        !a.email ||
        !/^\d{10,30}$/.test(a.uniqueId) ||
        ids.has(a.uniqueId) ||
        accounts.has(a.email)
      )
        invalid();
      ids.add(a.uniqueId);
      accounts.set(a.email, a);
    }
    token = page.nextPageToken;
    if (token && (typeof token !== 'string' || tokens.has(token) || tokens.size >= 100)) invalid();
    tokens.add(token);
  } while (token);
  return { limit: Number(raw), accounts };
}

// Preflight the entire requested set before the first POST. Reserve a further
// five slots for emergency provisioning outside this rollout.
// Previously attempted operations must always be allowed to reconcile their ACK.
export async function checkStagingAccountCapacity(platform, api) {
  if (
    platform.firebaseProjectId !== project ||
    platform.environment !== 'staging' ||
    platform.workerHosting !== 'cloud-run'
  )
    invalid();
  if (!usesStagingDispatch(platform.dispatch)) throw new Error('STAGING_PINNED_DISPATCH_IDENTITY_REQUIRED');
  const media = new Set();
  const fixed = ['runner', 'event', 'scheduler'].map((kind) => ['dispatch', kind]);
  for (const b of platform.roleBindings) {
    if (b.role === 'media') {
      media.add(b.runnerServiceAccount);
      media.add(b.invokerServiceAccount);
    } else {
      if (!usesStagingRolePair(b)) throw new Error('STAGING_PINNED_WORKER_IDENTITY_REQUIRED');
      fixed.push([b.role, 'runner'], [b.role, 'scaler']);
    }
  }
  if ([...media].some((email) => !email?.endsWith('@urm-app-staging.iam.gserviceaccount.com'))) invalid();
  const { limit, accounts } = await stagingAccountInventory(api);
  for (const [role, kind] of fixed) {
    const { email } = pinnedPrincipal(role, kind);
    verifyPinnedPrincipal(role, kind, accounts.get(email));
  }
  const needed = [...media].filter((email) => !accounts.has(email)).length;
  const used = accounts.size,
    reserve = 5;
  if (needed && used + needed + reserve > limit) {
    throw new Error(
      `STAGING_SERVICE_ACCOUNT_HEADROOM_REQUIRED used=${used} limit=${limit} missing=${needed} reserve=${reserve}. Review retired versions before creating accounts.`
    );
  }
  return { used, limit, needed, reserve };
}
