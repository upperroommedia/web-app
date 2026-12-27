import { initializePerformance, trace, type FirebasePerformance } from 'firebase/performance';
import firebase, { isEmulatorMode } from '../firebase/firebase';
import type { PageSample } from './pageTiming';

let monitor: FirebasePerformance | undefined;

export function reportPageTiming(sample: PageSample) {
  if (isEmulatorMode || firebase.options.projectId !== 'urm-app-staging') return;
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
