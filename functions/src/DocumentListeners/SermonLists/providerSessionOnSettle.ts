import { onDocumentUpdated } from 'firebase-functions/v2/firestore';
import handleError from '../../handleError';
import { runOwedMembershipSyncs } from './syncMembershipInvariants';

/** A committed, aborted or repaired session no longer owns its lists. */
const providerSessionOnSettle = onDocumentUpdated(
  { document: 'temporalProviderMutationSessions/{sessionId}', retry: true },
  async (event) => {
    if (!event.data || event.data.before.get('state') !== 'active' || event.data.after.get('state') === 'active')
      return;
    try {
      await runOwedMembershipSyncs(event.data.after.ref);
    } catch (error) {
      throw handleError(error);
    }
  }
);

export default providerSessionOnSettle;
