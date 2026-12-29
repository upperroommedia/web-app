import type { ReactNode } from 'react';
import { useLocation } from 'react-router';
import AdminDebugProvider from './context/user/AdminDebugProvider';
import { ProviderEnvironmentProvider } from './context/provider/ProviderEnvironmentContext';
import { AlgoliaSearchProvider } from './context/search/AlgoliaSearchContext';
import { AudioPlayerProvider } from './context/audio/audioPlayerContext';
import MediaPlayerComponent from './components/MediaPlayerComponent';

// Keep these providers mounted across workspace navigation. The login screen
// needs Firebase Auth, but has no dependency on Firestore, media or search.
export default function WorkspaceProviders({ children }: { children: ReactNode }) {
  // Account management has no publishing controls. All other routes, including
  // newly added pages, must still verify their provider mode before publishing.
  const { pathname } = useLocation();
  const browseOnly = /^\/admin\/(sermons|series)\/?$/.test(pathname);
  const accountOnly = /^\/(admin\/users|profile)\/?$/.test(pathname);
  return (
    <AdminDebugProvider>
      <ProviderEnvironmentProvider enabled={!accountOnly} defer={browseOnly}>
        <AlgoliaSearchProvider>
          <AudioPlayerProvider>
            <MediaPlayerComponent>{children}</MediaPlayerComponent>
          </AudioPlayerProvider>
        </AlgoliaSearchProvider>
      </ProviderEnvironmentProvider>
    </AdminDebugProvider>
  );
}
