import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import Snackbar from '@mui/material/Snackbar';
import { useAdminDebug } from '../context/user/AdminDebugContext';
import { GuideContext, type LibraryTab } from './GuideContext';
import { invitationFor, releasesFor, type Guide, type Role } from './catalog';

const GuideLibrary = lazy(() => import('./GuideLibrary'));

interface Props {
  uid: string;
  role: Role;
  createdAt?: string;
  path: string;
  children: ReactNode;
}

function browserVersion(key: string) {
  try {
    const value = Number(localStorage.getItem(key));
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

async function progressRef(uid: string, role: Role) {
  const { default: db, doc, setDoc, getDoc } = await import('../firebase/firestore');
  const ref = doc(db, 'walkthroughPreferences', uid, 'roles', role);
  return {
    read: async () => (await getDoc(ref)).data()?.dismissedThrough,
    write: (version: number) => setDoc(ref, { dismissedThrough: version }),
  };
}

// The layout keys this provider by account and role. Neither a late read nor a
// materialized walkthrough from another account may follow the viewer.
export default function GuideProvider({ uid, role, createdAt, path, children }: Props) {
  const debug = useAdminDebug();
  const [seen, setSeen] = useState<number>();
  const [library, setLibrary] = useState<LibraryTab>();
  const [preview, setPreview] = useState<Role>();
  const [playing, setPlaying] = useState<{ guide: Guide; path: string; preview?: Role }>();
  const [stage, setStage] = useState<{ screen?: string; showMenu?: boolean }>({});
  const [failed, setFailed] = useState(false);
  const key = 'urm.guides.' + encodeURIComponent(uid) + '.' + role;
  const latest = releasesFor(role)[0].version;
  const canPreview = role === 'admin' && debug.enabled;
  const invite = seen === undefined ? undefined : invitationFor(role, seen, createdAt);

  useEffect(() => {
    let live = true;
    const local = browserVersion(key);
    const remember = (n: number) => {
      if (live) setSeen((previous) => Math.max(previous ?? 0, n));
    };
    if (local >= latest) remember(local);
    else if (uid) {
      void progressRef(uid, role)
        .then((ref) => ref.read())
        .then((version) => {
          const current = Number.isSafeInteger(version) ? Math.max(local, version) : local;
          remember(current);
          if (live && current > local) localStorage.setItem(key, String(current));
        })
        .catch(() => remember(local));
    }
    function onChange(event: StorageEvent) {
      if (event.key === key) remember(browserVersion(key));
    }
    window.addEventListener('storage', onChange);
    return () => {
      live = false;
      window.removeEventListener('storage', onChange);
    };
  }, [key, latest, uid, role]);

  function dismiss() {
    if (seen !== undefined && seen >= latest) return;
    setSeen(latest);
    try {
      localStorage.setItem(key, String(latest));
    } catch {
      /* Private browsing can disable storage. */
    }
    void progressRef(uid, role)
      .then((ref) => ref.write(latest))
      .catch(() => {
        // A saved local dismissal still works if the preference service is unavailable.
      });
  }

  useEffect(() => {
    if (!canPreview) setPreview(undefined);
  }, [canPreview]);
  useEffect(() => {
    if (!playing) return;
    if (playing.path !== path || (playing.preview && !canPreview)) {
      setPlaying(undefined);
      setLibrary(undefined);
      return;
    }
    let disposed = false;
    let stop: (() => void) | undefined;
    void import('./tour')
      .then(({ startTour }) => {
        if (disposed) return;
        stop = startTour(
          playing.guide,
          Boolean(playing.preview),
          () => {
            if (!disposed) setPlaying(undefined);
          },
          setStage
        );
      })
      .catch(() => {
        if (!disposed) {
          setFailed(true);
          setPlaying(undefined);
        }
      });
    return () => {
      disposed = true;
      stop?.();
      setStage({});
    };
  }, [playing, path, canPreview]);

  function start(guide: Guide, previewRole?: Role) {
    if (!previewRole) dismiss();
    setPlaying({ guide, path, preview: previewRole });
  }
  const activePreview = canPreview ? preview : undefined;
  return (
    <GuideContext.Provider
      value={{
        ...stage,
        invite,
        dismiss,
        start: (guide) => start(guide),
        browse: (tab) => {
          setPreview(undefined);
          setLibrary(tab);
          if (tab === 'updates') dismiss();
        },
      }}
    >
      {children}
      {library && !playing && (
        <Suspense fallback={null}>
          <GuideLibrary
            role={role}
            preview={activePreview}
            onPreview={canPreview ? setPreview : undefined}
            tab={library}
            onTab={(tab) => {
              setLibrary(tab);
              if (tab === 'updates' && !activePreview) dismiss();
            }}
            onStart={(guide) => start(guide, activePreview)}
            onClose={() => {
              setLibrary(undefined);
              setPreview(undefined);
            }}
          />
        </Suspense>
      )}
      <Snackbar
        open={failed}
        onClose={() => setFailed(false)}
        autoHideDuration={5000}
        message="Couldn't open the walkthrough. Please try again from Guides & updates."
      />
    </GuideContext.Provider>
  );
}
