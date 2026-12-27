import { createHash } from 'node:crypto';
import { ApplicationFailure } from '@temporalio/common';
import type { Firestore } from 'firebase-admin/firestore';
import type { MediaActivities, MediaJobRef } from './types';

export const matchesMediaRef = (left: MediaJobRef | undefined, right: MediaJobRef) =>
  left?.jobId === right.jobId &&
  left.projectId === right.projectId &&
  left.revision === right.revision &&
  left.requestVersion === right.requestVersion;

// Reading a dependency must not construct a renderer, storage client or native media worker.
export function mediaDocuments(db: Firestore, projectId: string, recovery?: { readonly operationId: string }) {
  const requestDoc = (ref: MediaJobRef) => db.collection('temporalMediaRequests').doc(ref.jobId);
  const stateDoc = (ref: MediaJobRef) => db.collection('temporalMediaState').doc(ref.sermonId);
  const sermonDoc = (ref: MediaJobRef) => db.collection('sermons').doc(ref.sermonId);
  const validRef = (ref: MediaJobRef) => {
    if (
      ref.projectId !== projectId ||
      (recovery &&
        (ref.jobId !== 'media-recovery-' + recovery.operationId || ref.sermonId !== ref.jobId || ref.revision !== 1)) ||
      !/^[A-Za-z0-9_-]+$/.test(ref.jobId) ||
      !/^[A-Za-z0-9_-]+$/.test(ref.sermonId) ||
      !/^[a-f0-9]{16}$/.test(ref.requestVersion) ||
      !Number.isSafeInteger(ref.revision) ||
      ref.revision < 1
    )
      throw ApplicationFailure.nonRetryable('Invalid media job reference', 'INVALID_MEDIA_REFERENCE');
  };
  const observers: Pick<MediaActivities, 'registerMediaObserver' | 'readMediaObservers' | 'readMediaCompletion'> = {
    registerMediaObserver: async (ref, workflowId) => {
      validRef(ref);
      if (typeof workflowId !== 'string' || !workflowId || workflowId.length > 1024)
        throw ApplicationFailure.nonRetryable('Invalid media observer reference', 'INVALID_MEDIA_OBSERVER');
      const id = createHash('sha256').update(workflowId).digest('hex');
      await requestDoc(ref).collection('observers').doc(id).set({ workflowId });
    },
    readMediaObservers: async (ref) => {
      validRef(ref);
      const observers = await requestDoc(ref).collection('observers').limit(100).get();
      return observers.docs
        .map((document) => document.get('workflowId'))
        .filter((value): value is string => typeof value === 'string');
    },
    readMediaCompletion: async (ref) => {
      validRef(ref);
      const [job, state, sermon] = await Promise.all([
        db.collection('durableJobs').doc(ref.jobId).get(),
        stateDoc(ref).get(),
        sermonDoc(ref).get(),
      ]);
      const status = job.get('state');
      if (status === 'succeeded') {
        // A newer revision must never be mistaken for this parent's required audio result.
        if (sermon.get('audioArtifacts.jobId') !== ref.jobId || !matchesMediaRef(state.get('ref'), ref))
          return { kind: 'superseded' };
        return { kind: 'succeeded' };
      }
      if (status === 'failed' || status === 'cancelled' || status === 'superseded') return { kind: status };
      return { kind: 'pending' };
    },
  };
  return { requestDoc, stateDoc, sermonDoc, validRef, observers };
}
