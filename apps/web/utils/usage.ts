import type { Analytics } from 'firebase/analytics';

// Which pages and features people use, so the uploader can be designed around it.
// Only fixed names leave the browser: no titles, people, links, IDs, search text or addresses of entities.
type Client = { analytics: Analytics; sdk: typeof import('firebase/analytics') };
let client: Promise<Client | undefined> | undefined;
let page = '/';
let role = 'none';

const CHOICE = 'urm:usage-choice:v1';
type Choice = 'yes' | 'no' | undefined;
let choice: Choice;
let choiceRead = false;
const listeners = new Set<() => void>();

/** Staging, tests and local work are not real use. */
export const usageMeasured = () =>
  typeof window !== 'undefined' && process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'urm-app';

/** What this person chose on this device, if anything. */
export function usageChoice(): Choice {
  if (!choiceRead) {
    choiceRead = true;
    try {
      const saved = window.localStorage.getItem(CHOICE);
      if (saved === 'yes' || saved === 'no') choice = saved;
    } catch {
      /* Without storage, the choice lasts until the page closes. */
    }
  }
  return choice;
}

/** In and around Europe, including the UK, people are asked before anything is measured. */
export function asksFirst(zone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return (
    !zone ||
    !zone.includes('/') ||
    /^(Europe|Arctic|Etc)\/|^Atlantic\/(Azores|Canary|Faroe|Faeroe|Madeira|Reykjavik|Jan_Mayen)$|^Asia\/(Nicosia|Famagusta)$|^Africa\/Ceuta$|^America\/(Cayenne|Guadeloupe|Martinique|Marigot)$|^Indian\/(Mayotte|Reunion)$/.test(
      zone
    )
  );
}

/** The notice appears after sign-in, so the login page is not measured before a choice. */
export const usageAllowed = () => usageChoice() === 'yes' || (!usageChoice() && page !== '/login' && !asksFirst());

export function subscribeToUsageChoice(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function chooseUsage(next: 'yes' | 'no') {
  const before = usageAllowed();
  choice = next;
  choiceRead = true;
  try {
    window.localStorage.setItem(CHOICE, next);
  } catch {
    /* See usageChoice. */
  }
  listeners.forEach((listener) => listener());
  if (next === 'yes' && !before) {
    client?.then((ready) => ready?.sdk.setAnalyticsCollectionEnabled(ready.analytics, true)).catch(() => undefined);
    trackRole(role);
    trackPage(page);
  }
  if (next === 'no') {
    client?.then((ready) => ready?.sdk.setAnalyticsCollectionEnabled(ready.analytics, false)).catch(() => undefined);
    const parent = window.location.hostname.split('.').slice(-2).join('.');
    for (const name of document.cookie.split('; ').map((cookie) => cookie.split('=')[0]))
      if (/^_ga(_|$)/.test(name))
        for (const domain of ['', `; Domain=${parent}`]) document.cookie = `${name}=; Max-Age=0; Path=/${domain}`;
  }
}

const place = () => ({ page_location: window.location.origin + page, page_title: page, page_referrer: '' });

async function load(): Promise<Client | undefined> {
  const [sdk, { default: firebase, isEmulatorMode }] = await Promise.all([
    import('firebase/analytics'),
    import('../firebase/firebase'),
  ]);
  if (isEmulatorMode || firebase.options.projectId !== 'urm-app' || !(await sdk.isSupported())) return undefined;
  const analytics = sdk.initializeAnalytics(firebase, {
    config: {
      ...place(),
      send_page_view: false,
      allow_google_signals: false,
      allow_ad_personalization_signals: false,
    },
  });
  return { analytics, sdk };
}

function send(work: (client: Client, at: ReturnType<typeof place>) => void) {
  if (!usageMeasured() || !usageAllowed()) return;
  client ??= load();
  const at = place();
  // Blocked or offline measurement must never affect the app.
  client.then((ready) => ready && usageAllowed() && work(ready, at)).catch(() => undefined);
}

/** GA4 names: letters, digits and underscores, at most 40 characters. */
export const eventName = (name: string) =>
  name
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toLowerCase()
    .slice(0, 40);

/** `name` must be a fixed name from our own code. */
export function track(name: string) {
  send(({ sdk, analytics }, at) => sdk.logEvent(analytics, eventName(name) as string, at));
}

/** `pattern` is the route as written in routes.ts, such as /admin/sermons/:sermonId. */
export function trackPage(pattern: string) {
  page = pattern;
  send(({ sdk, analytics }, at) => {
    sdk.setDefaultEventParameters(at);
    sdk.logEvent(analytics, 'page_view', at);
  });
}

export function trackRole(current: string | undefined) {
  role = current ?? 'none';
  const reported = role;
  send(({ sdk, analytics }) => {
    const installed = window.matchMedia('(display-mode: standalone)').matches ? 'yes' : 'no';
    sdk.setUserProperties(analytics, { role: reported, installed });
  });
}

/** Counts presses of controls marked with a fixed `data-track` name. */
export function trackPresses() {
  const onClick = ({ target }: MouseEvent) => {
    const control = target instanceof Element ? target.closest<HTMLElement>('[data-track]') : null;
    if (!control?.dataset.track) return;
    // Pressing a switch's label also presses the switch inside it. Count that one.
    if (control.querySelector('input') && !(target instanceof HTMLInputElement)) return;
    track('press_' + control.dataset.track);
  };
  document.addEventListener('click', onClick, true);
  return () => document.removeEventListener('click', onClick, true);
}
