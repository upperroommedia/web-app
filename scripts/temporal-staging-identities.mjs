import { createHash } from 'node:crypto';

// A rollout changes worker code, queue routing and pool UID. It need not create
// new identities for these five workloads. Media has a different trust model:
// the Moses acquisition store authenticates the preparing build by caller email.
const project = 'urm-app-staging';
const cohort = '44e714d222eabd42114c';
const origin = '500e1b75-8c43-43d9-9629-6fe7e6bcec50';
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Pin Google-assigned numeric IDs, not just addresses. Recreating a deleted
// account with the same email must never grant it the old release's trust.
const principals = {
  controls: {
    runner: '110109748051747051018',
    scaler: '106005310085804140883',
  },
  email: {
    runner: '103599236247776933603',
    scaler: '117073468797837828073',
  },
  images: {
    runner: '108507691728480567438',
    scaler: '101172610853381734561',
  },
  orchestration: {
    runner: '108671603440648106508',
    scaler: '113730939923177387748',
  },
  search: {
    runner: '104648061127224194537',
    scaler: '104394872370078467365',
  },
};

export function stagingRolePair(role) {
  if (!Object.hasOwn(principals, role)) return null;
  return {
    runnerServiceAccount: `tw-${role[0]}-${cohort}@${project}.iam.gserviceaccount.com`,
    invokerServiceAccount: `ts-${role[0]}-${cohort}@${project}.iam.gserviceaccount.com`,
  };
}

export function usesStagingRolePair(binding) {
  const pair = stagingRolePair(binding.role);
  return !!pair && Object.entries(pair).every(([name, expected]) => binding[name] === expected);
}

// Pin all three dispatcher principals independently. A new service still has its
// own audience and IAM bindings, even when it uses the same approved callers.
const dispatcher = {
  runner: {
    email: 'td-r-efb4c0d578e9aa4b7a89@urm-app-staging.iam.gserviceaccount.com',
    displayName: 'Temporal staging dispatch runner',
    uniqueId: '108103699847212132283',
    description:
      'urm-preparation:2b93f3cc-81d0-4628-a43a-cf96e969c640:db5a8fa778e6bdd41c1e79e7ac883e3c98483f8dbb1c83bc80637623ccb13523',
  },
  event: {
    email: 'td-e-efb4c0d578e9aa4b7a89@urm-app-staging.iam.gserviceaccount.com',
    displayName: 'Temporal staging dispatch event',
    uniqueId: '117267556484273084311',
    description:
      'urm-preparation:602341c4-c9d0-47c0-8414-9ee365d340b3:2d8e2dfe9e7b21cf0e009ca3c5b3888db1a74332ecac077f7564a894e441b8f1',
  },
  scheduler: {
    email: 'td-s-efb4c0d578e9aa4b7a89@urm-app-staging.iam.gserviceaccount.com',
    displayName: 'Temporal staging dispatch scheduler',
    uniqueId: '109726266621713600213',
    description:
      'urm-preparation:f4ee9787-c2a1-42dc-ac3e-7395a1286a81:85925355bc4ee8f9bf56bac22f00567586466367cc2a2b3831f72a341f7d056d',
  },
};

export function stagingDispatchAccounts() {
  return Object.fromEntries(
    Object.entries(dispatcher).map(([kind, account]) => [kind + 'ServiceAccount', account.email])
  );
}

export function usesStagingDispatch(dispatch) {
  return Object.entries(stagingDispatchAccounts()).every(([key, email]) => dispatch?.[key] === email);
}

export function pinnedPrincipal(role, kind) {
  if (role === 'dispatch' && Object.hasOwn(dispatcher, kind)) return { ...dispatcher[kind] };
  if (!Object.hasOwn(principals, role) || !['runner', 'scaler'].includes(kind)) throw new Error('Unpinned role');
  const pair = stagingRolePair(role);
  const email = kind === 'runner' ? pair.runnerServiceAccount : pair.invokerServiceAccount;
  const id = email.split('@')[0];
  return {
    email,
    uniqueId: principals[role][kind],
    displayName: `Temporal staging ${role} ${kind}`,
    description: `urm-staging:${origin}:${hash([id, email])}`,
  };
}

export function verifyPinnedPrincipal(role, kind, account) {
  const expected = pinnedPrincipal(role, kind);
  if (
    account?.projectId !== project ||
    ![false, undefined].includes(account.disabled) ||
    !Object.entries(expected).every(([k, v]) => account[k] === v)
  ) {
    throw new Error('STAGING_ROLE_IDENTITY_CHANGED');
  }
  return expected;
}

const definitions = {
  tw_controls_project_44e714d222eabd42114c: '1d8915b57c326f3cba0fb52dd3a87b27d6bc32be883b318b1818d114fe6c7fb3',
  tw_controls_storage_44e714d222eabd42114c: '46b3d0d91ba141d81eb10b7b0035b18d59d741751c0f100cddf5f1ebedc3cbe2',
  tw_email_project_44e714d222eabd42114c: 'a530eb6f705392685a9536e5c60b2592691b36b29dce036974910b575814149e',
  tw_images_project_44e714d222eabd42114c: '96a8025cbf35d317a235958469e47d880210698445bbc469818fb90ed2647907',
  tw_images_storage_44e714d222eabd42114c: '19ebbbf179e6bc8c67200a93e6c8ed31ae1378f82c244f8a435e687629e6d129',
  tw_orchestration_project_44e714d222eabd42114c: '4ebcd7796c89b817a04fed07b9419186d4d5f80b451ca1cdb9d74fc34ddb638d',
  tw_orchestration_storage_44e714d222eabd42114c: 'f72b3caa2b58a9c1de2fca34f3a9d8b14b3d25051e2abb16d096368bad3421c7',
  tw_search_project_44e714d222eabd42114c: 'feff624f2745fdad7799c9a7de63eefb2c51edd754abbea38cae8f6239179d45',
};
export function pinnedRuntimeRole(role, surface) {
  const roleId = `tw_${role}_${surface}_${cohort}`;
  if (!Object.hasOwn(definitions, roleId)) throw new Error('Unpinned role');
  return { roleId, description: `urm-staging:${origin}:${definitions[roleId]}` };
}
