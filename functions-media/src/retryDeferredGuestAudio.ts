import { randomUUID } from 'node:crypto';
import { GoogleAuth } from 'google-auth-library';
import { getFunctions } from 'firebase-admin/functions';
import type { Database } from 'firebase-admin/database';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { sermonStatusType } from '@upperroom/shared/types/SermonTypes';
import { MOSES_BACKLOG_FENCES_PATH } from '@upperroom/contracts/mosesDeferredRecovery';
import {
  MOSES_PENDING_PATH, PROCESS_AUDIO_LOCKS_PATH, PROCESS_AUDIO_REQUESTS_PATH, PROCESS_AUDIO_YOUTUBE_TASK_QUEUE_NAME,
  YOUTUBE_QUEUE_DEFERRED_PATH, computeProcessAudioRequestVersion, computeProcessAudioTaskId, isProcessAudioLockActive,
  type StoredProcessAudioRequestState,
} from '@upperroom/contracts/processAudioQueue';
import type { AddIntroOutroInputType } from '@upperroom/contracts/addIntroOutro/types';
import { functionsSentryDsnSecret } from '../../functions/src/sentry';
import { getProcessAudioTargetUri } from './processAudioService';
import { withProcessAudioQueueClaim } from './processAudioQueueStore';

interface ReconcileDependencies {
  database: Database;
  taskExists: (taskId: string) => Promise<boolean>;
  readStatus: (sermonId: string) => Promise<sermonStatusType | undefined>;
  enqueue: (data: AddIntroOutroInputType, taskId: string) => Promise<void>;
}

// Reuse the same claim as edits and worker admission. A task name can be tombstoned
// after a successful HTTP response, so each recovered delivery gets a fresh ID.
export async function reconcileMosesRequest(id: string, observed: string, deps: ReconcileDependencies) {
  const { database } = deps;
  return withProcessAudioQueueClaim(database, id, 'moses-wake:' + randomUUID(), async () => {
    const pendingPath = `${MOSES_PENDING_PATH}/${id}`;
    const requestPath = `${PROCESS_AUDIO_REQUESTS_PATH}/${id}`;
    const [pending, request, lock, fence, reservation] = await Promise.all([
      database.ref(pendingPath).get(), database.ref(requestPath).get(), database.ref(`${PROCESS_AUDIO_LOCKS_PATH}/${id}`).get(),
      database.ref(`${MOSES_BACKLOG_FENCES_PATH}/${id}`).get(),
      database.ref(`${YOUTUBE_QUEUE_DEFERRED_PATH}/${id}/mosesRecoveryReservation`).get(),
    ]);
    if (pending.val() !== observed || isProcessAudioLockActive(lock.val()) || fence.exists() || reservation.exists()) return;
    const row = request.val() as StoredProcessAudioRequestState | null;
    if (!row || row.queuedTaskId !== observed) {
      await pending.ref.remove();
      return;
    }
    const data = row.currentPayload;
    if (!data || data.id !== id || !('youtubeUrl' in data) || row.deferredAt || row.mosesGuestPilot || row.mosesGuestPilotIntent ||
        row.currentRequestVersion !== computeProcessAudioRequestVersion(data)) {
      logger.error('Moses queue entry failed identity validation', { sermonId: id });
      return;
    }
    if (await deps.taskExists(observed)) return;
    const status = await deps.readStatus(id);
    if (status !== sermonStatusType.PENDING && status !== sermonStatusType.PROCESSING) {
      await pending.ref.remove();
      return;
    }

    const taskId = computeProcessAudioTaskId(id, row.currentRequestVersion, randomUUID());
    const now = new Date().toISOString();
    await database.ref().update({
      [pendingPath]: taskId,
      [requestPath]: {
        ...row, queuedTaskId: taskId, queuedAt: now, updatedAt: now,
        runningRequestId: null, runningTaskId: null, runningRequestVersion: null, runningAt: null,
        nextPayload: null, nextRequestVersion: null, nextUpdatedAt: null,
      },
    });
    await deps.enqueue(data, taskId);
    logger.info('Restored missing Moses audio delivery', { sermonId: id, taskId });
  });
}

export default onSchedule({
  secrets: [functionsSentryDsnSecret], schedule: 'every 5 minutes', region: 'us-central1',
  maxInstances: 1, concurrency: 1, retryCount: 0, timeoutSeconds: 240,
}, async () => {
  const project = process.env.GCLOUD_PROJECT;
  if ((project !== 'urm-app' && project !== 'urm-app-staging') || process.env.FUNCTIONS_EMULATOR ||
      firebaseAdmin.app().options.projectId !== project) return;
  const database = firebaseAdmin.database();
  const entries = (await database.ref(MOSES_PENDING_PATH).get()).val() as Record<string, string> | null;
  if (!entries) return;
  const origin = project === 'urm-app' ? 'https://moses-guest.upperroommedia.org' : 'https://moses-guest-staging.upperroommedia.org';
  const ready = await fetch(origin + '/readyz', { signal: AbortSignal.timeout(5000), redirect: 'error' }).catch(() => null);
  const health = ready?.ok ? await ready.json() as { service?: string; ready?: boolean; busy?: boolean } : null;
  if (health?.service !== 'moses-guest' || !health.ready || health.busy !== false) {
    logger.info('Waiting for Moses readiness', { pending: Object.keys(entries).length });
    return;
  }
  const client = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient();
  const queueName = PROCESS_AUDIO_YOUTUBE_TASK_QUEUE_NAME;
  const queue = getFunctions().taskQueue<AddIntroOutroInputType>(queueName);
  const deps: ReconcileDependencies = {
    database,
    taskExists: async taskId => {
      const response = await client.request({
        url: `https://cloudtasks.googleapis.com/v2/projects/${project}/locations/us-central1/queues/${queueName}/tasks/${encodeURIComponent(taskId)}`,
        timeout: 5000, validateStatus: status => status === 200 || status === 404,
      });
      return response.status === 200;
    },
    readStatus: async id => (await firebaseAdmin.firestore().doc('sermons/' + id).get()).get('status.audioStatus'),
    enqueue: (data, id) => queue.enqueue(data, { id, uri: getProcessAudioTargetUri('youtube'), dispatchDeadlineSeconds: 1800 }),
  };
  for (const [id, taskId] of Object.entries(entries)) {
    try {
      await reconcileMosesRequest(id, taskId, deps);
    } catch {
      // Never log a provider response that might contain signed media URLs.
      logger.error('Moses delivery retained for next reconciliation', { sermonId: id, taskId });
    }
  }
});
