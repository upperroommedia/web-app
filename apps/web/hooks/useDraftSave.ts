import { useEffect, useRef, useState } from 'react';
import type { DurableAdmissionReceipt } from '@upperroom/contracts/temporal';
import firestore, { doc, getDocFromServer, type FirestoreDataConverter } from '../firebase/firestore';
import { useDurableJob } from './useDurableJobs';

type Save = { id: string; jobId: string; committed: boolean };

/** A receipt can represent a completed local write or an accepted provider operation.
 * Never turn an acknowledgement into a selectable item before reading the saved record. */
export function useDraftSave<T>(
  collection: 'series' | 'lists',
  converter: FirestoreDataConverter<T>,
  onSaved: (value: T) => void
) {
  const [save, setSave] = useState<Save>();
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const latest = useRef(onSaved);
  useEffect(() => {
    latest.current = onSaved;
  }, [onSaved]);
  const { job, error, stale } = useDurableJob(save && !save.committed ? save.jobId : undefined);
  const confirmed = save?.committed || (!stale && job?.state === 'succeeded' && job.entity.id === save?.id);
  const stopped = job && ['failed', 'cancelled', 'superseded'].includes(job.state);
  useEffect(() => {
    if (!save || !confirmed) return;
    let active = true;
    void getDocFromServer(doc(firestore, collection, save.id).withConverter(converter))
      .then((snapshot) => {
        if (!active) return;
        if (!snapshot.exists()) {
          setRefreshFailed(true);
          return;
        }
        setSave(undefined);
        latest.current(snapshot.data());
      })
      .catch(() => {
        if (active) setRefreshFailed(true);
      });
    return () => {
      active = false;
    };
  }, [save, confirmed, collection, converter, attempt]);
  return {
    record(id: string, receipt: DurableAdmissionReceipt) {
      const key = collection === 'series' ? 'seriesId' : 'listId';
      const committed = receipt.clientResult?.alreadyComplete === true && receipt.clientResult[key] === id;
      setRefreshFailed(false);
      setSave({ id, jobId: receipt.jobId, committed });
    },
    reset() {
      setSave(undefined);
      setRefreshFailed(false);
    },
    retryRead() {
      setRefreshFailed(false);
      setAttempt((count) => count + 1);
    },
    refreshFailed,
    busy: Boolean(save),
    queuedId: save && !save.committed ? save.id : undefined,
    label: refreshFailed ? 'Retry refresh' : stopped ? 'Task stopped' : confirmed ? 'Saved' : 'In progress',
    message: refreshFailed
      ? 'Saved, but the latest version could not be loaded. Retry the refresh without submitting again.'
      : stopped
      ? 'The task stopped. Review its status below.'
      : error || (confirmed ? 'Saved. Loading the latest version…' : 'Work is in progress. You can close this dialog.'),
    warning: Boolean(error || stopped || refreshFailed),
  };
}
