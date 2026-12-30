import { randomBytes } from 'node:crypto';
import { matchesMosesRendererHealth } from '@upperroom/shared/shared/mosesRenderer';
import { onRequest, type Request } from 'firebase-functions/v2/https';
import type { Response } from 'express';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { getFirebaseProjectId } from '@upperroom/shared/shared/firebaseProjectConfig';

async function temporalStatus() {
  const status = { source: 'temporal', ready: false, busy: false, checkedAt: null, outstanding: null };
  const db = firebaseAdmin.firestore();
  const [control, state] = await db.getAll(db.doc('_control/temporalRelease'), db.doc('_control/temporalReleaseState'));
  const current = control.data();
  const checkpoint = state.data();
  const binding = checkpoint?.mediaRenderBinding;
  if (
    !current ||
    current.admission !== 'open' ||
    current.domains?.media?.admission !== 'open' ||
    current.domains.media.owner !== 'temporal' ||
    !checkpoint ||
    checkpoint.releaseId !== current.releaseId ||
    checkpoint.controlRevision !== current.revision ||
    !['open', 'complete'].includes(checkpoint.phase) ||
    !binding ||
    !/^[a-f0-9-]{36}$/.test(binding.releaseId) ||
    !/^[a-f0-9]{40}$/.test(binding.compatibilityCommit) ||
    binding.youtubeRenderPolicy !== 'moses-only' ||
    binding.workerBuildId !== binding.compatibilityCommit
  ) {
    return { ...status, paused: true };
  }
  const activation = (await db.doc('_control/temporalMosesYouTubeActivation-' + binding.releaseId).get()).data();
  if (
    !activation ||
    activation.releaseId !== binding.releaseId ||
    activation.commit !== binding.compatibilityCommit ||
    activation.target !== 'moses' ||
    activation.mode !== 'enabled' ||
    activation.guestOnly !== true ||
    typeof activation.runtimeId !== 'string' ||
    !activation.runtimeId
  )
    return status;
  const challenge = randomBytes(32).toString('hex');
  const url = new URL('https://yt-moses-staging.upperroommedia.org/healthz');
  url.searchParams.set('releaseChallenge', challenge);
  const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) });
  if (!response.ok) return status;
  const ready = matchesMosesRendererHealth(
    await response.json(),
    challenge,
    activation.runtimeId,
    'process-audio-hetzner@staging-' + binding.compatibilityCommit
  );
  return { ...status, ready, checkedAt: new Date().toISOString() };
}

export async function youtubeAuth(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed.' });
  }
  const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
  if (!bearer) return res.status(401).json({ error: 'Sign in to continue.' });
  try {
    const claims = await firebaseAdmin.auth().verifyIdToken(bearer, true);
    const currentUser = await firebaseAdmin.auth().getUser(claims.uid);
    if (currentUser.disabled || currentUser.customClaims?.role !== 'admin') {
      return res.status(403).json({ error: 'Admin access required.' });
    }
  } catch {
    return res.status(401).json({ error: 'Your session expired. Sign in again.' });
  }
  if (req.method !== 'GET') return res.status(410).json({ error: 'Remote YouTube login has been retired.' });
  if (getFirebaseProjectId() === 'urm-app-staging') {
    try {
      return res.status(200).json(await temporalStatus());
    } catch {
      return res.status(503).json({ error: 'Could not check the staging renderer.' });
    }
  }
  if (getFirebaseProjectId() !== 'urm-app') {
    return res.status(503).json({ error: 'No renderer configured for this project.' });
  }
  const host = 'moses-guest';
  const [response, pending] = await Promise.all([
    fetch(`https://${host}.upperroommedia.org/readyz`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
      .then(async (response) => (response.ok ? response.json() : null))
      .catch(() => null),
    firebaseAdmin.database().ref('processAudioQueues/youtube/mosesPending').get(),
  ]);
  const connected = response?.service === 'moses-guest';
  return res.status(200).json({
    ready: connected && response.ready === true,
    busy: connected && response.busy === true,
    checkedAt: connected ? response.youtube?.checkedAt ?? null : null,
    outstanding: pending.numChildren(),
  });
}

export const youtubeauthstatus = onRequest(
  { region: 'us-central1', minInstances: 0, timeoutSeconds: 30 },
  async (req, res) => {
    await youtubeAuth(req, res);
  }
);
