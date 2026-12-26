import type { NextApiRequest, NextApiResponse } from 'next';
import firebaseAdmin from '../../../firebase/firebaseAdmin';
import { getFirebaseProjectId } from '../../../shared/firebaseProjectConfig';

export default async function youtubeAuth(req: NextApiRequest, res: NextApiResponse) {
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
  const host = getFirebaseProjectId() === 'urm-app-staging' ? 'moses-guest-staging' : 'moses-guest';
  const [response, pending] = await Promise.all([
    fetch(`https://${host}.upperroommedia.org/readyz`, { redirect: 'error', signal: AbortSignal.timeout(5000) })
      .then(async response => response.ok ? response.json() : null).catch(() => null),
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
