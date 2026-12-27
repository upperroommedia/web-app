import { phase, milestone } from '../utils/pageTiming';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useHits, useInstantSearch } from 'react-instantsearch';
import List from '@mui/material/List';
import Box from '@mui/material/Box';
import { BoxProps } from '@mui/system/Box';
import useAudioPlayer from '../context/audio/audioPlayerContext';
import { usePlaybackPlaying } from '../context/audio/audioPlayback';
import SermonListCardSkeloten from './skeletons/SermonListCardSkeloten';
import Typography from '@mui/material/Typography';
import SermonListCard from './SermonListCard';
import RemainingTimeComponent from './RemainingTimeComponent';
import TrackProgressComponent from './TrackProgressComponent';
import firestore, { collection, documentId, limit, onSnapshot, orderBy, query, where } from '../firebase/firestore';
import { sermonConverter } from '../types/Sermon';
import { Sermon } from '../types/SermonTypes';
import { useCollection } from 'react-firebase-hooks/firestore';
import { normalizeAlgoliaSermonHit, type AlgoliaSermonHit } from '../utils/algolia/searchRecords';
import {
  hasPendingSermonLeavingSearch,
  reconcileAdminSermonSearchResults,
  sermonResultCount,
} from '../utils/sermonSearchResults';
import { useVisibleJobs } from '../hooks/useDurableJobs';
import { trackedSermons } from '../utils/sermonActivity';
import useAuth from '../context/user/UserContext';

const FIRESTORE_IN_QUERY_LIMIT = 30;
const HYDRATION_SKELETON_DELAY_MS = 1000;
const UNAUTHENTICATED_UPLOADER_SENTINEL = '__unauthenticated__';

const chunkIds = (ids: string[], chunkSize: number): string[][] => {
  const chunks: string[][] = [];

  for (let index = 0; index < ids.length; index += chunkSize) {
    chunks.push(ids.slice(index, index + chunkSize));
  }

  return chunks;
};

const useDelayedTrue = (value: boolean, delayMs: number): boolean => {
  const [delayedValue, setDelayedValue] = useState(false);

  useEffect(() => {
    const timeoutId = window.setTimeout(
      () => {
        setDelayedValue(value);
      },
      value ? delayMs : 0
    );

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [delayMs, value]);

  return value && delayedValue;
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
  const sermonIdsKey = useMemo(() => sermonIds.join('\u0000'), [sermonIds]);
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
    const chunkSnapshots = new Map<number, { ids: string[]; records: Record<string, Sermon>; resolved: boolean }>();
    const failedChunkIds = new Set<number>();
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

    const unsubscribeCallbacks = chunkIds(subscribedIds, FIRESTORE_IN_QUERY_LIMIT).map((idChunk, chunkIndex) => {
      const queryConstraints = [
        where(documentId(), 'in', idChunk),
        ...(viewer.isAdmin ? [] : [where('uploaderId', '==', viewer.uid ?? UNAUTHENTICATED_UPLOADER_SENTINEL)]),
      ];
      const sermonsQuery = query(collection(firestore, 'sermons').withConverter(sermonConverter), ...queryConstraints);

      return onSnapshot(
        sermonsQuery,
        { includeMetadataChanges: true },
        (snapshot) => {
          const nextChunkRecords: Record<string, Sermon> = {};
          snapshot.docs.forEach((docSnapshot) => {
            nextChunkRecords[docSnapshot.id] = docSnapshot.data();
          });
          chunkSnapshots.set(chunkIndex, {
            ids: idChunk,
            records: nextChunkRecords,
            resolved: !snapshot.metadata.fromCache,
          });
          updateState();
        },
        (error) => {
          console.error('Failed to hydrate visible sermon hits from Firestore', error);
          failedChunkIds.add(chunkIndex);
          chunkSnapshots.delete(chunkIndex);
          updateState();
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
}

const SearchResultSermonList = ({ hiddenSermonIds = [], ...props }: SearchResultSermonListProps) => {
  const { hits } = useHits();
  const { status, results, indexUiState, refresh } = useInstantSearch();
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
  const trackedLive = useLiveVisibleSermons(trackedIds, { uid: userUid, isAdmin });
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
  const unresolvedVisibleHitIds = useMemo(
    () => visibleHitIds.filter((sermonId) => !resolvedLiveSermonIds.has(sermonId)),
    [resolvedLiveSermonIds, visibleHitIds]
  );
  const unresolvedVisibleHitCount = unresolvedVisibleHitIds.length;
  const hasUnresolvedVisibleHits = unresolvedVisibleHitCount > 0;
  const { visiblePendingSermons, visibleAlgoliaHits, displayRows } = useMemo(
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
  const hasVisibleHits = visibleAlgoliaHits.length > 0;
  const hasVisiblePending = showPendingOverlay && visiblePendingSermons.length > 0;
  const isHydratingVisibleHits = hasSettledResults && visibleHitIds.length > 0 && hasUnresolvedVisibleHits;
  const isLoadingState =
    status === 'stalled' && !hasVisibleHits && !hasVisiblePending && unresolvedVisibleHitCount === 0;
  const shouldRenderHits = hasVisibleHits || hasSettledResults || hasVisiblePending;
  useEffect(() => {
    if (hasSettledResults) phase('search_hits');
    if (verificationFailed || status === 'error' || pendingSermonsError) {
      milestone('sermons', 'error', 'error');
    } else if (
      hasSettledResults &&
      !hasUnresolvedVisibleHits &&
      (!showPendingOverlay || pendingSermonsServerConfirmed)
    ) {
      milestone('sermons', 'ready', displayRows.length ? 'content' : 'empty');
    }
  }, [
    hasSettledResults,
    verificationFailed,
    status,
    pendingSermonsError,
    hasUnresolvedVisibleHits,
    showPendingOverlay,
    pendingSermonsServerConfirmed,
    displayRows.length,
  ]);

  const shouldShowHydrationSkeletons = useDelayedTrue(
    shouldRenderHits && unresolvedVisibleHitCount > 0 && !verificationFailed,
    HYDRATION_SKELETON_DELAY_MS
  );
  const shouldShowEmptyState =
    hasSettledResults &&
    (!showPendingOverlay || pendingSermonsServerConfirmed) &&
    !verificationFailed &&
    !trackedLive.verificationFailed &&
    !isHydratingVisibleHits &&
    visibleAlgoliaHits.length === 0 &&
    (!showPendingOverlay || visiblePendingSermons.length === 0);

  const extraRows = visiblePendingSermons.filter(({ id }) => !visibleHitIds.includes(id)).length;
  const waiting =
    !hasSettledResults ||
    (!displayRows.length && (!shouldShowEmptyState || trackedIds.some((id) => !trackedLive.resolvedIds.has(id))));
  return (
    <Box display="flex" flexDirection="column" justifyContent="start" flex={3} overflow="hidden" {...props}>
      <Typography
        variant="subtitle1"
        sx={{ px: { xs: 1, sm: 1.5 }, fontSize: { xs: '0.65rem', sm: '0.8rem' }, color: 'text.secondary' }}
      >
        {status === 'error' || verificationFailed || pendingSermonsError || trackedLive.verificationFailed
          ? 'Search incomplete'
          : waiting
          ? 'Loading...'
          : sermonResultCount(results.nbHits, hits.length, displayRows.length, extraRows)}
      </Typography>
      <List
        sx={{
          maxWidth: '1200px',
          width: '100%',
          overflow: 'hidden',
          px: { xs: 0, sm: 1 },
          py: { xs: 0.5, sm: 1 },
        }}
      >
        {status === 'error' && (
          <Typography component="div">
            <Box fontWeight="bold" display="inline">
              Error: Algolia search errored please try again later
            </Box>
          </Typography>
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
        {isLoadingState && [...Array(20)].map((_, i) => <SermonListCardSkeloten key={`sermonListCardSkeloten_${i}`} />)}
        {shouldRenderHits &&
          displayRows.map(({ sermon, enableProcessingProgress }) => (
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
          ))}
        {shouldShowHydrationSkeletons &&
          unresolvedVisibleHitIds.map((sermonId) => <SermonListCardSkeloten key={`hydrating-sermon-${sermonId}`} />)}
        {shouldShowEmptyState && !waiting && (
          <Typography sx={{ px: { xs: 0.5, sm: 1 } }} color="text.secondary">
            {searchText ? `No results for "${searchText}".` : 'No sermons found. Upload a sermon to get started.'}
          </Typography>
        )}
      </List>
    </Box>
  );
};

export default SearchResultSermonList;
