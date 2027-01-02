import { FieldValue } from 'firebase-admin/firestore';
import type { DocumentSnapshot } from 'firebase-admin/firestore';
import {
  canonicalMirrorPatch,
  reconcileCurrentCanonicalMirrors,
  sermonDeletionInProgress,
} from '../currentCanonicalMirrors';
import { firestore } from 'firebase-functions/v2';
import { isEqual } from 'lodash';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { Sermon } from '@upperroom/shared/types/SermonTypes';
import handleError from '../../handleError';
import { algoliaSecretsWithRuntimeAlerts } from '../../algoliaSecrets';
import { waitForSermonToReachAlgolia } from '../../algoliaSyncSermon';

const firestoreAdmin = firebaseAdmin.firestore();

interface SearchSyncFields {
  searchPending?: boolean;
  searchIndexedAtMillis?: number;
  searchSyncError?: string;
  publishActivity?: unknown;
}

type SermonWithSearchSync = Sermon & SearchSyncFields;

const stripNonPropagatedFields = (sermon: SermonWithSearchSync) => {
  const {
    /* eslint-disable @typescript-eslint/no-unused-vars */
    numberOfLists: _numberOfLists,
    numberOfListsUploadedTo: _numberOfListsUploadedTo,
    searchPending: _searchPending,
    searchIndexedAtMillis: _searchIndexedAtMillis,
    searchSyncError: _searchSyncError,
    publishActivity: _publishActivity,
    /* eslint-enable @typescript-eslint/no-unused-vars */
    ...rest
  } = sermon;

  return rest;
};

const INDEX_TIMEOUT = 'Timed out waiting for Algolia to index the latest sermon version.';
const LATE_ACK_WINDOW_MS = 15 * 60_000;

// Only the transition into a timeout starts a retry stream. Use the original
// creation timestamp to prevent delayed events from following a reused ID.
async function acknowledgeAlgoliaSync(sermonId: string, timeoutSource?: DocumentSnapshot): Promise<boolean> {
  const sermonRef = firestoreAdmin.doc(`sermons/${sermonId}`);
  const source = await sermonRef.get();
  const sermon = source.data() as SermonWithSearchSync | undefined;
  if (!sermon?.searchPending) return false;
  if (
    timeoutSource &&
    (sermon.searchSyncError !== INDEX_TIMEOUT ||
      !timeoutSource.createTime ||
      !source.createTime?.isEqual(timeoutSource.createTime))
  )
    return false;

  const indexed = await waitForSermonToReachAlgolia({
    sermonId,
    editedAtMillis: sermon.editedAtMillis,
    ...(timeoutSource ? { singleAttempt: true } : {}),
  });
  // Redelivery must never write another timeout or enqueue another search job.
  if (!indexed && timeoutSource) return true;
  return firestoreAdmin.runTransaction(async (tx) => {
    const current = await tx.get(sermonRef);
    if (!current.exists || !current.get('searchPending')) return false;
    // Timestamp equality also fences same-millisecond edits and delete/recreate cycles.
    if (!sameSourceRevision(source, current)) return Boolean(timeoutSource);
    if (await sermonDeletionInProgress(tx, firestoreAdmin, sermonId)) return false;
    if (indexed) {
      tx.update(sermonRef, {
        searchPending: false,
        searchIndexedAtMillis: Date.now(),
        searchSyncError: FieldValue.delete(),
      });
    } else if (sermon.searchSyncError !== INDEX_TIMEOUT) {
      tx.update(sermonRef, { searchSyncError: INDEX_TIMEOUT });
    }
    return false;
  });
}

function sameSourceRevision(source: DocumentSnapshot, current: DocumentSnapshot): boolean {
  return (
    current.exists && Boolean(source.updateTime && current.updateTime && source.updateTime.isEqual(current.updateTime))
  );
}

const sermonWriteTrigger = firestore.onDocumentWritten(
  { document: 'sermons/{sermonId}', retry: true, secrets: algoliaSecretsWithRuntimeAlerts },
  async (event) => {
    const { sermonId } = event.params;

    const sermonBefore = event.data?.before.data() as SermonWithSearchSync | undefined;
    const sermonAfter = event.data?.after.data() as SermonWithSearchSync | undefined;
    let sermonBeforeNoCounts: Sermon | undefined = undefined;
    let sermonAfterNoCounts: Sermon | undefined = undefined;
    if (sermonBefore) {
      sermonBeforeNoCounts = stripNonPropagatedFields(sermonBefore);
    }
    if (sermonAfter) {
      sermonAfterNoCounts = stripNonPropagatedFields(sermonAfter);
    }
    // Canonical deletion and its frozen mirror inventory belong to the durable deletion operation.
    // Delayed delete events must never remove a recreated root or its descendants.
    if (!sermonAfter) return;
    if (sermonBefore && isEqual(sermonBeforeNoCounts, sermonAfterNoCounts)) {
      if (
        event.data &&
        sermonAfter.searchPending &&
        sermonAfter.searchSyncError === INDEX_TIMEOUT &&
        sermonBefore.searchSyncError !== INDEX_TIMEOUT
      ) {
        // Slow worker startup can exceed the synchronous poll. Let the existing
        // retry-enabled trigger back off between single reads, without sleeping
        // in a function or replaying mirror reconciliation.
        const pending = await acknowledgeAlgoliaSync(sermonId, event.data.after);
        const age = Date.now() - Date.parse(event.time);
        if (pending && age >= 0 && age < LATE_ACK_WINDOW_MS) throw new Error('Search acknowledgement pending');
      }
      return;
    }
    try {
      await reconcileCurrentCanonicalMirrors(firestoreAdmin, {
        sourcePath: `sermons/${sermonId}`,
        collectionGroup: 'listItems',
        id: sermonId,
        parentCollection: 'lists',
        project: (canonical, mirror) => {
          const current = stripNonPropagatedFields(canonical as SermonWithSearchSync);
          // New list item documents embed the sermon; retain placement/publication fields.
          if (mirror.type === 'sermon' && mirror.mediaItem) {
            // Some of these rows also hold their own copy of the track, which keeps it in use.
            const track = mirror.soundCloudTrackId !== undefined && !current.soundCloudTrackId;
            return {
              mediaItem: current,
              name: current.title,
              images: current.images,
              ...(track
                ? {
                    soundCloudTrackId: FieldValue.delete(),
                    soundCloudTrackUrl: FieldValue.delete(),
                    soundCloudPublication: FieldValue.delete(),
                  }
                : {}),
            };
          }
          return canonicalMirrorPatch(current, mirror, [
            'dateString',
            'trimDurationSeconds',
            'subsplashId',
            'audioSource',
            'audioArtifacts',
            'subsplashAudioUrl',
            'soundCloudTrackId',
            'soundCloudTrackUrl',
            'soundCloudPublication',
            'uploaderId',
            'approverId',
            'youtubeUrl',
            'seriesId',
          ]);
        },
      });
      await acknowledgeAlgoliaSync(sermonId);
    } catch (error) {
      throw handleError(error);
    }
  }
);

export default sermonWriteTrigger;
