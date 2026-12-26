import * as Sentry from '@sentry/react';
import { webSentryConfig, webTracePropagationTargets } from './sentry.shared';
import { shouldDropClientSentryEvent } from './utils/sentryNoise';

Sentry.init({
  ...webSentryConfig,
  beforeSend(event) {
    return shouldDropClientSentryEvent(event) ? null : event;
  },
  integrations: [Sentry.browserTracingIntegration()],
  tracePropagationTargets: webTracePropagationTargets,
});

// Preserve error reporting from the first render. Load the larger replay
// recorder separately so it cannot delay the sign-in screen.
if (webSentryConfig.enabled && (webSentryConfig.replaysOnErrorSampleRate || webSentryConfig.replaysSessionSampleRate)) {
  void import('./sentryReplay').then(({ startReplay }) => startReplay()).catch(Sentry.captureException);
}
