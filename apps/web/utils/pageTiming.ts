// No free-form labels, search strings, entity IDs, auth claims or request payloads.
const pages = {
  '/': 'upload',
  '/login': 'login',
  '/admin/series': 'series',
  '/admin/sermons': 'sermons',
} as const;
type Page = (typeof pages)[keyof typeof pages];
type Phase =
  | 'auth_restore'
  | 'route_code'
  | 'claims'
  | 'search_client'
  | 'search_hits'
  | 'list_query'
  | 'provider'
  | 'categories'
  | 'destination'
  | 'search_key';
type Milestone = 'ready' | 'form' | 'catalog' | 'publishing' | 'error';
export type PageSample = {
  name: string;
  start: number;
  duration: number;
  attributes: { navigation: 'document' | 'client'; outcome: 'content' | 'empty' | 'error' };
  metrics: Record<string, number>;
};

function pageFor(path: string) {
  const key = path.replace(/\/$/, '') || '/';
  return Object.hasOwn(pages, key) ? pages[key as keyof typeof pages] : undefined;
}

type Visit = {
  page: Page;
  start: number;
  navigation: 'document' | 'client';
  metrics: Record<string, number>;
  sent: Set<Milestone>;
};
let visit: Visit | undefined;

// Start before React draws. Document timings include downloading the entry point
// and restoring Auth. Client timings start when React Router starts navigating.
export function beginVisit(path: string, entry?: number) {
  const page = pageFor(path);
  visit = undefined;
  if (!page || typeof performance === 'undefined') return;
  const initial = entry !== undefined;
  visit = {
    page,
    start: initial ? 0 : performance.now(),
    navigation: initial ? 'document' : 'client',
    metrics: {},
    sent: new Set(),
  };
  if (initial) {
    visit.metrics.entry_ms = Math.round(entry);
    const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav) visit.metrics.ttfb_ms = Math.round(nav.responseStart);
  }
}

// All phase timestamps are offsets from the same start, never additive.
export function phase(name: Phase) {
  if (!visit) return;
  visit.metrics[name + '_ms'] ??= Math.round(performance.now() - visit.start);
}

// 1 = version-matched local data, 2 = immutable Storage object, 3 = legacy endpoint, 4 = Firestore recovery.
export function catalogSource(type: string, source: 1 | 2 | 3 | 4) {
  if (visit?.page !== 'upload') return;
  if (type === 'subtitles') visit.metrics.category_source = source;
  if (type === 'latest-list') visit.metrics.destination_source = source;
}

export function milestone(page: Page, point: Milestone, outcome: PageSample['attributes']['outcome'] = 'content') {
  const current = visit;
  if (!current || current.page !== page || current.sent.has(point)) return;
  current.sent.add(point);
  try {
    const { start, navigation } = current;
    const end = performance.now();
    const scripts = performance
      .getEntriesByType('resource')
      .filter(
        (r): r is PerformanceResourceTiming =>
          r.startTime >= start && r.name.startsWith(location.origin + '/assets/') && r.name.endsWith('.js')
      );
    const metrics = {
      ...current.metrics,
      js_count: scripts.length,
      js_transfer_kib: Math.round(scripts.reduce((total, resource) => total + resource.transferSize, 0) / 1024),
    };
    const sample: PageSample = {
      name: 'urm_' + page + '_' + point,
      start: performance.timeOrigin + start,
      duration: Math.max(1, end - start),
      attributes: { navigation, outcome },
      metrics,
    };
    // Retain only the last visit per milestone in the local Performance panel.
    // Firebase also observes performance.measure, so use marks to avoid duplicate traces.
    performance.clearMarks?.(sample.name);
    performance.mark?.(sample.name, {
      detail: { duration_ms: Math.round(sample.duration), ...sample.attributes, ...metrics },
    });
    const project = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
    if ((project !== 'urm-app-staging' && project !== 'urm-app') || document.hidden || location.hash) return;
    if (project === 'urm-app-staging') {
      // A single, bounded diagnostic line also works when monitoring is blocked.
      // eslint-disable-next-line no-console -- local aggregate diagnostics on staging only.
      console.debug(
        '[urm-perf]',
        JSON.stringify({ name: sample.name, ms: Math.round(sample.duration), ...sample.attributes, ...metrics })
      );
    }
    void import('./reportPageTiming')
      .then(({ reportPageTiming }) => {
        const isCurrent = () => visit === current && pageFor(location.pathname) === page && !location.hash;
        if (isCurrent() && !document.hidden) return reportPageTiming(sample, isCurrent);
      })
      .catch(() => undefined);
  } catch {
    // Privacy modes and older browsers may not support User Timing Level 3.
    // Telemetry must never block the page.
  }
}
