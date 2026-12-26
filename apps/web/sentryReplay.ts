import { addIntegration, replayIntegration } from '@sentry/react';

export function startReplay() {
  addIntegration(replayIntegration({ maskAllText: true, blockAllMedia: true }));
}
