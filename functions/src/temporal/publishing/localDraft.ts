import { FieldValue, type Firestore, type Transaction } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import type { DurableEntityRef, DurableJobKind } from '@upperroom/contracts/temporal';
import { getSeriesSubtitleFromPublishedCount } from '../../helpers/seriesHelpers';

/** Only called with normalized, allowlisted fields and server-resolved image references.
 * Read the authoritative link and owner in the admission transaction. A concurrent link
 * forces a retry and routes the edit back through the provider workflow. */
export async function prepareLocalDraft(
  tx: Transaction,
  db: Firestore,
  {
    kind,
    entity,
    payload,
    actorUid,
    role,
    hasHistory,
  }: {
    kind: DurableJobKind;
    entity: DurableEntityRef;
    payload: Record<string, unknown>;
    actorUid: string;
    role: string;
    hasHistory: boolean;
  }
) {
  const creating = kind === 'series.create' || kind === 'list.create';
  const series = entity.type === 'series';
  if (!creating && kind !== 'series.update' && kind !== 'list.update') return;
  const input = payload.input as Record<string, unknown>;
  if (creating && input.skipSubsplash !== true) return;
  const ref = db.collection(series ? 'series' : 'lists').doc(entity.id);
  const current = await tx.get(ref);
  if (creating) {
    if (hasHistory || current.exists)
      throw new HttpsError('already-exists', 'This ID is already in use. Refresh before creating a new draft.');
  } else {
    if (!current.exists) throw new HttpsError('not-found', 'The draft no longer exists.');
    if (series && role !== 'admin' && current.get('ownerId') !== actorUid)
      throw new HttpsError('permission-denied', 'You do not own this series.');
    // Never treat a linked entity, continuation, or inconsistent state as a new draft.
    if (
      current.get('subsplashId') ||
      (series && (current.get('status') !== 'draft' || current.get('publishedItemCount'))) ||
      (!series &&
        (current.get('isRootList') !== true ||
          current.get('rootListId') !== entity.id ||
          current.get('overflowDepth') !== 0 ||
          current.get('moreSermonsRef')))
    )
      return;
  }
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) return;
  if (series && input.summary != null && typeof input.summary !== 'string')
    throw new HttpsError('invalid-argument', 'Expected a text summary.');
  const images = Array.isArray(input.images) ? input.images.filter((image) => image?.id && image?.type) : undefined;
  const summary = typeof input.summary === 'string' ? input.summary.trim() : '';
  const local = (input.localList ?? {}) as Record<string, unknown>;
  const now = Date.now();
  const edits = { name: title, ...(images ? { images } : {}) };
  const data = series
    ? {
        ...edits,
        ...(creating
          ? {
              id: entity.id,
              ownerId: actorUid,
              images: images ?? [],
              subtitle: getSeriesSubtitleFromPublishedCount(0),
              status: 'draft',
              itemCount: 0,
              publishedItemCount: 0,
              subsplashId: '',
              createdAt: FieldValue.serverTimestamp(),
            }
          : {}),
        ...(summary ? { summary } : creating ? {} : { summary: FieldValue.delete() }),
        updatedAt: FieldValue.serverTimestamp(),
      }
    : {
        ...local,
        ...edits,
        ...(creating
          ? {
              id: entity.id,
              images: images ?? [],
              type: local.type ?? 'series',
              overflowBehavior: local.overflowBehavior ?? 'CREATENEWLIST',
              isRootList: true,
              rootListId: entity.id,
              overflowDepth: 0,
              createdAtMillis: now,
            }
          : {}),
        updatedAtMillis: now,
      };
  return {
    write: () => {
      if (creating) tx.create(ref, data);
      else tx.update(ref, data);
    },
  };
}
