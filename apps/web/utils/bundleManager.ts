import { fetchPublishedBundle, publishedBundle, type PublishedBundle } from './publishedBundle';
import { catalogSource } from './pageTiming';
import { isDemoEmulatorMode } from '../../../packages/shared/firebase/demoEmulatorMode';
import firestore, { loadBundle, namedQuery, getDocsFromCache } from '../firebase/firestore';
import { BundleConfig } from '../shared/bundleConfigs';
import {
  getFirebaseDatabaseUrl,
  getFirebaseFunctionsBaseUrl,
  getFirebaseFunctionsEmulatorBaseUrl,
} from '../shared/firebaseProjectConfig';

export interface BundleMetadata {
  lastUpdated: number;
  count: number;
  storagePath: string;
  createdAt: unknown;
}

export class BundleManager<T> {
  private static instances: Map<string, BundleManager<unknown>> = new Map();
  private cachedData: T[] | null = null;
  private version?: PublishedBundle;
  private readonly staging =
    process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID === 'urm-app-staging' &&
    !isDemoEmulatorMode &&
    process.env.NODE_ENV === 'production';
  private lastBundleTimestamp: number | null = null;
  private readonly cacheKey: string;
  private readonly dataCacheKey: string;
  private readonly config: BundleConfig<T>;

  // Race condition protection
  private loadingPromise: Promise<T[]> | null = null;

  // Metadata caching to reduce Firestore reads
  private lastMetadataCheck: number | null = null;
  private cachedMetadataTimestamp: number | null = null;

  private constructor(config: BundleConfig<T>) {
    this.config = config;
    this.cacheKey = `${config.cacheKeyPrefix}-bundle-timestamp`;
    this.dataCacheKey = `cached-${config.cacheKeyPrefix}`;

    if (this.staging) {
      // One atomic record: never combine a new version with stale data from another tab.
      try {
        const raw = localStorage.getItem(this.dataCacheKey + '-published');
        if (raw) {
          const { version, items } = JSON.parse(raw);
          const valid = publishedBundle(version, this.config.bundleType);
          if (valid && Array.isArray(items) && items.length === valid.count) {
            this.version = valid;
            this.lastBundleTimestamp = valid.lastUpdated;
            this.cachedData = items;
          }
        }
      } catch {
        /* Storage restrictions must not block a network read. */
      }
      return;
    }

    // Initialize timestamp from localStorage if available
    const storedTimestamp = localStorage.getItem(this.cacheKey);
    if (storedTimestamp) {
      this.lastBundleTimestamp = parseInt(storedTimestamp);
    }

    // Initialize cached data from localStorage if available
    const cachedDataJson = localStorage.getItem(this.dataCacheKey);
    if (cachedDataJson) {
      try {
        this.cachedData = JSON.parse(cachedDataJson) as T[];
      } catch (parseError) {
        console.error(
          `[${this.config.displayName}] Error parsing cached data from localStorage during initialization:`,
          parseError
        );
        localStorage.removeItem(this.dataCacheKey);
      }
    }
  }

  private log(message: string): void {
    console.warn(`[BundleManager: ${this.config.displayName}] ${message}`);
  }

  public static getInstance<T>(config: BundleConfig<T>): BundleManager<T> {
    if (!BundleManager.instances.has(config.bundleType)) {
      BundleManager.instances.set(config.bundleType, new BundleManager<T>(config) as BundleManager<unknown>);
    }
    return BundleManager.instances.get(config.bundleType)! as BundleManager<T>;
  }

  private getBundleUrl(): string {
    if (isDemoEmulatorMode) return `${getFirebaseFunctionsEmulatorBaseUrl()}/${this.config.functionName}`;
    // Check if we're in development/emulator mode
    const isDevelopment =
      process.env.NODE_ENV === 'development' ||
      process.env.NEXT_PUBLIC_NODE_ENV === 'development' ||
      window.location.hostname === 'localhost';

    if (isDevelopment) {
      // Use emulator URL
      return `${getFirebaseFunctionsEmulatorBaseUrl()}/${this.config.functionName}`;
    } else {
      // Use production URL
      return `${getFirebaseFunctionsBaseUrl()}/${this.config.functionName}`;
    }
  }

  private async fetchBundleFromServer(): Promise<{ buffer: ArrayBuffer; timestamp: number; source: string }> {
    const bundleUrl = this.getBundleUrl();

    const response = await fetch(bundleUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/octet-stream',
      },
      cache: 'no-cache', // Disable browser HTTP cache to force fresh bundle
    });

    if (!response.ok) {
      throw new Error(
        `Failed to fetch ${this.config.displayName} bundle: ${response.status} ${response.statusText} from ${bundleUrl}`
      );
    }

    const bundleTimestamp = parseInt(response.headers.get('X-Bundle-Timestamp') || Date.now().toString());
    const bundleSource = response.headers.get('X-Bundle-Source') || 'unknown';

    return {
      buffer: await response.arrayBuffer(),
      timestamp: bundleTimestamp,
      source: bundleSource,
    };
  }

  private async loadBundleIntoFirestore(bundleBuffer: ArrayBuffer): Promise<void> {
    try {
      await loadBundle(firestore, bundleBuffer);
    } catch (error) {
      console.error(`[${this.config.displayName}] Error loading bundle into Firestore:`, error);
      throw error;
    }
  }

  private async getDataFromBundle(): Promise<T[]> {
    try {
      // Get the named query from the bundle
      const query = await namedQuery(firestore, this.config.namedQuery);
      if (!query) {
        throw new Error(`Named query "${this.config.namedQuery}" not found in bundle`);
      }

      // Execute the query against the cache
      const snapshot = await getDocsFromCache(query);
      const data = snapshot.docs.map((doc) => {
        const docData = doc.data() as T;
        return { ...docData, id: doc.id };
      });

      return data;
    } catch (error) {
      console.error(`[${this.config.displayName}] Error getting data from bundle:`, error);
      throw error;
    }
  }

  private async readMetadata() {
    const path = this.config.metadataDocPath;
    if (this.staging) {
      // These tiny public projections are read once per catalog load. No
      // persistent listener, session token or Realtime Database SDK is needed.
      const base = new URL(getFirebaseDatabaseUrl());
      if (
        base.origin !== 'https://urm-app-staging-default-rtdb.firebaseio.com' ||
        !/^bundle-metadata\/[a-z-]+$/.test(path)
      ) {
        throw new Error('Unexpected catalog metadata source');
      }
      const response = await fetch(new URL('/' + path + '.json', base.origin), {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: AbortSignal.timeout(3500),
      });
      if (!response.ok) throw new Error('Catalog metadata unavailable');
      return response.json();
    }
    // Preserve the existing emulator wiring and production transport.
    const { default: database, ref, get } = await import('../firebase/database');
    return (await get(ref(database, path))).val();
  }

  private async metadata() {
    try {
      const value = await this.readMetadata();
      this.lastMetadataCheck = Date.now();
      this.cachedMetadataTimestamp = Number.isSafeInteger(value?.lastUpdated) ? value.lastUpdated : null;
      return {
        timestamp: this.cachedMetadataTimestamp,
        version: this.staging ? publishedBundle(value, this.config.bundleType) : undefined,
      };
    } catch {
      return { timestamp: null, version: undefined };
    }
  }

  private async readPublished(version: PublishedBundle): Promise<T[]> {
    const type = this.config.bundleType;
    if (this.version && version.generation < this.version.generation) throw new Error('Older catalog version');
    if (this.version?.storagePath === version.storagePath && this.cachedData?.length === version.count) {
      catalogSource(type, 1);
      return this.cachedData;
    }
    const buffer = await fetchPublishedBundle(version);
    await this.loadBundleIntoFirestore(buffer);
    const items = await this.getDataFromBundle();
    if (items.length !== version.count) throw new Error('Incomplete catalog');
    this.version = version;
    this.lastBundleTimestamp = version.lastUpdated;
    this.cachedData = items;
    try {
      const value = JSON.stringify({ version: { ...version, [type + '-count']: version.count }, items });
      if (value.length < 1024 * 1024) localStorage.setItem(this.dataCacheKey + '-published', value);
      else localStorage.removeItem(this.dataCacheKey + '-published');
    } catch {
      /* An unavailable cache should not invalidate fresh data. */
    }
    catalogSource(type, 2);
    return items;
  }

  private shouldFetchNewBundle(serverTimestamp: number | null): boolean {
    // Always fetch if we don't have a cached timestamp
    if (!this.lastBundleTimestamp || !serverTimestamp || !this.cachedData) {
      return true;
    }

    // Fetch if server has a newer version
    const isNewer = serverTimestamp > this.lastBundleTimestamp;
    return isNewer;
  }

  public async getData(): Promise<T[]> {
    // Coalesce the metadata check too, including React remounts.
    if (this.loadingPromise) return this.loadingPromise;
    const request = this.readData();
    this.loadingPromise = request;
    try {
      return await request;
    } finally {
      if (this.loadingPromise === request) this.loadingPromise = null;
    }
  }

  private async readData(): Promise<T[]> {
    const { timestamp, version } = await this.metadata();
    if (this.staging) {
      if (version) {
        try {
          return await this.readPublished(version);
        } catch {
          /* The existing endpoint resolves the authoritative Firestore pointer. */
        }
      }
      // Never label fallback bytes with a version we could not verify.
      catalogSource(this.config.bundleType, 3);
      return this.loadFreshBundle();
    }
    try {
      if (this.cachedData && !this.shouldFetchNewBundle(timestamp)) return this.cachedData;
      return await this.loadFreshBundle();
    } catch (error) {
      console.warn(`Error loading ${this.config.displayName} from bundle:`, error);

      // Fallback to cached data if available
      if (this.cachedData) {
        return this.cachedData;
      }

      // Fallback to localStorage cache
      const cachedDataJson = localStorage.getItem(this.dataCacheKey);
      if (cachedDataJson) {
        try {
          const cachedData = JSON.parse(cachedDataJson) as T[];
          this.cachedData = cachedData;
          return cachedData;
        } catch (parseError) {
          console.warn(`Error parsing cached ${this.config.displayName} from localStorage:`, parseError);
          localStorage.removeItem(this.dataCacheKey);
        }
      }

      throw error;
    }
  }

  private async loadFreshBundle(): Promise<T[]> {
    const { buffer, timestamp } = await this.fetchBundleFromServer();

    // Validate bundle consistency
    await this.validateBundleConsistency(timestamp);

    // Load bundle into Firestore cache
    await this.loadBundleIntoFirestore(buffer);

    // Get data from the bundle
    const data = await this.getDataFromBundle();

    if (this.staging) return data;

    // Update our cache
    this.cachedData = data;
    this.lastBundleTimestamp = timestamp;

    // Store only timestamp in localStorage (not full data to save space)
    localStorage.setItem(this.cacheKey, timestamp.toString());

    // Only store data in localStorage if it's reasonably small (< 1MB when stringified)
    try {
      const dataString = JSON.stringify(data);
      if (dataString.length < 1024 * 1024) {
        // 1MB limit
        localStorage.setItem(this.dataCacheKey, dataString);
      } else {
        localStorage.removeItem(this.dataCacheKey);
      }
    } catch (e) {
      console.warn(`Failed to store ${this.config.displayName} in localStorage:`, e);
      localStorage.removeItem(this.dataCacheKey);
    }

    return data;
  }

  public clearCache(): void {
    this.version = undefined;
    localStorage.removeItem(this.dataCacheKey + '-published');
    this.cachedData = null;
    this.lastBundleTimestamp = null;
    this.loadingPromise = null;
    this.lastMetadataCheck = null;
    this.cachedMetadataTimestamp = null;
    localStorage.removeItem(this.cacheKey);
    localStorage.removeItem(this.dataCacheKey);
  }

  private async validateBundleConsistency(bundleTimestamp: number): Promise<void> {
    // Verify that the bundle timestamp matches what we expect from metadata
    if (this.cachedMetadataTimestamp && Math.abs(bundleTimestamp - this.cachedMetadataTimestamp) > 60000) {
      // 1 minute tolerance
      console.warn(
        `Bundle timestamp mismatch for ${this.config.displayName}: bundle=${bundleTimestamp}, metadata=${this.cachedMetadataTimestamp}`
      );
      // Clear metadata cache to force refresh on next check
      this.lastMetadataCheck = null;
      this.cachedMetadataTimestamp = null;
    }
  }

  public async checkForUpdates(): Promise<boolean> {
    try {
      const { timestamp: serverTimestamp, version } = await this.metadata();
      if (this.staging) return !version || this.version?.storagePath !== version.storagePath;

      if (serverTimestamp === null) {
        // No metadata means we should fetch the bundle
        return true;
      }

      return this.shouldFetchNewBundle(serverTimestamp);
    } catch (error) {
      console.error(`Error checking for ${this.config.displayName} bundle updates:`, error);
      return false;
    }
  }

  public getCacheStatus(): {
    hasCachedData: boolean;
    lastTimestamp: number | null;
    cacheSize: number;
    isLoading: boolean;
    metadataCacheAge: number | null;
    hasLocalStorageBackup: boolean;
  } {
    const now = Date.now();
    const metadataCacheAge = this.lastMetadataCheck ? now - this.lastMetadataCheck : null;
    const hasLocalStorageBackup = !!localStorage.getItem(this.dataCacheKey + (this.staging ? '-published' : ''));

    return {
      hasCachedData: this.cachedData !== null,
      lastTimestamp: this.lastBundleTimestamp,
      cacheSize: this.cachedData?.length || 0,
      isLoading: this.loadingPromise !== null,
      metadataCacheAge,
      hasLocalStorageBackup,
    };
  }

  /**
   * Preload bundle in background if updates are available
   * Useful for warming caches without blocking user interactions
   */
  public async preloadIfNeeded(): Promise<void> {
    try {
      await this.getData();
    } catch (error) {
      this.log(`Background preload failed: ${error}`);
      // Don't throw - this is a background operation
    }
  }
}
