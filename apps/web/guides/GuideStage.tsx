import { lazy, Suspense, useContext, type ReactNode } from 'react';
import { Routes, Route } from 'react-router';
import { GuideContext } from './GuideContext';

// Render the real protected pages under the current account. Scope navigation to
// the tour so the original route, unsaved form and selected File stay mounted.
const RequestRoleChange = lazy(() => import('../components/RequestUploadPrivalige'));
const Upload = lazy(() => import('../pages/index'));
const Sermons = lazy(() => import('../pages/admin/sermons'));
const Sermon = lazy(() => import('../pages/admin/sermons/[sermonId]'));
const Users = lazy(() => import('../pages/admin/users'));

export default function GuideStage({ children }: { children: ReactNode }) {
  const { screen } = useContext(GuideContext);
  return (
    <>
      <div style={{ display: screen ? 'none' : 'contents' }}>{children}</div>
      {screen && (
        <div data-tour-page={screen}>
          <Suspense fallback={<span role="status">Opening walkthrough…</span>}>
            {screen === 'access' ? (
              <RequestRoleChange preview />
            ) : (
              <Routes location={screen}>
                <Route path="/" element={<Upload />} />
                <Route path="/admin/sermons" element={<Sermons />} />
                <Route path="/admin/sermons/:sermonId" element={<Sermon />} />
                <Route path="/admin/users" element={<Users />} />
              </Routes>
            )}
          </Suspense>
        </div>
      )}
    </>
  );
}
