import './styles/globals.css';
import { Outlet, useMatches } from 'react-router';
import { ProviderEnvironmentProvider } from './context/provider/ProviderEnvironmentContext';
import AdminDebugProvider from './context/user/AdminDebugProvider';
import { UserProvider } from './context/user/UserContext';
import { ThemeProvider as MuiThemeProvider } from '@mui/material/styles';
import CssBaseline from '@mui/material/CssBaseline';
import Box from '@mui/material/Box';
import React, { useEffect, useMemo } from 'react';
import { AudioPlayerProvider } from './context/audio/audioPlayerContext';
import { ThemeProvider as NextThemesProvider, useTheme } from 'next-themes';
import { darkTheme, lightTheme } from './styles/theme';
import { AlgoliaSearchProvider } from './context/search/AlgoliaSearchContext';
import { installConsoleErrorCapture } from './utils/reportHandledError';
import { useHydratedTheme } from './hooks/useHydratedTheme';
import { browserAlgoliaAppId } from './utils/algolia/browserSearch';

import MediaPlayerComponent from './components/MediaPlayerComponent';

export type PageLayout = React.ComponentType<{ children: React.ReactNode }>;

function AppContent() {
  const layout = useMatches().at(-1)?.handle as { PageLayout?: PageLayout } | undefined;
  const Layout = layout?.PageLayout ?? React.Fragment;
  const { resolvedTheme } = useTheme();

  const displayTheme = useHydratedTheme(resolvedTheme);

  // Apply the preferred theme after hydration without withholding page content.
  const muiTheme = useMemo(() => {
    return displayTheme === 'light' ? lightTheme : darkTheme;
  }, [displayTheme]);

  return (
    <MuiThemeProvider theme={muiTheme}>
      <CssBaseline />
      <AudioPlayerProvider>
        <MediaPlayerComponent>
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
        </MediaPlayerComponent>
      </AudioPlayerProvider>
    </MuiThemeProvider>
  );
}

function App() {
  const algoliaAppId = browserAlgoliaAppId;

  useEffect(() => {
    installConsoleErrorCapture();
  }, []);

  return (
    <>
      {algoliaAppId && (
        <link rel="preconnect" href={`https://${algoliaAppId}-dsn.algolia.net`} crossOrigin="anonymous" />
      )}
      <UserProvider>
        <AdminDebugProvider>
          <ProviderEnvironmentProvider>
            <NextThemesProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
              <AlgoliaSearchProvider>
                <AppContent />
              </AlgoliaSearchProvider>
            </NextThemesProvider>
          </ProviderEnvironmentProvider>
        </AdminDebugProvider>
      </UserProvider>
    </>
  );
}

export default App;
