import { subscribeVisibleIds } from '../utils/subscribeVisibleIds';
import { rememberPage, previewPage } from '../utils/browsePreview';
import { phase, milestone } from '../utils/pageTiming';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { useHits, useInstantSearch } from 'react-instantsearch';
import List from '@mui/material/List';
import Button from '@mui/material/Button';
import Box from '@mui/material/Box';
import { BoxProps } from '@mui/system/Box';
import useAudioPlayer from '../context/audio/audioPlayerContext';
import { usePlaybackPlaying } from '../context/audio/audioPlayback';
import SermonListCardSkeloten from './skeletons/SermonListCardSkeloten';
import Typography from '@mui/material/Typography';
import SermonListCard from './SermonListCard';
import RemainingTimeComponent from './RemainingTimeComponent';
import TrackProgressComponent from './TrackProgressComponent';
import firestore, {
  collection,
  documentId,
  startAt,
  endAt,
  limit,
  onSnapshot,
  orderBy,
  query,
  where,
} from '../firebase/firestore';
import { sermonConverter } from '../types/Sermon';
import { Sermon } from '../types/SermonTypes';
import { useCollection } from 'react-firebase-hooks/firestore';
import { normalizeAlgoliaSermonHit, type AlgoliaSermonHit } from '../utils/algolia/searchRecords';
import {
  hasPendingSermonLeavingSearch,
  sermonPageState,
  reconcileAdminSermonSearchResults,
  sermonResultCount,
} from '../utils/sermonSearchResults';
import { useVisibleJobs } from '../hooks/useDurableJobs';
import { trackedSermons } from '../utils/sermonActivity';
import useAuth from '../context/user/UserContext';

const FIRESTORE_IN_QUERY_LIMIT = 30;

const UNAUTHENTICATED_UPLOADER_SENTINEL = '__unauthenticated__';

const chunkIds = (ids: string[], chunkSize: number): string[][] => {
  const chunks: string[][] = [];

  for (let index = 0; index < ids.length; index += chunkSize) {
    chunks.push(ids.slice(index, index + chunkSize));
  }

  return chunks;
};

export const sermonListSx = {
  maxWidth: 1200,
  width: '100%',
  overflow: 'hidden',
  px: { xs: 0, sm: 1 },
  py: { xs: 0.5, sm: 1 },
};

export const SermonsHeading = ({ children }: { children: ReactNode }) => (
  <Typography
    variant="subtitle1"
    sx={{ px: { xs: 1, sm: 1.5 }, fontSize: { xs: '0.65rem', sm: '0.8rem' }, color: 'text.secondary' }}
  >
    {children}
  </Typography>
);

// Recent labels fill the same card layout, so nothing moves when the rows arrive.
export const SermonRowsLoading = ({ hidden, browse = true }: { hidden?: string[]; browse?: boolean }) => {
  const { user } = useAuth();
  const labels = browse ? previewPage(user, 'sermons', hidden) : [];
  return (
    <Box component="li" aria-label="Loading sermons" sx={{ listStyle: 'none' }}>
      {Array.from({ length: labels.length || 8 }, (_, index) => (
        <SermonListCardSkeloten key={index} title={labels[index]?.label} />
      ))}
    </Box>
  );
};

const useLiveVisibleSermons = (sermonIds: string[], viewer: { uid?: string; isAdmin: boolean }) => {
  const [state, setState] = useState<{
    subscriptionKey: string;
    liveSermonsById: Record<string, Sermon>;
    resolvedIds: Set<string>;
    verificationFailed: boolean;
  }>({
    subscriptionKey: '',
    liveSermonsById: {},
    resolvedIds: new Set<string>(),
    verificationFailed: false,
  });
  const sermonIdsKey = useMemo(() => [...new Set(sermonIds)].sort().join('\u0000'), [sermonIds]);
  const viewerKey = viewer.isAdmin
    ? `admin:${viewer.uid}`
    : `uploader:${viewer.uid ?? UNAUTHENTICATED_UPLOADER_SENTINEL}`;
  const subscriptionKey = `${viewerKey}\u0000${sermonIdsKey}`;

  useEffect(() => {
    if (!sermonIdsKey) {
      return;
    }

    const subscribedIds = sermonIdsKey.split('\u0000');
    let active = true;
    const chunkSnapshots = new Map<string, { ids: string[]; records: Record<string, Sermon>; resolved: boolean }>();
    const failedChunkIds = new Set<string>();
    const updateState = () => {
      if (!active) return;
      const nextLiveSermonsById: Record<string, Sermon> = {};
      const nextResolvedIds = new Set<string>();

      chunkSnapshots.forEach(({ ids, records, resolved }) => {
        if (resolved) {
          ids.forEach((id) => nextResolvedIds.add(id));
        }
        Object.assign(nextLiveSermonsById, records);
      });

      setState({
        subscriptionKey,
        liveSermonsById: nextLiveSermonsById,
        resolvedIds: nextResolvedIds,
        verificationFailed: failedChunkIds.size > 0,
      });
    };

    const unsubscribeCallbacks = chunkIds(subscribedIds, FIRESTORE_IN_QUERY_LIMIT).map((batch) => {
      return subscribeVisibleIds(
        batch,
        !viewer.isAdmin,
        (idChunk, useCursor, fail) => {
          const key = idChunk[0];
          const sermonsQuery = query(
            collection(firestore, 'sermons').withConverter(sermonConverter),
            ...(viewer.isAdmin ? [] : [where('uploaderId', '==', viewer.uid ?? UNAUTHENTICATED_UPLOADER_SENTINEL)]),
            ...(useCursor
              ? [orderBy(documentId()), startAt(idChunk[0]), endAt(idChunk[0])]
              : [where(documentId(), 'in', idChunk)])
          );
          return onSnapshot(
            sermonsQuery,
            { includeMetadataChanges: true },
            (snapshot) => {
              const records: Record<string, Sermon> = {};
              snapshot.docs.forEach((docSnapshot) => {
                records[docSnapshot.id] = docSnapshot.data();
              });
              chunkSnapshots.set(key, { ids: idChunk, records, resolved: !snapshot.metadata.fromCache });
              updateState();
            },
            (error) => {
              chunkSnapshots.delete(key);
              fail(error);
              updateState();
            }
          );
        },
        (ids, error) => {
          console.error('Failed to hydrate visible sermon hits from Firestore', error);
          failedChunkIds.add(ids[0]);
        }
      );
    });

    return () => {
      active = false;
      unsubscribeCallbacks.forEach((unsubscribe) => unsubscribe());
    };
  }, [sermonIdsKey, subscriptionKey, viewer.isAdmin, viewer.uid]);

  return useMemo(() => {
    if (!sermonIdsKey || state.subscriptionKey !== subscriptionKey) {
      return {
        liveSermonsById: {},
        resolvedIds: new Set<string>(),
        verificationFailed: false,
      };
    }

    return {
      liveSermonsById: state.liveSermonsById,
      resolvedIds: state.resolvedIds,
      verificationFailed: state.verificationFailed,
    };
  }, [state, sermonIdsKey, subscriptionKey]);
};

interface SearchResultSermonListProps extends BoxProps {
  hiddenSermonIds?: string[];
  /** Changes when a replaced search key makes the displayed results older than the client. */
  refreshKey?: number;
}

const SearchResultSermonList = ({ hiddenSermonIds = [], refreshKey = 0, ...props }: SearchResultSermonListProps) => {
  const { hits } = useHits();
  const { status, results, indexUiState, refresh } = useInstantSearch({ catchError: true });
  const { currentSermonId, setCurrentSermon } = useAudioPlayer();
  const { user } = useAuth();
  const playing = usePlaybackPlaying();
  const userUid = user?.uid;
  const isAdmin = user?.isAdmin() ?? false;
  const hasSettledResults = !results.__isArtificial && status === 'idle';
  const pendingSermonsQuery = useMemo(() => {
    const queryConstraints = [
      where('searchPending', '==', true),
      ...(isAdmin ? [] : [where('uploaderId', '==', userUid ?? UNAUTHENTICATED_UPLOADER_SENTINEL)]),
      orderBy('editedAtMillis', 'desc'),
      limit(20),
    ];

    return query(collection(firestore, 'sermons').withConverter(sermonConverter), ...queryConstraints);
  }, [isAdmin, userUid]);
  const [pendingSermonsSnapshot, , pendingSermonsError] = useCollection(pendingSermonsQuery, {
    snapshotListenOptions: { includeMetadataChanges: true },
  });
  // A cached searchPending query can contain uploads that finished while this page was away.
  const pendingSermonsServerConfirmed = Boolean(
    pendingSermonsSnapshot && !pendingSermonsSnapshot.metadata.fromCache && !pendingSermonsError
  );
  const pendingSermons = useMemo(
    () => pendingSermonsSnapshot?.docs.map((document) => document.data()) ?? [],
    [pendingSermonsSnapshot]
  );
  const hiddenSermonIdSet = useMemo(() => new Set(hiddenSermonIds), [hiddenSermonIds]);

  const normalizedHits = useMemo(
    () =>
      hits
        .map((hit) => normalizeAlgoliaSermonHit(hit as AlgoliaSermonHit))
        .filter((hit) => !hiddenSermonIdSet.has(hit.id)),
    [hiddenSermonIdSet, hits]
  );
  const visibleHitIds = useMemo(() => normalizedHits.map((hit) => hit.id), [normalizedHits]);
  const { query: searchText, refinementList } = indexUiState;
  // Filtering the already verified first page must not resubscribe on each keystroke.
  const showPendingOverlay = results.page === 0;
  const active = useVisibleJobs(true);
  const recent = useVisibleJobs();
  const [clock, setClock] = useState(() => Date.now());
  const { ids: trackedIds, nextExpiry } = useMemo(
    () =>
      trackedSermons(
        [...(active.stale ? [] : active.jobs), ...(recent.stale ? [] : recent.jobs)],
        showPendingOverlay ? userUid : undefined,
        clock
      ),
    [active.stale, active.jobs, recent.stale, recent.jobs, showPendingOverlay, userUid, clock]
  );
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timeout = window.setTimeout(() => setClock(Date.now()), Math.max(0, nextExpiry - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [nextExpiry]);
  // Indexed rows already have a server-scoped listener. Activity updates
  // should never trigger a second read of those same documents.
  const extraTrackedIds =
    results.__isArtificial && status !== 'error'
      ? []
      : trackedIds.filter((id) => !visibleHitIds.includes(id) && !hiddenSermonIdSet.has(id));
  const trackedLive = useLiveVisibleSermons(extraTrackedIds, { uid: userUid, isAdmin });
  const tracked = useMemo(
    () =>
      trackedIds.flatMap((id) => {
        const sermon = trackedLive.liveSermonsById[id];
        return !hiddenSermonIdSet.has(id) && trackedLive.resolvedIds.has(id) && sermon ? [sermon] : [];
      }),
    [trackedIds, trackedLive, hiddenSermonIdSet]
  );
  const lastServerPending = useRef<{ query: typeof pendingSermonsQuery; ids: Set<string> } | undefined>(undefined);
  useEffect(() => {
    if (!pendingSermonsServerConfirmed) return;
    const current = new Set(pendingSermons.map(({ id }) => id));
    const previous = lastServerPending.current;
    lastServerPending.current = { query: pendingSermonsQuery, ids: current };
    if (
      previous?.query === pendingSermonsQuery &&
      hasPendingSermonLeavingSearch(previous.ids, current, visibleHitIds, hiddenSermonIdSet)
    )
      refresh();
  }, [hiddenSermonIdSet, pendingSermons, pendingSermonsQuery, pendingSermonsServerConfirmed, refresh, visibleHitIds]);

  const {
    liveSermonsById,
    resolvedIds: resolvedLiveSermonIds,
    verificationFailed,
  } = useLiveVisibleSermons(visibleHitIds, {
    uid: userUid,
    isAdmin,
  });
  const hasUnresolvedVisibleHits = visibleHitIds.some((id) => !resolvedLiveSermonIds.has(id));
  const { visiblePendingSermons, displayRows } = useMemo(
    () =>
      reconcileAdminSermonSearchResults({
        algoliaHits: normalizedHits,
        searchText,
        filters: refinementList,
        tracked,
        pendingSermons: (pendingSermons ?? []).filter((sermon) => !hiddenSermonIdSet.has(sermon.id)),
        pendingSermonsServerConfirmed,
        showPendingOverlay,
        hasSettledResults,
        liveSermonsById,
        resolvedLiveSermonIds,
      }),
    [
      hasSettledResults,
      hiddenSermonIdSet,
      liveSermonsById,
      normalizedHits,
      searchText,
      refinementList,
      tracked,
      pendingSermons,
      pendingSermonsServerConfirmed,
      resolvedLiveSermonIds,
      showPendingOverlay,
    ]
  );
  const jobsFailed = showPendingOverlay && Boolean(active.error || recent.error);
  const failed = Boolean(
    status === 'error' || verificationFailed || pendingSermonsError || trackedLive.verificationFailed || jobsFailed
  );
  const [opened, setOpened] = useState(false);
  const { ready, waiting } = sermonPageState({
    opened,
    failed,
    hasSettledResults,
    artificial: Boolean(results.__isArtificial),
    hitsVerified: !hasUnresolvedVisibleHits,
    firstPage: showPendingOverlay,
    pendingVerified: pendingSermonsServerConfirmed,
    activityVerified: !active.loading && !active.stale && !recent.loading && !recent.stale,
    trackedVerified: extraTrackedIds.every((id) => trackedLive.resolvedIds.has(id)),
  });
  useEffect(() => {
    if (hasSettledResults) phase('search_hits');
    if (failed) milestone('sermons', 'error', 'error');
    else if (ready) {
      setOpened(true);
      milestone('sermons', 'ready', displayRows.length ? 'content' : 'empty');
    }
  }, [hasSettledResults, failed, ready, displayRows.length]);

  useEffect(() => {
    if (refreshKey) refresh();
  }, [refreshKey, refresh]);

  // Rechecking is not a reason to remove what was already confirmed. A phone
  // drops its Firestore stream in the background, so every resume passes
  // through an unconfirmed state. Keep the last confirmed page for this exact
  // viewer until a newer page is confirmed. Failures and access changes do not
  // reach this path: they clear their rows below or unmount the list.
  const viewer = JSON.stringify([userUid, user?.role]);
  const view = JSON.stringify([searchText ?? '', refinementList ?? {}, indexUiState.page ?? 1]);
  const count = sermonResultCount(
    results.nbHits,
    hits.length,
    displayRows.length,
    visiblePendingSermons.filter(({ id }) => !visibleHitIds.includes(id)).length
  );
  const confirmed = useRef<{ viewer: string; view: string; rows: typeof displayRows; count: string } | null>(null);
  useEffect(() => {
    if (failed) confirmed.current = null;
    else if (ready) confirmed.current = { viewer, view, rows: displayRows, count };
  }, [failed, ready, viewer, view, displayRows, count]);
  const kept = !ready && !failed && confirmed.current?.viewer === viewer ? confirmed.current : null;
  const rows = kept
    ? kept.rows.flatMap((row) => {
        const { id } = row.sermon;
        if (hiddenSermonIdSet.has(id)) return [];
        if (!resolvedLiveSermonIds.has(id)) return [row];
        const live = liveSermonsById[id];
        return live ? [{ ...row, sermon: live }] : [];
      })
    : displayRows;

  const browse =
    showPendingOverlay && !searchText && !Object.values(refinementList ?? {}).some((values) => values.length);
  useEffect(() => {
    if (failed) rememberPage(user, 'sermons', []);
    else if (ready && browse && hasSettledResults)
      rememberPage(
        user,
        'sermons',
        displayRows.map(({ sermon }) => ({ id: sermon.id, label: sermon.title }))
      );
  }, [user, failed, ready, browse, hasSettledResults, displayRows]);
  return (
    <Box display="flex" flexDirection="column" justifyContent="start" flex={3} overflow="hidden" {...props}>
      <SermonsHeading>
        {failed ? 'Search incomplete' : ready ? count : kept?.view === view ? kept.count : 'Loading...'}
      </SermonsHeading>
      <List aria-busy={waiting || Boolean(kept)} sx={sermonListSx}>
        {status === 'error' && (
          <Box component="li" role="alert" sx={{ listStyle: 'none', px: 1 }}>
            Search results couldn’t load.{' '}
            <Button onClick={() => refresh()} size="small">
              Retry search
            </Button>
          </Box>
        )}
        {pendingSermonsError && (
          <Typography color="error.main" sx={{ px: { xs: 0.5, sm: 1 } }}>
            Pending uploads could not be refreshed. Reload this page to retry.
          </Typography>
        )}
        {(verificationFailed || trackedLive.verificationFailed) && (
          <Typography color="error.main" sx={{ px: { xs: 0.5, sm: 1 } }}>
            Sermon upload status could not be verified. Reload this page to retry.
          </Typography>
        )}
        {jobsFailed && <Typography color="error.main">Recent activity could not be refreshed.</Typography>}
        {waiting && !kept ? (
          <SermonRowsLoading hidden={hiddenSermonIds} browse={browse && !failed} />
        ) : (
          rows.map(({ sermon, enableProcessingProgress }) => (
            <SermonListCard
              key={sermon.id}
              sermon={sermon}
              playing={currentSermonId === sermon.id ? playing : false}
              remainingTimeComponent={
                <RemainingTimeComponent
                  playing={currentSermonId === sermon.id ? playing : false}
                  duration={sermon.durationSeconds}
                />
              }
              trackProgressComponent={
                <TrackProgressComponent
                  playing={currentSermonId === sermon.id ? playing : false}
                  duration={sermon.durationSeconds}
                />
              }
              audioPlayerCurrentSermonId={currentSermonId}
              audioPlayerSetCurrentSermon={setCurrentSermon}
              subscriptionOwnedByParent
              enableProcessingProgress={enableProcessingProgress}
            />
          ))
        )}
        {ready && !failed && !displayRows.length && (
          <Typography sx={{ px: { xs: 0.5, sm: 1 } }} color="text.secondary">
            {searchText ? `No results for "${searchText}".` : 'No sermons found. Upload a sermon to get started.'}
          </Typography>
        )}
      </List>
    </Box>
  );
};

export default SearchResultSermonList;
