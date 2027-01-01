import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import { logger } from 'firebase-functions/v2';
import { isEqual } from 'lodash';
import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { List } from '@upperroom/shared/types/List';
import { canonicalMirrorPatch, reconcileCurrentCanonicalMirrors } from '../currentCanonicalMirrors';
import handleError from '../../handleError';

const listOnUpdate = onDocumentUpdated({ document: 'lists/{listId}', retry: true }, async (event) => {
  const change = event.data;
  const { listId } = event.params;

  if (!change) {
    logger.error('Change object is undefined');
    return;
  }

  logger.log('listOnUpdate triggered for: ', listId);
  const originalList = change.before.data() as List;
  const updatedList = change.after.data() as List;
  const firestore = firebaseAdmin.firestore();

  const {
    /* eslint-disable @typescript-eslint/no-unused-vars */
    count: _countBefore,
    logicalCount: _logicalCountBefore,
    updatedAtMillis: _updatedAtMillisBefore,
    /* eslint-enable @typescript-eslint/no-unused-vars */
    ...originalListNoCountOrUpdatedAt
  } = originalList;
  const {
    /* eslint-disable @typescript-eslint/no-unused-vars */
    count: _countAfter,
    logicalCount: _logicalCountAfter,
    updatedAtMillis: _updatedAtMillisAfter,
    /* eslint-enable @typescript-eslint/no-unused-vars */
    ...updatedListNoCountOrUpdatedAt
  } = updatedList;
  const onlyCountsUpdated = isEqual(originalListNoCountOrUpdatedAt, updatedListNoCountOrUpdatedAt);
  logger.debug('Original list: ', originalList);
  logger.debug('Updated list: ', updatedList);
  if (onlyCountsUpdated) {
    logger.log(`Only counts or updatedAtMillis changed for ${listId}. Returning early`);
    return;
  }
  try {
    await reconcileCurrentCanonicalMirrors(firestore, {
      sourcePath: `lists/${listId}`,
      collectionGroup: 'sermonLists',
      id: listId,
      parentCollection: 'sermons',
      // Nothing reads a list's logicalCount from its memberships. Copying it there
      // rewrote every membership of the list, and re-ran its listener, on each publish.
      project: ({ logicalCount: _logicalCount, ...canonical }, mirror) =>
        canonicalMirrorPatch(canonical, mirror, [
          'subsplashId',
          'moreSermonsRef',
          'manualOverflowRowId',
          'manualOverflowTargetSubsplashId',
          'isMoreSermonsList',
          'isRootList',
          'rootListId',
          'overflowDepth',
          'listTagAndPosition',
          'hasOverflowPages',
          'maxListSize',
        ]),
    });
  } catch (error) {
    throw handleError(error);
  }
});

export default listOnUpdate;
