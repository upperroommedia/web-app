import type { ReactNode } from 'react';
import AdminDebugProvider from './context/user/AdminDebugProvider';
import { ProviderEnvironmentProvider } from './context/provider/ProviderEnvironmentContext';
import { AlgoliaSearchProvider } from './context/search/AlgoliaSearchContext';
import { AudioPlayerProvider } from './context/audio/audioPlayerContext';
import MediaPlayerComponent from './components/MediaPlayerComponent';

// Keep these providers mounted across workspace navigation. The login screen
// needs Firebase Auth, but has no dependency on Firestore, media or search.
export default function WorkspaceProviders({ children }: { children: ReactNode }) {
  return (
    <AdminDebugProvider>
      <ProviderEnvironmentProvider>
        <AlgoliaSearchProvider>
          <AudioPlayerProvider>
            <MediaPlayerComponent>{children}</MediaPlayerComponent>
          </AudioPlayerProvider>
        </AlgoliaSearchProvider>
      </ProviderEnvironmentProvider>
    </AdminDebugProvider>
  );
}
