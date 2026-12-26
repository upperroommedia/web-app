import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import firestore, { doc, onSnapshot, setDoc } from '../../firebase/firestore';
import { AdminDebugContext } from './AdminDebugContext';
import useAuth from './UserContext';

interface Preference {
  uid: string;
  enabled: boolean;
  error?: string;
}

export default function AdminDebugProvider({ children }: { children: ReactNode }) {
  const { user, loading } = useAuth();
  const uid = !loading && user?.isAdmin() ? user.uid : undefined;
  const [confirmed, setConfirmed] = useState<Preference>();
  const [write, setWrite] = useState<{ uid: string; saving: boolean; error?: string }>();

  useEffect(() => {
    setConfirmed(undefined);
    setWrite(undefined);
    if (!uid) return;
    return onSnapshot(
      doc(firestore, 'adminPreferences', uid),
      { includeMetadataChanges: true },
      (snapshot) => {
        // A local cache hit or an unconfirmed opt-in cannot enable diagnostics.
        if (snapshot.metadata.hasPendingWrites) return;
        setConfirmed({
          uid,
          enabled: !snapshot.metadata.fromCache && snapshot.data()?.debugMode === true,
          error: snapshot.metadata.fromCache ? 'Connect to the network to load debug mode.' : undefined,
        });
      },
      () => setConfirmed({ uid, enabled: false, error: 'Could not load debug mode. Reload to try again.' })
    );
  }, [uid]);

  const save = useCallback(
    async (enabled: boolean) => {
      if (!uid) return;
      setWrite({ uid, saving: true });
      try {
        await setDoc(doc(firestore, 'adminPreferences', uid), { debugMode: enabled });
        setWrite((previous) => (previous?.uid === uid ? undefined : previous));
      } catch {
        setWrite((previous) =>
          previous?.uid === uid
            ? { uid, saving: false, error: 'Could not save debug mode. Please try again.' }
            : previous
        );
      }
    },
    [uid]
  );

  const preference = useMemo(() => {
    const current = uid && confirmed?.uid === uid ? confirmed : undefined;
    const pending = uid && write?.uid === uid ? write : undefined;
    return {
      enabled: current?.enabled ?? false,
      loading: Boolean(uid && !current),
      saving: pending?.saving ?? false,
      error: current?.error ?? pending?.error,
      save,
    };
  }, [confirmed, save, uid, write]);

  return <AdminDebugContext.Provider value={preference}>{children}</AdminDebugContext.Provider>;
}
