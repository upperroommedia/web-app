import { phase } from '../../utils/pageTiming';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { LiteClient } from 'algoliasearch/lite';
import useAuth from '../user/UserContext';
import { createFunction } from '../../utils/createFunction';
import type {
  GenerateSecuredApiKeyInputType,
  GenerateSecuredApiKeyOutputType,
} from '@upperroom/contracts/generateAlgoliaSecureApiKey';
import { isEmulatorMode } from '../../firebase/firebase';
import { createMockAlgoliaSearchClient } from '../../utils/mockAlgoliaSearchClient';
import {
  browserAlgoliaAppId,
  browserSearchUnavailableMessage,
  externalSearchDisabled,
} from '../../utils/algolia/browserSearch';

type SearchClient = Pick<LiteClient, 'search' | 'clearCache'>;

type AlgoliaSearchContextValue = {
  subscribe: () => () => void;
  /** `now` skips the pause after a failed request. Only for a person's own retry. */
  resume: (now?: boolean) => void;
  appId: string | null;
  searchClient: SearchClient | null;
  sharedSearchClient: SearchClient | null;
  loading: boolean;
  error: string | null;
  /** The server refused this account; content it could read before must not stay visible. */
  accessDenied: boolean;
  clearCache: () => Promise<void>;
  sermonSearchRevision: number;
  invalidateSermonSearch: () => Promise<void>;
};

const AlgoliaSearchContext = createContext<AlgoliaSearchContextValue | null>(null);

// Keep the client identity stable while renewing credentials so InstantSearch
// and selectors retain the user's current query and selection.
const rotatingClient = (initial: SearchClient) => {
  let current = initial;
  const methods = new Map<PropertyKey, (...args: unknown[]) => unknown>();
  return {
    client: new Proxy(initial, {
      get(_target, property) {
        const value = Reflect.get(current, property);
        if (typeof value !== 'function') return value;
        let method = methods.get(property);
        if (!method) {
          method = (...args) => Reflect.apply(Reflect.get(current, property), current, args);
          methods.set(property, method);
        }
        return method;
      },
    }),
    replace(next: SearchClient) {
      current = next;
    },
  };
};

const getCallableErrorCode = (error: unknown): string | null => {
  if (typeof error !== 'object' || error === null) {
    return null;
  }

  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
};

// A network failure keeps the previous answer. These codes withdraw access.
const isAccessDenied = (error: unknown) =>
  [
    'functions/permission-denied',
    'functions/unauthenticated',
    'auth/user-token-expired',
    'auth/invalid-user-token',
    'auth/user-disabled',
  ].includes(getCallableErrorCode(error) ?? '');

export const AlgoliaSearchProvider = ({ children }: { children: React.ReactNode }) => {
  const { user } = useAuth();
  const appId = browserAlgoliaAppId;
  const [credentials, setCredentials] = useState<{
    ownerUid: string;
    expiresAt: number;
    role: string | undefined;
    sermons: ReturnType<typeof rotatingClient>;
    shared: ReturnType<typeof rotatingClient>;
  } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(!isEmulatorMode && !appId ? browserSearchUnavailableMessage : null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [sermonSearchRevision, setSermonSearchRevision] = useState(0);
  const [consumers, setConsumers] = useState(0);
  const requested = consumers > 0;
  const resumeRequest = useRef<((now?: boolean) => void) | undefined>(undefined);
  const resume = useCallback((now?: boolean) => resumeRequest.current?.(now), []);
  const ownerUid = user?.uid;
  const ownerRole = user?.role;
  const allowed = Boolean(user?.canUpload());
  // Keep only the server-issued five-minute authorization between in-app
  // visits. Search clients and result caches still die with the last consumer.
  // Nothing is persisted, shared across tabs, or renewed by this expiry timer.
  const authorization = useRef<GenerateSecuredApiKeyOutputType | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    return () => {
      clearTimeout(expiryTimer.current);
      authorization.current = null;
    };
  }, [appId, ownerUid, ownerRole, allowed]);
  const currentUser = useRef(user);
  useEffect(() => {
    currentUser.current = user;
  }, [user]);
  const subscribe = useCallback(() => {
    setConsumers((count) => count + 1);
    return () => setConsumers((count) => count - 1);
  }, []);

  useEffect(() => {
    let cancelled = false;
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    if (!requested || isEmulatorMode || !appId || externalSearchDisabled || !allowed || !ownerUid) {
      setCredentials(null);
      setAccessDenied(false);
      setLoading(false);
      setError(!isEmulatorMode && (!appId || externalSearchDisabled) ? browserSearchUnavailableMessage : null);
      return;
    }
    // A visible search view gets one initial request. Timers can renew only after
    // real activity. A background tab or an abandoned retry must never keep a service warm.
    let firstRequest = true;
    let due = true;
    let pending = false;
    let failed = false;
    let lastInput = -Infinity;
    const schedule = (delay: number) => {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        due = true;
        if (Date.now() - lastInput <= 90_000) void init();
      }, delay);
    };
    const init = async () => {
      if (cancelled || pending || !due || document.visibilityState !== 'visible') return;
      pending = true;
      due = false;
      setLoading(true);
      setError(null);
      try {
        const generate = createFunction<GenerateSecuredApiKeyInputType, GenerateSecuredApiKeyOutputType>(
          'generatesecuredapikey'
        );
        // Start the small browser client alongside the protected read. Handle
        // import failure even if credentials fail or this consumer unmounts.
        const vendor = import('algoliasearch/lite').catch(() => null);
        const prior = firstRequest ? authorization.current : null;
        firstRequest = false;
        let result: GenerateSecuredApiKeyOutputType;
        if (prior && prior.expiresAt > Date.now() + 60_000) {
          result = prior;
        } else {
          try {
            result = await generate({});
          } catch (error) {
            if (cancelled || getCallableErrorCode(error) !== 'functions/unauthenticated') throw error;
            const account = currentUser.current;
            if (!account || account.uid !== ownerUid || account.role !== ownerRole) return;
            await account.getIdToken(true);
            if (cancelled || document.visibilityState !== 'visible') {
              due = true;
              return;
            }
            result = await generate({});
          }
          if (cancelled) return;
          if (
            !result.apiKey ||
            !result.sharedApiKey ||
            !Number.isFinite(result.expiresAt) ||
            result.expiresAt <= Date.now()
          ) {
            throw new Error('Search credentials are invalid or expired.');
          }
          authorization.current = result;
          clearTimeout(expiryTimer.current);
          expiryTimer.current = setTimeout(() => {
            if (authorization.current === result) authorization.current = null;
          }, result.expiresAt - Date.now());
        }
        failed = false;
        setAccessDenied(false);
        phase('search_key');
        const module = await vendor;
        if (cancelled) return;
        if (!module) throw new Error('Search could not load. Please retry.');
        const { liteClient } = module;
        const nextSermons = liteClient(appId, result.apiKey);
        const nextShared = liteClient(appId, result.sharedApiKey);
        setCredentials((previous) => {
          if (
            previous &&
            previous.ownerUid === ownerUid &&
            previous.role === ownerRole &&
            previous.expiresAt > Date.now()
          ) {
            previous.sermons.replace(nextSermons);
            previous.shared.replace(nextShared);
            return { ...previous, expiresAt: result.expiresAt };
          }
          return {
            ownerUid,
            role: ownerRole,
            expiresAt: result.expiresAt,
            sermons: rotatingClient(nextSermons),
            shared: rotatingClient(nextShared),
          };
        });
        schedule(Math.max(1000, result.expiresAt - Date.now() - 60_000));
      } catch (error) {
        if (!cancelled) {
          failed = true;
          clearTimeout(expiryTimer.current);
          authorization.current = null;
          setCredentials(null);
          if (isAccessDenied(error)) setAccessDenied(true);
          setError(error instanceof Error ? error.message : 'Failed to initialize Algolia search.');
          schedule(30_000);
        }
      } finally {
        pending = false;
        if (!cancelled) setLoading(false);
      }
    };
    void init();
    const onActivity = () => {
      if (document.visibilityState !== 'visible') return;
      lastInput = Date.now();
      if (due) void init();
    };
    const retry = () => {
      if (failed) due = true;
      onActivity();
    };
    // A screen reader can activate the resume button without a pointer or key event.
    resumeRequest.current = (now) => (now ? retry() : onActivity());
    const events = ['focus', 'pointerdown', 'keydown', 'wheel'] as const;
    for (const event of events) window.addEventListener(event, onActivity, { passive: true });
    document.addEventListener('visibilitychange', onActivity);
    window.addEventListener('online', retry);
    return () => {
      cancelled = true;
      resumeRequest.current = undefined;
      clearTimeout(refreshTimer);
      for (const event of events) window.removeEventListener(event, onActivity);
      document.removeEventListener('visibilitychange', onActivity);
      window.removeEventListener('online', retry);
    };
  }, [appId, ownerUid, ownerRole, allowed, requested]);

  // Renewal can be slow or stall. The previous key must still expire on time.
  useEffect(() => {
    if (!credentials) return;
    const timer = setTimeout(
      () => setCredentials((current) => (current === credentials ? null : current)),
      Math.max(0, credentials.expiresAt - Date.now())
    );
    return () => clearTimeout(timer);
  }, [credentials]);

  // Verified demo builds use the same real Firestore search adapter as development.
  const mockClient = useMemo(
    () =>
      isEmulatorMode && user?.canUpload()
        ? createMockAlgoliaSearchClient({ userId: user.uid, canSearchAllSermons: user.isAdmin() })
        : null,
    [user]
  );
  // Check the UID and role during render: logout and role changes cannot expose an old
  // client's cached results during the frame before effect cleanup runs.
  const active =
    credentials &&
    credentials.ownerUid === user?.uid &&
    credentials.role === user?.role &&
    user?.canUpload() &&
    credentials.expiresAt > Date.now()
      ? credentials
      : null;
  const searchClient = mockClient ?? active?.sermons.client ?? null;
  const sharedSearchClient = mockClient ?? active?.shared.client ?? null;

  const clearCache = useCallback(async () => {
    await Promise.all([searchClient, sharedSearchClient].map((client) => client?.clearCache()));
  }, [searchClient, sharedSearchClient]);

  const invalidateSermonSearch = useCallback(async () => {
    await clearCache();
    setSermonSearchRevision((currentRevision) => currentRevision + 1);
  }, [clearCache]);

  const value = useMemo<AlgoliaSearchContextValue>(
    () => ({
      appId,
      subscribe,
      resume,
      searchClient,
      sharedSearchClient,
      loading:
        !searchClient && (loading || (!requested && !!appId && !externalSearchDisabled && !isEmulatorMode && allowed)),
      error,
      accessDenied,
      clearCache,
      sermonSearchRevision,
      invalidateSermonSearch,
    }),
    [
      accessDenied,
      appId,
      clearCache,
      error,
      invalidateSermonSearch,
      loading,
      searchClient,
      sharedSearchClient,
      sermonSearchRevision,
      subscribe,
      resume,
      requested,
      allowed,
    ]
  );

  return <AlgoliaSearchContext.Provider value={value}>{children}</AlgoliaSearchContext.Provider>;
};

export const useAlgoliaSearch = (enabled = true): AlgoliaSearchContextValue => {
  const context = useContext(AlgoliaSearchContext);

  const subscribe = enabled ? context?.subscribe : undefined;
  useEffect(() => subscribe?.(), [subscribe]);

  if (!context) {
    throw new Error('useAlgoliaSearch must be used within an AlgoliaSearchProvider');
  }

  return context;
};
