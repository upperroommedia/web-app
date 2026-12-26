import { createHash } from 'node:crypto';
import type { AddIntroOutroInputType } from './addIntroOutro/types';

export const PROCESS_AUDIO_FILE_TASK_QUEUE_NAME = 'processaudiofiletask';
export const PROCESS_AUDIO_YOUTUBE_TASK_QUEUE_NAME = 'processaudioyoutubetask';
export const PROCESS_AUDIO_LOCK_TTL_MS = 30 * 60 * 1000;
export const PROCESS_AUDIO_QUEUE_CLAIM_TTL_MS = 60 * 1000;
export const PROCESS_AUDIO_REQUESTS_PATH = 'processAudioRequests';
export const PROCESS_AUDIO_LOCKS_PATH = 'processAudioLocks';
export const PROCESS_AUDIO_QUEUE_CLAIMS_PATH = 'processAudioQueueClaims';
export const PROCESS_AUDIO_QUEUES_PATH = 'processAudioQueues';
// Only outstanding deliveries are indexed. The canonical payload stays on the request.
export const MOSES_PENDING_PATH = `${PROCESS_AUDIO_QUEUES_PATH}/youtube/mosesPending`;
export const YOUTUBE_QUEUE_STATE_PATH = `${PROCESS_AUDIO_QUEUES_PATH}/youtube/state`;
export const YOUTUBE_QUEUE_DEFERRED_PATH = `${PROCESS_AUDIO_QUEUES_PATH}/youtube/deferred`;
export const YOUTUBE_BROWSER_FALLBACK_STATE_PATH = `${PROCESS_AUDIO_QUEUES_PATH}/youtube/browserFallback`;
export const YOUTUBE_BROWSER_FALLBACK_LEASE_PATH = `${YOUTUBE_BROWSER_FALLBACK_STATE_PATH}/profileLease`;
export const YOUTUBE_BROWSER_FALLBACK_BLOCKER_REASON = 'browser_fallback_unavailable';

export const PROCESS_AUDIO_DEFERRED_DISPOSITIONS = {
  WAITING_FOR_YOUTUBE_AUTH: 'WAITING_FOR_YOUTUBE_AUTH',
} as const;

export type ProcessAudioDeferredDisposition =
  (typeof PROCESS_AUDIO_DEFERRED_DISPOSITIONS)[keyof typeof PROCESS_AUDIO_DEFERRED_DISPOSITIONS];
export type ProcessAudioDependencyScope = 'authenticated_session' | 'guest_provider';
export type YouTubeSuccessfulAcquisitionAuthority = 'public_provider' | 'cookie_provider' | 'browser_fallback';

export interface YouTubeAcquisitionEvidence {
  attemptedModes: Array<'public_provider' | 'cookie_provider' | 'browser_fallback'>;
  guestFailureClass?: string;
  authenticatedFailureClass?: string;
  browserFallbackFailureClass?: string;
  terminalFailureClass?: 'account_required_content';
  requiresAuthenticationRecovery: boolean;
}

export type YouTubeFailureDisposition =
  | {
      action: 'defer';
      code: ProcessAudioDeferredDisposition;
      dependencyScope: 'authenticated_session';
      retryable: true;
    }
  | {
      action: 'task_retry';
      retryable: true;
    }
  | {
      action: 'post_live_retry';
      retryable: true;
    }
  | {
      action: 'terminal';
      code: 'account_required_content';
      retryable: false;
    };

export const getYouTubeFailureDisposition = (evidence: YouTubeAcquisitionEvidence): YouTubeFailureDisposition => {
  if (evidence.terminalFailureClass === 'account_required_content') {
    return {
      action: 'terminal',
      code: evidence.terminalFailureClass,
      retryable: false,
    };
  }

  if (evidence.requiresAuthenticationRecovery) {
    return {
      action: 'defer',
      code: PROCESS_AUDIO_DEFERRED_DISPOSITIONS.WAITING_FOR_YOUTUBE_AUTH,
      dependencyScope: 'authenticated_session',
      retryable: true,
    };
  }

  if (evidence.guestFailureClass === 'post_live_archive_not_ready') {
    return { action: 'post_live_retry', retryable: true };
  }

  return { action: 'task_retry', retryable: true };
};

export type ProcessAudioSourceType = 'youtube' | 'storage';
export type ProcessAudioTaskQueueName =
  | typeof PROCESS_AUDIO_FILE_TASK_QUEUE_NAME
  | typeof PROCESS_AUDIO_YOUTUBE_TASK_QUEUE_NAME;
export type YouTubeQueueProbeMode = 'cookie_provider' | 'browser_fallback';

export type YouTubeQueueProbeStatus =
  | 'idle'
  | 'blocked'
  | 'probing'
  | 'waiting_for_auth_required_request'
  | 'probe_succeeded'
  | 'probe_failed';

export type YouTubeDeferredDrainOutcome = 'not_attempted' | 'succeeded' | 'partial_failure';

export interface NormalizedProcessAudioRequest {
  sermonId: string;
  sourceType: ProcessAudioSourceType;
  sourceValue: string;
  startTime: number;
  duration: number;
  deleteOriginal: boolean;
  skipTranscode: boolean;
  introUrl: string | null;
  outroUrl: string | null;
}

export interface MosesGuestPilotMarker {
  eventId: string;
  taskId: string;
  queuedAt: string;
  requestVersion: string;
}

export function getMosesGuestPilotSelection(env: NodeJS.ProcessEnv) {
  const sermonId = env.PROCESS_AUDIO_MOSES_GUEST_PILOT_SERMON_ID;
  const notBefore = env.PROCESS_AUDIO_MOSES_GUEST_PILOT_NOT_BEFORE;
  const videoId = env.MOSES_GUEST_AUDIO_VIDEO_IDS;
  if (env.MOSES_GUEST_AUDIO_ENABLED !== 'true' ||
      !sermonId || !/^[A-Za-z0-9_-]{1,128}$/u.test(sermonId) ||
      !videoId || videoId.length !== 11 || !/^[A-Za-z0-9_-]+$/u.test(videoId) ||
      !notBefore || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(notBefore) ||
      !Number.isFinite(Date.parse(notBefore)) || new Date(notBefore).toISOString() !== notBefore) return null;
  return { sermonId, videoId, notBefore };
}

export interface StoredProcessAudioRequestState {
  mosesGuestPilot?: MosesGuestPilotMarker | null;
  mosesGuestPilotIntent?: MosesGuestPilotMarker | null;
  sermonId: string;
  sourceType: ProcessAudioSourceType;
  currentPayload: AddIntroOutroInputType | null;
  currentRequestVersion: string | null;
  queuedTaskId: string | null;
  queuedAt: string | null;
  runningRequestId: string | null;
  runningTaskId: string | null;
  runningRequestVersion: string | null;
  runningAt: string | null;
  nextPayload: AddIntroOutroInputType | null;
  nextRequestVersion: string | null;
  nextUpdatedAt: string | null;
  deferredAt: string | null;
  transientRetryReason?: string | null;
  transientRetryCount?: number;
  transientRetryNextRunAt?: string | null;
  transientRetryLastFailureMessage?: string | null;
  authenticatedDeferralAttemptCount?: number;
  lastSuccessfulYouTubeAcquisitionAuthority?: YouTubeSuccessfulAcquisitionAuthority | null;
  lastSuccessfulYouTubeAcquisitionRequestVersion?: string | null;
  lastCompletedRequestVersion?: string | null;
  lastCompletedAt?: string | null;
  updatedAt: string;
}

export interface StoredDeferredYouTubeRequest {
  sermonId: string;
  payload: AddIntroOutroInputType;
  requestVersion: string;
  deferredAt: string;
  reason: string;
  probeMode: YouTubeQueueProbeMode;
  blockerEpisodeId: string | null;
  lastFailureClass: string | null;
  disposition: ProcessAudioDeferredDisposition;
  dependencyScope: ProcessAudioDependencyScope;
  lastFailureMessage?: string | null;
  attemptCount?: number;
  dispatchGeneration?: number;
}

export type LegacyStoredDeferredYouTubeRequest = Omit<
  StoredDeferredYouTubeRequest,
  'disposition' | 'dependencyScope'
> & {
  disposition?: ProcessAudioDeferredDisposition;
  dependencyScope?: ProcessAudioDependencyScope;
};

export const normalizeStoredDeferredYouTubeRequest = (
  entry: LegacyStoredDeferredYouTubeRequest
): StoredDeferredYouTubeRequest => ({
  ...entry,
  disposition: entry.disposition ?? PROCESS_AUDIO_DEFERRED_DISPOSITIONS.WAITING_FOR_YOUTUBE_AUTH,
  dependencyScope: entry.dependencyScope ?? 'authenticated_session',
});

export interface StoredYouTubeQueueState {
  blocked: boolean;
  blockerReason: string | null;
  blockedAt: string | null;
  blockerEpisodeId: string | null;
  probeMode: YouTubeQueueProbeMode | null;
  probeStatus: YouTubeQueueProbeStatus;
  probeTaskSermonId: string | null;
  probeRequestVersion: string | null;
  probeStartedAt: string | null;
  probeDispatchReservationId?: string | null;
  probeLastSucceededAt: string | null;
  probeLastFailedAt: string | null;
  probeLastFailureClass: string | null;
  probeLastFailureMessage: string | null;
  alertSentAt: string | null;
  alertReservationId?: string | null;
  deferredYouTubeTaskCount: number;
  lastAttemptedAuthRecoveryGeneration?: string | null;
  lastDrainAttemptedAt?: string | null;
  lastSuccessfulDrainAt?: string | null;
  lastDrainOutcome?: YouTubeDeferredDrainOutcome;
  lastDrainAttemptedCount?: number;
  lastDrainSucceededCount?: number;
}

export const getProcessAudioSourceType = (payload: AddIntroOutroInputType): ProcessAudioSourceType => {
  return 'youtubeUrl' in payload ? 'youtube' : 'storage';
};

export const getProcessAudioTaskQueueNameForSource = (
  sourceType: ProcessAudioSourceType
): ProcessAudioTaskQueueName => {
  return sourceType === 'youtube' ? PROCESS_AUDIO_YOUTUBE_TASK_QUEUE_NAME : PROCESS_AUDIO_FILE_TASK_QUEUE_NAME;
};

export const getProcessAudioTaskQueueName = (payload: AddIntroOutroInputType): ProcessAudioTaskQueueName => {
  return getProcessAudioTaskQueueNameForSource(getProcessAudioSourceType(payload));
};

export const normalizeProcessAudioRequest = (payload: AddIntroOutroInputType): NormalizedProcessAudioRequest => {
  return {
    sermonId: payload.id,
    sourceType: getProcessAudioSourceType(payload),
    sourceValue: 'youtubeUrl' in payload ? payload.youtubeUrl : payload.storageFilePath,
    startTime: payload.startTime,
    duration: payload.duration,
    deleteOriginal: payload.deleteOriginal ?? false,
    skipTranscode: payload.skipTranscode ?? false,
    introUrl: payload.introUrl ?? null,
    outroUrl: payload.outroUrl ?? null,
  };
};

export const sanitizeProcessAudioPayload = (payload: AddIntroOutroInputType): AddIntroOutroInputType => {
  const basePayload = {
    id: payload.id,
    startTime: payload.startTime,
    duration: payload.duration,
    deleteOriginal: payload.deleteOriginal ?? false,
    skipTranscode: payload.skipTranscode ?? false,
  };

  const introOutro =
    typeof payload.introUrl === 'string' || typeof payload.outroUrl === 'string'
      ? {
          ...(typeof payload.introUrl === 'string' ? { introUrl: payload.introUrl } : {}),
          ...(typeof payload.outroUrl === 'string' ? { outroUrl: payload.outroUrl } : {}),
        }
      : {};

  if ('youtubeUrl' in payload) {
    return {
      ...basePayload,
      ...introOutro,
      youtubeUrl: payload.youtubeUrl,
    };
  }

  return {
    ...basePayload,
    ...introOutro,
    storageFilePath: payload.storageFilePath,
  };
};

export const computeProcessAudioRequestVersion = (payload: AddIntroOutroInputType): string => {
  const normalized = normalizeProcessAudioRequest(payload);
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
};

export const computeProcessAudioTaskId = (
  sermonId: string,
  requestVersion: string,
  enqueueToken?: string | null
): string => {
  const sermonHash = createHash('sha256').update(sermonId).digest('hex').slice(0, 8);
  const enqueueHash = enqueueToken ? `-${createHash('sha256').update(enqueueToken).digest('hex').slice(0, 8)}` : '';
  return `pa-${sermonHash}-${requestVersion}${enqueueHash}`;
};

export const buildInitialYouTubeQueueState = (): StoredYouTubeQueueState => ({
  blocked: false,
  blockerReason: null,
  blockedAt: null,
  blockerEpisodeId: null,
  probeMode: null,
  probeStatus: 'idle',
  probeTaskSermonId: null,
  probeRequestVersion: null,
  probeStartedAt: null,
  probeDispatchReservationId: null,
  probeLastSucceededAt: null,
  probeLastFailedAt: null,
  probeLastFailureClass: null,
  probeLastFailureMessage: null,
  alertSentAt: null,
  deferredYouTubeTaskCount: 0,
  lastDrainAttemptedAt: null,
  lastSuccessfulDrainAt: null,
  lastDrainOutcome: 'not_attempted',
  lastDrainAttemptedCount: 0,
  lastDrainSucceededCount: 0,
});

export const isProcessAudioLockActive = (value: unknown, now: number = Date.now()): boolean => {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const acquiredAt = (value as { acquiredAt?: unknown }).acquiredAt;
  return typeof acquiredAt === 'number' && acquiredAt > 0 && now - acquiredAt <= PROCESS_AUDIO_LOCK_TTL_MS;
};
