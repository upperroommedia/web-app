import { providerPayloadFingerprint } from './providerReceipts';

/** Subsplash keeps a deleted list row readable by its ID. The GET answers 200
 * with a deleted_at date instead of 404, and the row leaves its list. */
export interface ListRowSoftDeletion {
  deletedAt: string;
  sourceListId: string;
}
export const LIST_ROW_SOFT_DELETION_PROOF = 'authenticated_fixed_id_get_list_row_deleted_at';

/** Undefined unless this body itself proves that this exact row was deleted. */
export function readListRowSoftDeletion(body: Record<string, any>, rowId: string): ListRowSoftDeletion | undefined {
  const deletedAt = body.deleted_at,
    sourceListId = body._embedded?.['source-list']?.id;
  if (
    body.id !== rowId ||
    body.app_key !== '9XTSHD' ||
    typeof sourceListId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,256}$/.test(sourceListId) ||
    typeof deletedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(deletedAt)
  )
    return undefined;
  const parsed = new Date(deletedAt);
  // Date accepts and rolls over days such as February 30.
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== deletedAt.slice(0, 19))
    return undefined;
  return { deletedAt, sourceListId };
}

/** The step of each row DELETE names the row and binds the list it was sent for. */
export const deletesRowFromList = (steps: readonly string[] | undefined, rowId: string, listId: string): boolean => {
  const suffix = `:${rowId}:${providerPayloadFingerprint({ id: rowId, listId })}`;
  return (steps ?? []).some((step) => step.endsWith(suffix) || step === `sermon-delete-row:${listId}:${rowId}`);
};
