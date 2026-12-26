import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import type { DurableAdmissionRequest, DurableJobCommand } from '@upperroom/contracts/temporal';
import { submitServerDurableJob, getServerDurableJobReceipt, temporalProjectId } from './bridge';
import { executeDurableJobCommand, type DurableCommandHandlers } from './durableJobCommand';
import { resolveDurableDomain } from './domainResolver';
import { subsplashSecretsWithRuntimeAlerts } from '../subsplashSecrets';
import { soundcloudSecretsWithRuntimeAlerts } from '../soundcloudSecrets';
import { isStagingSandboxDatabase } from '../providerSandbox/database';
import { readSandboxListCommitReviewStatus, assertSandboxListReviewer } from './publishing/sandboxListStopAdmission';

function uid(request: CallableRequest<unknown>): string {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in to continue.');
  if (request.auth.uid.startsWith('system:'))
    throw new HttpsError('permission-denied', 'System actors cannot use browser admission.');
  return request.auth.uid;
}
const options = { timeoutSeconds: 120, memory: '256MiB' as const };
export const submitDurableJob = onCall<DurableAdmissionRequest>(options, async (request) => {
  const actorUid = uid(request);
  return submitServerDurableJob({ ...request.data, actorUid });
});
export const getDurableJobReceipt = onCall<{ requestId: string }>(options, async (request) => {
  const actorUid = uid(request);
  if (!request.data || typeof request.data.requestId !== 'string')
    throw new HttpsError('invalid-argument', 'Request ID is required.');
  return getServerDurableJobReceipt(actorUid, request.data.requestId);
});
export const getSandboxListCommitReviewStatus = onCall<{ jobId: string; approvalId: string }>(
  options,
  async (request) => {
    const actorUid = uid(request);
    const db = firebaseAdmin.firestore();
    const projectId = temporalProjectId();
    if (!isStagingSandboxDatabase(db, projectId))
      throw new HttpsError('failed-precondition', 'Sandbox list review status is restricted to staging publishing.');
    assertSandboxListReviewer(await firebaseAdmin.auth().getUser(actorUid), request.auth?.token.auth_time, true);
    return readSandboxListCommitReviewStatus(db, projectId, actorUid, request.data);
  }
);
const commandHandlers: DurableCommandHandlers = {
  resolveDurableDomain: (...args) => resolveDurableDomain(...args),
  async authorizeImageDeletionContinuation(...args) {
    const { authorizeImageDeletionContinuation } = await import('./images/activities');
    return authorizeImageDeletionContinuation(...args);
  },
};
export function commandServerDurableJob(actorUid: string, input: DurableJobCommand, authenticatedAt?: number) {
  return executeDurableJobCommand(actorUid, input, commandHandlers, authenticatedAt);
}
export const commandDurableJob = onCall<DurableJobCommand>(
  {
    ...options,
    timeoutSeconds: 180,
    secrets: [...new Set([...subsplashSecretsWithRuntimeAlerts, ...soundcloudSecretsWithRuntimeAlerts])],
  },
  (request) => commandServerDurableJob(uid(request), request.data, request.auth?.token.auth_time)
);
