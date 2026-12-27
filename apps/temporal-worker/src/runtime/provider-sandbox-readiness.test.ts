import type { Firestore } from 'firebase-admin/firestore';
import { verifyProviderSandboxReadiness } from './provider-sandbox-readiness';
import { STAGING_SANDBOX_PROFILE as profile } from '../../../../functions/src/providerSandbox/profile';
jest.mock('../../../../functions/src/providerSandbox/profile', () => {
  const real = jest.requireActual('../../../../functions/src/providerSandbox/profile');
  return {
    ...real,
    getProviderExecutionProfile: () => real.STAGING_SANDBOX_PROFILE,
    assertSandboxCatalogReady: jest.fn(),
  };
});
function fixture(bad?: 'missing' | 'generation' | 'scenario') {
  const providerExecution = { ...profile, scenario: 'success' };
  const docs = Array.from({ length: 105 }, (_, i) => {
    const id = 'job-' + i;
    return {
      id,
      data: () => ({
        jobId: id,
        projectId: profile.projectId,
        kind: 'sermon.publish',
        generation: 1,
        providerExecution,
      }),
    };
  });
  const getAll = jest.fn(async (...ids: string[]) =>
    ids
      .map((id) => {
        const doc = docs.find((d) => d.id === id)!;
        const issue = id === 'job-76' ? bad : undefined;
        return {
          id,
          data: () =>
            issue === 'missing'
              ? undefined
              : {
                  ...doc.data(),
                  generation: issue === 'generation' ? 2 : 1,
                  payload: {
                    providerExecution: { ...providerExecution, scenario: issue === 'scenario' ? 'invalid' : 'success' },
                  },
                },
        };
      })
      .reverse()
  );
  const tx = {
    get: jest
      .fn()
      .mockResolvedValueOnce({ data: () => ({}) })
      .mockResolvedValueOnce({ size: docs.length, docs }),
    getAll,
  };
  const db = {
    doc: jest.fn(),
    collection: () => ({ where: () => ({ limit: () => ({}) }), doc: (id: string) => id }),
    runTransaction: (read: Function) => read(tx),
  } as unknown as Firestore;
  return { getAll, verify: () => verifyProviderSandboxReadiness(db, profile.projectId, ['urm-orchestration'], true) };
}
test('batch-reads all active sandbox intents in the same snapshot and matches by document ID', async () => {
  const { verify, getAll } = fixture();
  await expect(verify()).resolves.toMatchObject({ ready: true });
  expect(getAll.mock.calls.map((args) => args.length)).toEqual([50, 50, 5]);
});
test.each(['missing', 'generation', 'scenario'] as const)('rejects %s drift in a later batch', async (issue) => {
  await expect(fixture(issue).verify()).rejects.toThrow(/MISMATCH/);
});
