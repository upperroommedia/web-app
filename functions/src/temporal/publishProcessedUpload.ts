import { isDeepStrictEqual } from 'node:util';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { submitServerDurableJob, temporalProjectId } from './bridge';

const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id);
const maxHandoffAgeMs = 30 * 60 * 1000;

function review(): never {
  throw new HttpsError('failed-precondition', 'Review the processed sermon before publishing.');
}

/** Created only by the audio success transaction. Re-read private records on every delivery.
 * Admit the regular publishing workflow under the uploader's current identity, never a system principal. */
export async function admitProcessedUpload(mediaJobId: string): Promise<void> {
  const db = firebaseAdmin.firestore();
  const projectId = temporalProjectId();
  const ref = db.collection('temporalUploadPublications').doc(mediaJobId);
  const ticket = (await ref.get()).data();
  if (!ticket || ticket.state !== 'pending') return;
  const { actorUid, sourceJobId, sermonId } = ticket;
  if (
    ticket.projectId !== projectId ||
    ticket.mediaJobId !== mediaJobId ||
    !validId(sourceJobId) ||
    !validId(sermonId) ||
    typeof actorUid !== 'string' ||
    !actorUid ||
    actorUid.startsWith('system:')
  )
    throw new Error('Invalid automatic publication identity');
  const sessionRef = db.collection('durableUploadSessions').doc(sourceJobId);
  const sermonRef = db.collection('sermons').doc(sermonId);
  try {
    if (
      ticket.cancelRequested ||
      !Number.isFinite(ticket.createdAt) ||
      Date.now() - ticket.createdAt >= maxHandoffAgeMs
    )
      review();
    const selection = (await sessionRef.get()).get('payload.publication');
    if (!selection || !Array.isArray(selection.listIds) || selection.listIds.length > 100) review();
    const listIds = [...new Set<string>(selection.listIds)].sort();
    const seriesId = selection.seriesId;
    await submitServerDurableJob(
      {
        actorUid,
        requestId: 'upload-publish:' + mediaJobId,
        kind: 'sermon.publish',
        entity: { type: 'sermon', id: sermonId },
        // Never replay against an edit, a manual publish or an unpublish.
        expectedGeneration: 0,
        payload: { destinations: { listIds, ...(seriesId ? { seriesId } : {}), soundcloud: true } },
      },
      async (tx, publication) => {
        const [current, session, media, state, sermon, memberships, seriesItem] = await Promise.all([
          tx.get(ref),
          tx.get(sessionRef),
          tx.get(db.collection('durableJobs').doc(mediaJobId)),
          tx.get(db.collection('temporalMediaState').doc(sermonId)),
          tx.get(sermonRef),
          tx.get(sermonRef.collection('sermonLists').limit(101)),
          seriesId ? tx.get(db.collection('series').doc(seriesId).collection('seriesItems').doc(sermonId)) : undefined,
        ]);
        if (
          !isDeepStrictEqual(current.data(), ticket) ||
          session.get('state') !== 'confirmed' ||
          session.get('actorUid') !== actorUid ||
          session.get('projectId') !== projectId ||
          session.get('sermonId') !== sermonId ||
          session.get('mediaJobRef.jobId') !== mediaJobId ||
          !isDeepStrictEqual(session.get('payload.publication'), selection) ||
          media.get('kind') !== 'audio.process' ||
          media.get('state') !== 'succeeded' ||
          media.get('projectId') !== projectId ||
          media.get('entity.id') !== sermonId ||
          media.get('requestedBy') !== actorUid ||
          state.get('owner') !== 'temporal' ||
          state.get('cancellationJobId') === mediaJobId ||
          !isDeepStrictEqual(state.get('ref'), session.get('mediaJobRef')) ||
          !isDeepStrictEqual(state.get('completedRef'), session.get('mediaJobRef')) ||
          sermon.get('audioArtifacts.jobId') !== mediaJobId ||
          !sermon.get('audioArtifacts.finalPath') ||
          sermon.get('status.audioStatus') !== 'PROCESSED' ||
          sermon.get('uploaderId') !== actorUid ||
          sermon.get('automaticPublication') !== 'waiting' ||
          sermon.get('editedAtMillis') !== selection.editedAtMillis ||
          sermon.get('subsplashId') ||
          sermon.get('soundCloudTrackId') ||
          sermon.get('seriesId') !== seriesId ||
          (seriesId && (!seriesItem?.exists || seriesItem.get('publishedToSubsplash') !== false)) ||
          !isDeepStrictEqual(memberships.docs.map((doc) => doc.id).sort(), listIds) ||
          memberships.docs.some((doc) => doc.get('uploadStatus.status') !== 'NOT_UPLOADED')
        )
          review();

        // The publish receipt, normal dispatch outbox and handoff state commit together.
        return () => {
          tx.update(ref, { state: 'submitted', publicationJobId: publication.jobId, updatedAt: Date.now() });
        };
      }
    );
  } catch (error) {
    // Eventarc retries transport failures. Never turn a stale request into a later surprise publish.
    const permanent =
      error instanceof HttpsError &&
      [
        'permission-denied',
        'invalid-argument',
        'failed-precondition',
        'not-found',
        'already-exists',
        'aborted',
      ].includes(error.code);
    if (!permanent && Date.now() - ticket.createdAt < maxHandoffAgeMs) throw error;
    await db.runTransaction(async (tx) => {
      const [current, sermon] = await Promise.all([tx.get(ref), tx.get(sermonRef)]);
      if (current.get('state') !== 'pending') return;
      tx.update(ref, { state: 'review', updatedAt: Date.now() });
      if (sermon.get('automaticPublication') === 'waiting' && sermon.get('uploaderId') === actorUid)
        tx.update(sermonRef, { automaticPublication: 'review' });
    });
  }
}

export const publishProcessedUpload = onDocumentCreated(
  { document: 'temporalUploadPublications/{mediaJobId}', retry: true, minInstances: 0 },
  (event) => admitProcessedUpload(event.params.mediaJobId)
);
