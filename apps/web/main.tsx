import { beginVisit, phase } from './utils/pageTiming';
import './instrumentation-client';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider, useRouteError } from 'react-router';
import * as Sentry from '@sentry/react';
import App from './App';
import AppLoading from './components/AppLoading';
import auth from './firebase/auth';
import { initialLogin } from './routing/initialRoute';
import { routes } from './routing/routes';
import { trackPage } from './utils/usage';

function RouteError() {
  const error = useRouteError();
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);
  return (
    <main role="alert">
      <h1>We couldn’t load this page</h1>
      <button onClick={() => window.location.reload()}>Reload</button>
    </main>
  );
}

async function start() {
  const entry = performance.now();
  const login = initialLogin(window.location);
  if (login) {
    // Firebase resolves redirect sign-ins and restores IndexedDB sessions first.
    // If restore fails, let the existing auth boundary handle it.
    try {
      await auth.authStateReady();
      if (!auth.currentUser) window.history.replaceState(window.history.state, '', login);
    } catch (error) {
      Sentry.captureException(error);
    }
  }
  beginVisit(window.location.pathname, entry);
  if (login) phase('auth_restore');
  const router = createBrowserRouter([
    {
      path: '/',
      Component: App,
      ErrorBoundary: RouteError,
      HydrateFallback: AppLoading,
      children: [
        ...routes,
        { path: '/admin', element: <Navigate replace to="/admin/sermons" /> },
        { path: '/uploader', element: <Navigate replace to="/" /> },
        {
          path: '*',
          element: (
            <main>
              <h1>Page not found</h1>
              <a href="/">Return home</a>
            </main>
          ),
        },
      ],
    },
  ]);

  let key = router.state.location.key;
  let shown: string | undefined;
  const showPage = ({ initialized, navigation, location, matches }: typeof router.state) => {
    if (!initialized || navigation.state !== 'idle' || location.pathname === shown) return;
    shown = location.pathname;
    trackPage(matches.at(-1)?.route.path ?? '*');
  };
  showPage(router.state);
  router.subscribe((state) => {
    showPage(state);
    const target = state.navigation.location ?? state.location;
    if (target.key !== key) {
      key = target.key;
      beginVisit(target.pathname);
    }
    if (state.initialized && state.navigation.state === 'idle') phase('route_code');
  });

  const root = document.getElementById('root')!;
  document.querySelector('[data-shell-title]')?.remove();
  createRoot(root).render(
    <StrictMode>
      <RouterProvider router={router} />
    </StrictMode>
  );
}

void start();
