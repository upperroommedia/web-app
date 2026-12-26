import { randomUUID } from 'node:crypto';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { logger } from 'firebase-functions/v2';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { sermonStatusType } from '@upperroom/shared/types/SermonTypes';
import { functionsSentryDsnSecret } from '../../functions/src/sentry';
import { getProcessAudioTargetUri } from './processAudioService';
import { beginYouTubeQueueProbe } from './processAudioQueueStore';

// A failed Hetzner session can stay unhealthy for days. Give the independent
// guest downloader one more delivery without asserting that cookies recovered.
export default onSchedule({
  secrets: [functionsSentryDsnSecret],
  schedule: 'every 5 minutes', region: 'us-central1', maxInstances: 1, concurrency: 1, retryCount: 0,
}, async () => {
  const targetUri = getProcessAudioTargetUri('youtube');
  if (process.env.GCLOUD_PROJECT !== 'urm-app' || process.env.FUNCTIONS_EMULATOR ||
      firebaseAdmin.app().options.projectId !== 'urm-app' ||
      targetUri !== 'https://yt-worker.upperroommedia.org/process-audio') return;

  await beginYouTubeQueueProbe({
    database: firebaseAdmin.database(), targetUri, ownerId: 'guest-retry:' + randomUUID(), probeMode: 'cookie_provider',
    guestRetry: async payload => {
      const doc = await firebaseAdmin.firestore().doc('sermons/' + payload.id).get();
      if (!doc.exists || doc.get('status.audioStatus') !== sermonStatusType.PENDING ||
          !('youtubeUrl' in payload) || doc.get('youtubeUrl')?.trim() !== payload.youtubeUrl ||
          doc.get('sourceStartTime') !== payload.startTime || doc.get('trimDurationSeconds') !== payload.duration) return false;
      const response = await fetch('https://moses-guest.upperroommedia.org/readyz', {
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!response.ok) return false;
      const health = await response.json() as { service?: string; ready?: boolean; busy?: boolean };
      if (health.service !== 'moses-guest' || health.ready !== true || health.busy !== false) return false;
      logger.info('Selected first YouTube deferral for guest retry', { sermonId: payload.id });
      return true;
    },
  });
});
