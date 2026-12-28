import { createSermon } from '../types/Sermon';
import { sermonStatusType } from '../types/SermonTypes';
import {
  hasPendingSermonLeavingSearch,
  reconcileAdminSermonSearchResults,
  sermonResultCount,
  sermonPageState,
} from './sermonSearchResults';

describe('reconcileAdminSermonSearchResults', () => {
  it('hides skeletal media recovery probes even when a stale index hit exists', () => {
    const probe = createSermon({ id: 'media-recovery-110b2850-070a-456a-968f-cc52fbdde91d' });
    const uploaded = createSermon({ id: 'upload-test', title: 'A new sermon', searchPending: true });
    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [probe],
      pendingSermons: [probe, uploaded],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { [probe.id]: probe },
      resolvedLiveSermonIds: new Set([probe.id]),
    });
    expect(result.displayRows.map(({ sermon }) => sermon.id)).toEqual([uploaded.id]);
  });

  it('keeps a pending sermon visible until Algolia results have settled', () => {
    const pendingSermon = createSermon({
      id: 'sermon-pending',
      searchPending: true,
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [pendingSermon],
      pendingSermons: [pendingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: false,
      liveSermonsById: { [pendingSermon.id]: pendingSermon },
      resolvedLiveSermonIds: new Set([pendingSermon.id]),
    });

    expect(result.visiblePendingSermons.map((sermon) => sermon.id)).toEqual([pendingSermon.id]);
    expect(result.visibleAlgoliaHits).toHaveLength(0);
    expect(result.displayRows).toEqual([
      {
        sermon: pendingSermon,
        enableProcessingProgress: false,
      },
    ]);
  });

  it('removes stale Algolia hits once Firestore confirms the sermon no longer exists', () => {
    const deletedSermonHit = createSermon({
      id: 'deleted-sermon',
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [deletedSermonHit],
      pendingSermons: [],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: {},
      resolvedLiveSermonIds: new Set([deletedSermonHit.id]),
    });

    expect(result.visibleAlgoliaHits).toHaveLength(0);
    expect(result.confirmedVisibleHitIds.size).toBe(0);
    expect(result.displayRows).toEqual([]);
  });

  it('removes a pending overlay once Firestore confirms the sermon no longer exists', () => {
    const deletedPendingSermon = createSermon({ id: 'deleted-pending', searchPending: true });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [deletedPendingSermon],
      pendingSermons: [deletedPendingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: {},
      resolvedLiveSermonIds: new Set([deletedPendingSermon.id]),
    });

    expect(result.displayRows).toEqual([]);
  });

  it('hides Algolia hits until Firestore has confirmed the visible ids from the server', () => {
    const unresolvedSermonHit = createSermon({
      id: 'unresolved-sermon',
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [unresolvedSermonHit],
      pendingSermons: [],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: {},
      resolvedLiveSermonIds: new Set(),
    });

    expect(result.visibleAlgoliaHits).toHaveLength(0);
    expect(result.confirmedVisibleHitIds.size).toBe(0);
    expect(result.displayRows).toEqual([]);
  });

  it('does not label a completed sermon as processing from an unverified cached snapshot', () => {
    const cachedSermon = createSermon({
      id: 'cached-sermon',
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSING,
      },
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [cachedSermon],
      pendingSermons: [],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { [cachedSermon.id]: cachedSermon },
      resolvedLiveSermonIds: new Set(),
    });

    expect(result.visibleAlgoliaHits).toHaveLength(0);
    expect(result.confirmedVisibleHitIds.size).toBe(0);
    expect(result.displayRows).toEqual([]);
  });

  it('does not show an unverified cached pending overlay as an active upload', () => {
    const cachedPendingSermon = createSermon({
      id: 'cached-pending',
      searchPending: true,
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSING,
      },
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [],
      pendingSermons: [cachedPendingSermon],
      pendingSermonsServerConfirmed: false,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: {},
      resolvedLiveSermonIds: new Set(),
    });

    expect(result.displayRows).toEqual([]);
  });

  it('uses a server-confirmed processed sermon over an older processing overlay', () => {
    const cachedProcessingSermon = createSermon({
      id: 'sermon-finished',
      editedAtMillis: 200,
      searchPending: true,
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSING,
      },
    });
    const liveProcessedSermon = createSermon({
      id: 'sermon-finished',
      editedAtMillis: 100,
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSED,
      },
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [cachedProcessingSermon],
      pendingSermons: [cachedProcessingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { [liveProcessedSermon.id]: liveProcessedSermon },
      resolvedLiveSermonIds: new Set([liveProcessedSermon.id]),
    });

    expect(result.displayRows).toEqual([{ sermon: liveProcessedSermon, enableProcessingProgress: false }]);
  });

  it('builds a single stable row list with pending sermons first and indexed sermons after', () => {
    const pendingSermon = createSermon({
      id: 'pending-sermon',
      createdAtMillis: 20,
      searchPending: true,
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSING,
      },
    });
    const indexedSermon = createSermon({
      id: 'indexed-sermon',
      createdAtMillis: 10,
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [pendingSermon, indexedSermon],
      pendingSermons: [pendingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: {
        [pendingSermon.id]: pendingSermon,
        [indexedSermon.id]: indexedSermon,
      },
      resolvedLiveSermonIds: new Set([pendingSermon.id, indexedSermon.id]),
    });

    expect(result.displayRows.map((row) => [row.sermon.id, row.enableProcessingProgress])).toEqual([
      [pendingSermon.id, true],
      [indexedSermon.id, false],
    ]);
  });

  it('keeps a pending Firestore sermon visible until Algolia has the latest version', () => {
    const pendingSermon = createSermon({
      id: 'sermon-stale-hit',
      searchPending: true,
      editedAtMillis: 200,
    });
    const staleAlgoliaHit = createSermon({
      id: 'sermon-stale-hit',
      editedAtMillis: 100,
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [staleAlgoliaHit],
      pendingSermons: [pendingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { [pendingSermon.id]: pendingSermon },
      resolvedLiveSermonIds: new Set([pendingSermon.id]),
    });

    expect(result.displayRows.map((row) => row.sermon.id)).toEqual([pendingSermon.id]);
    expect(result.visiblePendingSermons.map((sermon) => sermon.id)).toEqual([pendingSermon.id]);
    expect(result.visibleAlgoliaHits).toHaveLength(0);
  });

  it('does not duplicate a processing sermon once Algolia has the current version', () => {
    const processingSermon = createSermon({
      id: 'sermon-processing-current',
      searchPending: true,
      editedAtMillis: 200,
      status: {
        ...createSermon().status,
        audioStatus: sermonStatusType.PROCESSING,
      },
    });

    const result = reconcileAdminSermonSearchResults({
      algoliaHits: [processingSermon],
      pendingSermons: [processingSermon],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { [processingSermon.id]: processingSermon },
      resolvedLiveSermonIds: new Set([processingSermon.id]),
    });

    expect(result.displayRows.map((row) => [row.sermon.id, row.enableProcessingProgress])).toEqual([
      [processingSermon.id, true],
    ]);
    expect(result.visiblePendingSermons).toHaveLength(0);
  });
});

test('refreshes a mounted search only for a removed pending sermon absent from its hits', () => {
  const earlier = new Set(['new-sermon', 'still-processing']);
  const now = new Set(['still-processing']);
  expect(hasPendingSermonLeavingSearch(earlier, now, [], new Set())).toBe(true);
  expect(hasPendingSermonLeavingSearch(earlier, now, ['new-sermon'], new Set())).toBe(false);
  expect(hasPendingSermonLeavingSearch(earlier, now, [], new Set(['new-sermon']))).toBe(false);
  expect(hasPendingSermonLeavingSearch(now, now, [], new Set())).toBe(false);
});

describe('server-confirmed uploads during search', () => {
  const pending = createSermon({
    id: 'pending',
    title: 'A Time of Prière',
    description: 'Waiting patiently',
    subtitle: 'Morning',
    speakers: [{ id: 's', name: 'David Aboud', images: [], sermonCount: 1 }],
    topics: ['Faith'],
    searchPending: true,
  });
  const other = createSermon({ id: 'other', title: 'Another sermon' });
  const input = {
    algoliaHits: [],
    pendingSermons: [pending],
    tracked: [other],
    pendingSermonsServerConfirmed: true,
    showPendingOverlay: true,
    hasSettledResults: true,
    liveSermonsById: {},
    resolvedLiveSermonIds: new Set<string>(),
  };
  it.each(['a  TIME of priere', 'prière', 'waiting', 'Morning', 'David Abou', 'faith', 'priere David'])(
    'matches %s without unrelated pinned work',
    (searchText) => {
      expect(reconcileAdminSermonSearchResults({ ...input, searchText }).visiblePendingSermons).toEqual([pending]);
    }
  );
  it('respects all selected facets, exclusions and server verification', () => {
    const filters = {
      'speakers.name': ['Other', 'David Aboud'],
      'status.soundCloud': [pending.status.soundCloud],
      'status.subsplash': [pending.status.subsplash],
    };
    const filtered = { ...input, filters, searchText: 'time' };
    expect(reconcileAdminSermonSearchResults(filtered).visiblePendingSermons).toEqual([pending]);
    for (const field of [...Object.keys(filters), 'unsupported']) {
      expect(
        reconcileAdminSermonSearchResults({ ...filtered, filters: { ...filters, [field]: ['unrelated'] } }).displayRows
      ).toEqual([]);
    }
    expect(
      reconcileAdminSermonSearchResults({ ...filtered, pendingSermonsServerConfirmed: false }).displayRows
    ).toEqual([]);
    expect(reconcileAdminSermonSearchResults({ ...filtered, showPendingOverlay: false }).displayRows).toEqual([]);
    expect(
      reconcileAdminSermonSearchResults({
        ...filtered,
        tracked: [pending],
        resolvedLiveSermonIds: new Set(['pending']),
        liveSermonsById: { pending },
        algoliaHits: [pending],
      }).displayRows
    ).toHaveLength(1);
  });
  it('counts verified matches without adding a pinned result to an unknown later page', () => {
    expect(sermonResultCount(0, 0, 1, 1)).toBe('1 result found');
    expect(sermonResultCount(1, 1, 1, 0)).toBe('1 result found');
    expect(sermonResultCount(2, 2, 3, 1)).toBe('3 results found');
    expect(sermonResultCount(32, 20, 21, 1)).toBe('32 indexed · 1 recent outside this page');
  });
});

describe('first sermon page', () => {
  const complete = {
    opened: false,
    failed: false,
    hasSettledResults: true,
    artificial: false,
    hitsVerified: true,
    firstPage: true,
    pendingVerified: true,
    activityVerified: true,
    trackedVerified: true,
  };
  it.each(['hasSettledResults', 'hitsVerified', 'pendingVerified', 'activityVerified', 'trackedVerified'])(
    'does not expose partial rows if %s arrives last',
    (key) => {
      expect(sermonPageState({ ...complete, [key]: false })).toEqual({ ready: false, waiting: true });
      expect(sermonPageState(complete)).toEqual({ ready: true, waiting: false });
    }
  );
  it('keeps refreshes visible, degrades on error, and skips first-page subscriptions for later pages', () => {
    expect(sermonPageState({ ...complete, artificial: true }).waiting).toBe(true);
    expect(sermonPageState({ ...complete, opened: true, hasSettledResults: false }).waiting).toBe(false);
    expect(sermonPageState({ ...complete, failed: true, hitsVerified: false })).toEqual({
      ready: false,
      waiting: false,
    });
    expect(
      sermonPageState({
        ...complete,
        firstPage: false,
        activityVerified: false,
        pendingVerified: false,
        trackedVerified: false,
      }).ready
    ).toBe(true);
  });
  it('merges by upload time regardless of edit and job order, preserving text relevance and verified deletions', () => {
    const old = createSermon({ id: 'old', title: 'Match', createdAtMillis: 10, editedAtMillis: 500 });
    const newer = createSermon({ id: 'newer', title: 'Match', createdAtMillis: 20 });
    const upload = createSermon({ id: 'upload', title: 'Match', createdAtMillis: 30 });
    const gone = createSermon({ id: 'deleted', title: 'Match', createdAtMillis: 50 });
    const input = {
      tracked: [old, gone, upload],
      algoliaHits: [old, newer, gone],
      pendingSermons: [upload],
      pendingSermonsServerConfirmed: true,
      showPendingOverlay: true,
      hasSettledResults: true,
      liveSermonsById: { old, newer },
      resolvedLiveSermonIds: new Set(['old', 'newer', 'deleted']),
    };
    const ids = (searchText: string) =>
      reconcileAdminSermonSearchResults({ ...input, searchText }).displayRows.map(({ sermon }) => sermon.id);
    expect(ids('')).toEqual(['upload', 'newer', 'old']);
    expect(ids('match')).toEqual(['upload', 'old', 'newer']);
    const indexed = reconcileAdminSermonSearchResults({
      ...input,
      algoliaHits: [upload, old, newer, gone],
      pendingSermons: [],
      liveSermonsById: { old, newer, upload },
      resolvedLiveSermonIds: new Set(['upload', 'old', 'newer', 'deleted']),
    });
    expect(indexed.displayRows.map(({ sermon }) => sermon.id)).toEqual(ids(''));
  });
});
