import { Sermon, sermonStatusType } from '../types/SermonTypes';

interface ReconcileAdminSermonSearchResultsInput {
  algoliaHits: Sermon[];
  pendingSermons: Sermon[];
  tracked?: Sermon[];
  pendingSermonsServerConfirmed: boolean;
  showPendingOverlay: boolean;
  hasSettledResults: boolean;
  liveSermonsById: Record<string, Sermon>;
  resolvedLiveSermonIds: Set<string>;
}

interface ReconcileAdminSermonSearchResultsOutput {
  confirmedVisibleHitIds: Set<string>;
  visiblePendingSermons: Sermon[];
  visibleAlgoliaHits: Sermon[];
  displayRows: Array<{
    sermon: Sermon;
    enableProcessingProgress: boolean;
  }>;
}

// Media recovery probes deliberately reserve skeletal records in the normal
// collection. Keep their audit history out of the uploader browse surface.
function isVisibleSermon(sermon: Sermon | undefined): sermon is Sermon {
  return Boolean(sermon && (sermon.title?.trim() || !/^media-recovery-[a-f0-9-]{36}$/.test(sermon.id)));
}

export const reconcileAdminSermonSearchResults = ({
  algoliaHits,
  pendingSermons,
  tracked = [],
  pendingSermonsServerConfirmed,
  showPendingOverlay,
  hasSettledResults,
  liveSermonsById,
  resolvedLiveSermonIds,
}: ReconcileAdminSermonSearchResultsInput): ReconcileAdminSermonSearchResultsOutput => {
  // Firestore may emit an old cached PROCESSING value before its server snapshot.
  // Only server-resolved documents can supply an upload status for indexed hits.
  const hydratedAlgoliaHits = algoliaHits
    .map((sermon) => (resolvedLiveSermonIds.has(sermon.id) ? liveSermonsById[sermon.id] : undefined))
    .filter(isVisibleSermon);
  const hydratedAlgoliaHitsById = new Map(hydratedAlgoliaHits.map((sermon) => [sermon.id, sermon]));
  const algoliaHitsById = new Map(algoliaHits.map((sermon) => [sermon.id, sermon]));

  const confirmedVisibleHitIds = new Set(
    algoliaHits
      .filter((sermon) => resolvedLiveSermonIds.has(sermon.id) && isVisibleSermon(liveSermonsById[sermon.id]))
      .map((sermon) => sermon.id)
  );

  const pending =
    showPendingOverlay && pendingSermonsServerConfirmed
      ? pendingSermons
          .map((sermon) => (resolvedLiveSermonIds.has(sermon.id) ? liveSermonsById[sermon.id] : sermon))
          .filter(isVisibleSermon)
          .filter((sermon) => {
            if (!hasSettledResults) {
              return true;
            }

            const hydratedHit = hydratedAlgoliaHitsById.get(sermon.id);
            if (!hydratedHit) {
              return true;
            }

            return (algoliaHitsById.get(sermon.id)?.editedAtMillis ?? 0) < (sermon.editedAtMillis ?? 0);
          })
      : [];

  const pinned = showPendingOverlay ? tracked.filter(isVisibleSermon) : [];
  const pinnedIds = new Set(pinned.map((item) => item.id));
  const visiblePendingSermons = [...pinned, ...pending.filter((item) => !pinnedIds.has(item.id))];
  const visiblePendingIds = new Set(visiblePendingSermons.map((sermon) => sermon.id));

  return {
    confirmedVisibleHitIds,
    visiblePendingSermons,
    visibleAlgoliaHits: hydratedAlgoliaHits.filter((sermon) => !visiblePendingIds.has(sermon.id)),
    displayRows: [
      ...visiblePendingSermons.map((sermon) => ({
        sermon,
        enableProcessingProgress: sermon.status.audioStatus === sermonStatusType.PROCESSING,
      })),
      ...hydratedAlgoliaHits
        .filter((sermon) => !visiblePendingIds.has(sermon.id))
        .map((sermon) => ({
          sermon,
          enableProcessingProgress: sermon.status.audioStatus === sermonStatusType.PROCESSING,
        })),
    ],
  };
};

/** An open list needs new search results when its confirmed pending overlay
 * drops a Sermon absent from the current hits. Firestore still verifies hits. */
export function hasPendingSermonLeavingSearch(
  previous: ReadonlySet<string>,
  current: ReadonlySet<string>,
  visibleHitIds: readonly string[],
  hidden: ReadonlySet<string>
) {
  const hits = new Set(visibleHitIds);
  return [...previous].some((id) => !current.has(id) && !hits.has(id) && !hidden.has(id));
}
