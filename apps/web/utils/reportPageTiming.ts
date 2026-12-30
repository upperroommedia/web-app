import { getInstallations, getToken } from 'firebase/installations';
import { initializePerformance, trace, type FirebasePerformance } from 'firebase/performance';
import firebase, { isEmulatorMode } from '../firebase/firebase';
import type { PageSample } from './pageTiming';

let monitor: FirebasePerformance | undefined;

export async function reportPageTiming(sample: PageSample, isCurrent: () => boolean) {
  const project = firebase.options.projectId;
  if (
    isEmulatorMode ||
    (project !== 'urm-app-staging' && project !== 'urm-app') ||
    project !== process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID
  )
    return;
  // Performance starts its own token lookup with a detached promise. Finish
  // registration first so a cancelled navigation rejects only our awaited call.
  if (!monitor) {
    try {
      await getToken(getInstallations(firebase));
    } catch {
      return;
    }
  }
  if (!isCurrent() || document.hidden) return;
  // Opt in to our bounded, aggregate timings only. Automatic resource logging
  // would also observe arbitrary image URLs and entity routes.
  monitor ??= initializePerformance(firebase, { instrumentationEnabled: false, dataCollectionEnabled: false });
  // Firebase also consumes arbitrary User Timing measures when custom collection is enabled.
  // Open collection only for our synchronous record call.
  monitor.dataCollectionEnabled = true;
  try {
    trace(monitor, sample.name).record(sample.start, sample.duration, {
      attributes: sample.attributes,
      metrics: sample.metrics,
    });
  } finally {
    monitor.dataCollectionEnabled = false;
  }
}
