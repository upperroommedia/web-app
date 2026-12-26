import type { Firestore, Transaction, QueryDocumentSnapshot } from 'firebase-admin/firestore';
import type { DurableJobRef } from '@upperroom/contracts/temporal';
import {
  PROVIDER_MUTATION_SESSIONS,
  providerMutationFingerprint,
  validateProviderMutationOriginalCompletion,
} from './providerMutationGuard';

/** Join only the original account/media mutation with a verified original PATCH completion.
 * A lost response, a different actor, or an unrelated active job remains outside this path. */
export async function ownsAcknowledgedTagReadback(
  tx: Transaction,
  db: Firestore,
  ref: DurableJobRef,
  sermonId: string,
  kind: string
): Promise<boolean> {
  const marker = await tx.get(db.doc('durableJobIntents/' + ref.jobId + '/publishingCheckpoints/tagReadback'));
  if (!marker.exists || marker.get('state') !== 'awaiting_readback' || marker.get('jobId') !== ref.jobId) return false;
  const step = kind === 'sermon.publish' ? 'upload-tags' : 'subsplash-metadata';
  const operation =
    'durable:' +
    ref.projectId +
    ':' +
    ref.jobId +
    ':' +
    sermonId +
    (step === 'upload-tags' ? ':subsplash-create:tags' : ':metadata');
  if (marker.get('operation') !== operation) return false;
  if (step === 'upload-tags' && marker.get('step') === 'legacy-upload-tags') {
    const [original, sermon] = await Promise.all([
      tx.get(db.doc('subsplashPendingUploadTags/' + sermonId)),
      tx.get(db.doc('sermons/' + sermonId)),
    ]);
    const media = marker.get('mediaId');
    const target = { provider: 'subsplash', account: 'app:9XTSHD', resourceType: 'media', resourceId: media };
    return (
      original.get('mediaItemId') === media &&
      sermon.get('subsplashId') === media &&
      original.get('state') === 'acknowledged' &&
      original.get('durable') === true &&
      original.get('adoptedByJobId') === ref.jobId &&
      Array.isArray(original.get('expectedTags')) &&
      marker.get('fingerprint') ===
        providerMutationFingerprint([
          'PATCH',
          { target, body: { id: media, app_key: '9XTSHD', tags: original.get('expectedTags') } },
        ])
    );
  }
  if (marker.get('step') !== step) return false;
  const scope = { ...ref, operation },
    id = providerMutationFingerprint(scope);
  const session = db.collection(PROVIDER_MUTATION_SESSIONS).doc(id);
  const [held, claim, sermon] = await Promise.all([
    tx.get(session),
    tx.get(session.collection('requests').doc(providerMutationFingerprint(step))),
    tx.get(db.doc('sermons/' + sermonId)),
  ]);
  const resources = held.get('resources');
  if (
    held.get('state') !== 'active' ||
    providerMutationFingerprint(held.get('scope')) !== id ||
    !Array.isArray(resources) ||
    !resources.some(
      (r) =>
        r.provider === 'subsplash' &&
        r.account === 'app:9XTSHD' &&
        r.resourceType === 'media' &&
        r.resourceId === marker.get('mediaId') &&
        r.resourceId === sermon.get('subsplashId')
    ) ||
    claim.get('state') !== 'acknowledged' ||
    claim.get('method') !== 'PATCH' ||
    claim.get('step') !== step ||
    claim.get('fingerprint') !== marker.get('fingerprint')
  )
    return false;
  await validateProviderMutationOriginalCompletion(tx, { db, id, scope, resources }, [claim as QueryDocumentSnapshot]);
  return true;
}
