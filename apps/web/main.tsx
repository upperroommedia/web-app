import './instrumentation-client';
import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider, useRouteError } from 'react-router';
import * as Sentry from '@sentry/react';
import App from './App';
import { routes } from './routing/routes';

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

const router = createBrowserRouter([
  {
    path: '/',
    Component: App,
    ErrorBoundary: RouteError,
    HydrateFallback: () => (
      <div className="app-loading" role="status">
        Loading Upper Room Media…
      </div>
    ),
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

const root = document.getElementById('root')!;
document.querySelector('[data-shell-title]')?.remove();
createRoot(root).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>
);
