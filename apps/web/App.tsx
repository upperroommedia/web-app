import './styles/globals.css';
import AppLoading from './components/AppLoading';
import { Outlet, useMatches, useMatch } from 'react-router';
import { UserProvider } from './context/user/UserContext';
import { ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import Box from '@mui/material/Box';
import React, { lazy, Suspense, useEffect, useMemo } from 'react';
import { ThemeProvider as NextThemesProvider, useTheme } from 'next-themes';
import { darkTheme, lightTheme } from './styles/theme';
import { UsageNotice } from './components/UsageNotice';
import { trackPresses } from './utils/usage';
import { scheduleReplay } from './instrumentation-client';
import { installConsoleErrorCapture } from './utils/reportHandledError';
import { useHydratedTheme } from './hooks/useHydratedTheme';
import { browserAlgoliaAppId } from './utils/algolia/browserSearch';

const WorkspaceProviders = lazy(() => import('./WorkspaceProviders'));

export type PageLayout = React.ComponentType<{ children: React.ReactNode }>;

function AppContent() {
  const layout = useMatches().at(-1)?.handle as { PageLayout?: PageLayout } | undefined;
  const Layout = layout?.PageLayout ?? React.Fragment;
  const login = useMatch('/login');
  const { resolvedTheme } = useTheme();

  const displayTheme = useHydratedTheme(resolvedTheme);

  // Apply the preferred theme after hydration without withholding page content.
  const muiTheme = useMemo(() => {
    return displayTheme === 'light' ? lightTheme : darkTheme;
  }, [displayTheme]);

  const page = (
    <Box
      sx={{
        width: '100%',
        display: 'flex',
        flexDirection: 'column',
        flexGrow: 1,
        minHeight: '100vh',
        '@supports (height: 100dvh)': { minHeight: '100dvh' },
        pl: 'env(safe-area-inset-left, 0px)',
        pr: 'env(safe-area-inset-right, 0px)',
        bgcolor: 'background.default',
      }}
    >
      <Layout>
        <Outlet />
      </Layout>
    </Box>
  );
  return (
    <MuiThemeProvider theme={muiTheme}>
      <CssBaseline />
      {!login && <UsageNotice />}
      {login ? (
        page
      ) : (
        <Suspense fallback={<AppLoading />}>
          <WorkspaceProviders>{page}</WorkspaceProviders>
        </Suspense>
      )}
    </MuiThemeProvider>
  );
}

function App() {
  const algoliaAppId = browserAlgoliaAppId;

  useEffect(trackPresses, []);
  useEffect(() => {
    installConsoleErrorCapture();
    return scheduleReplay();
  }, []);

  return (
    <>
      {algoliaAppId && (
        <link rel="preconnect" href={`https://${algoliaAppId}-dsn.algolia.net`} crossOrigin="anonymous" />
      )}
      <UserProvider>
        <NextThemesProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
          <AppContent />
        </NextThemesProvider>
      </UserProvider>
    </>
  );
}

export default App;
