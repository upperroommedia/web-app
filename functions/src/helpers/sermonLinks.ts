import type { DocumentData, DocumentReference, Firestore } from 'firebase-admin/firestore';
import { parseSubsplashShortCode, SERMON_LINKS, type SermonLink } from '@upperroom/shared/shared/subsplashShortLink';

export interface SubsplashItem {
  id: string;
  app_key?: unknown;
  short_code?: unknown;
  deleted_at?: unknown;
}

/** Undefined when the item has no usable public page. Deleted media items answered 404, but check both. */
export function sermonLink(item: SubsplashItem): SermonLink | undefined {
  const shortCode = item.deleted_at ? undefined : parseSubsplashShortCode(item.short_code);
  return shortCode ? { subsplashId: item.id, shortCode } : undefined;
}

export const sermonLinkRef = (db: Firestore, sermonId: string) => db.collection(SERMON_LINKS).doc(sermonId);

/**
 * Save the public page of a sermon's Subsplash item, in the same commit as the sermon's `subsplashId`.
 * It adds no read and cannot fail the publish. A record that names another item than the sermon does is
 * ignored by readers, so nothing has to clear it later.
 */
export function saveSermonLink(
  writer: { set(ref: DocumentReference, data: DocumentData): unknown },
  db: Firestore,
  sermonId: string,
  item: SubsplashItem
): void {
  const link = sermonLink(item);
  if (link) writer.set(sermonLinkRef(db, sermonId), link);
}
