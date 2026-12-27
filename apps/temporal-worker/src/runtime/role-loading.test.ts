import firebaseAdmin from '@upperroom/shared/firebase/firebaseAdmin';
import { createRuntimeActivities } from './activities';

// These factories must never be evaluated, even transitively, on an
// orchestration-only cold start. Do not replace them with harmless stubs.
jest.mock('../activities/email', () => {
  throw new Error('Unexpected SMTP dependency');
});
jest.mock('../activities/search', () => {
  throw new Error('Unexpected search dependency');
});
jest.mock('../../../process-audio/src/temporal/activities', () => {
  throw new Error('Unexpected audio dependency');
});
jest.mock('../../../../functions/src/temporal/images/activities', () => {
  throw new Error('Unexpected image dependency');
});

test('staging orchestration can complete ordinary work without other roles or their clients', () => {
  const app = firebaseAdmin.app();
  const options = { ...app.options, projectId: 'urm-app-staging' };
  const project = jest.spyOn(app, 'options', 'get').mockReturnValue(options);
  try {
    const { queues } = createRuntimeActivities(options.projectId, ['urm-orchestration']);
    expect(Object.keys(queues)).toEqual(['urm-orchestration']);
    const effects = Object.keys(queues['urm-orchestration']);
    expect(effects).toEqual(
      expect.arrayContaining([
        'beginDurableJob',
        'finishDurableJob',
        'loadPublishingPlan',
        'readMediaCompletion',
        'registerMediaObserver',
        'validateAccountOperation',
        'resolveLatestBundleJob',
        'ensurePublishingMedia',
      ])
    );
    for (const name of [
      'beginDurableCleanup',
      'beginDurableReview',
      'compilePublishingCriticalRepairEvidence',
      'requestMediaCancellation',
      'acquireMedia',
      'deliverEmail',
      'syncSearchDocument',
      'uploadImageBytes',
    ]) {
      expect(effects).not.toContain(name);
    }
  } finally {
    project.mockRestore();
  }
});
