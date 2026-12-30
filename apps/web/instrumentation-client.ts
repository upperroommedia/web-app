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

// Capture errors from the first render, then start the masked recorder on
// interaction or after the page has had time to render. StrictMode can remount.
let replayStarted = false;
export function scheduleReplay() {
  if (
    replayStarted ||
    !webSentryConfig.enabled ||
    !(webSentryConfig.replaysOnErrorSampleRate || webSentryConfig.replaysSessionSampleRate)
  )
    return;
  const cleanup = () => {
    window.clearTimeout(timer);
    window.removeEventListener('pointerdown', start);
    window.removeEventListener('keydown', start);
  };
  const start = () => {
    cleanup();
    if (replayStarted) return;
    replayStarted = true;
    void import('./sentryReplay').then(({ startReplay }) => startReplay()).catch(Sentry.captureException);
  };
  const timer = window.setTimeout(start, 5000);
  window.addEventListener('pointerdown', start, { passive: true });
  window.addEventListener('keydown', start);
  return cleanup;
}
