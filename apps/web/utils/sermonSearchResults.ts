import { Sermon, sermonStatusType } from '../types/SermonTypes';

type SermonFilters = Record<string, readonly string[]>;

function normalizeSearch(text: string) {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/\s+/g, ' ');
}

// The first page can include server-confirmed uploads before the search index
// catches up. Never put unrelated recent activity into a filtered result.
function matchesRecent(sermon: Sermon, terms: string[], filters: SermonFilters) {
  const speakers = (sermon.speakers ?? []).map((speaker) => speaker.name);
  for (const [field, values] of Object.entries(filters)) {
    if (!values.length) continue;
    if (field === 'speakers.name') {
      if (!speakers.some((name) => values.includes(name))) return false;
    } else if (field === 'status.subsplash') {
      if (!values.includes(sermon.status.subsplash)) return false;
    } else if (field === 'status.soundCloud') {
      if (!values.includes(sermon.status.soundCloud)) return false;
    } else return false;
  }
  if (!terms.length) return true;
  const text = normalizeSearch(
    [sermon.title, sermon.subtitle, sermon.description, ...speakers, ...(sermon.topics ?? [])].join(' ')
  );
  return terms.every((term) => text.includes(term));
}

export function sermonResultCount(total: number, pageHits: number, rows: number, additional: number) {
  // With multiple pages a pinned sermon might already be indexed on another
  // page. Only report a combined total when we can deduplicate the whole set.
  if (total > pageHits && additional) return `${total} indexed · ${additional} recent outside this page`;
  const count = total <= pageHits ? rows : total;
  return `${count} ${count === 1 ? 'result' : 'results'} found`;
}

interface ReconcileAdminSermonSearchResultsInput {
  searchText?: string;
  filters?: SermonFilters;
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
  searchText = '',
  filters = {},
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

  const terms = normalizeSearch(searchText).split(' ').filter(Boolean);
  const matches = (sermon: Sermon) => matchesRecent(sermon, terms, filters);
  const pending =
    showPendingOverlay && pendingSermonsServerConfirmed
      ? pendingSermons
          .map((sermon) => (resolvedLiveSermonIds.has(sermon.id) ? liveSermonsById[sermon.id] : sermon))
          .filter(isVisibleSermon)
          .filter(matches)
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

  // A job is evidence of recent activity, not a new upload. An indexed
  // sermon keeps its verified document and rank even if its job arrives last.
  const extras = new Map<string, Sermon>();
  for (const sermon of pending) extras.set(sermon.id, sermon);
  if (showPendingOverlay) {
    for (const sermon of tracked) {
      if (!resolvedLiveSermonIds.has(sermon.id) && !extras.has(sermon.id) && isVisibleSermon(sermon) && matches(sermon))
        extras.set(sermon.id, sermon);
    }
  }
  const visiblePendingSermons = [...extras.values()];
  const visibleAlgoliaHits = hydratedAlgoliaHits.filter(({ id }) => !extras.has(id));
  const rows = [...visiblePendingSermons.filter(({ id }) => !confirmedVisibleHitIds.has(id)), ...hydratedAlgoliaHits];
  // Mirror the index's creation-time tie-breaker for unindexed uploads.
  // Keep relevance ordering for actual searches.
  if (!terms.length) rows.sort((a, b) => (b.createdAtMillis ?? 0) - (a.createdAtMillis ?? 0));

  return {
    confirmedVisibleHitIds,
    visiblePendingSermons,
    visibleAlgoliaHits,
    displayRows: rows.map((sermon) => ({
      sermon,
      enableProcessingProgress: sermon.status.audioStatus === sermonStatusType.PROCESSING,
    })),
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

// Pending uploads and the viewer's job windows can change membership on page one.
// Reveal them together with ranked rows, then allow background refreshes in place.
export function sermonPageState(input: {
  opened: boolean;
  failed: boolean;
  hasSettledResults: boolean;
  artificial: boolean;
  hitsVerified: boolean;
  firstPage: boolean;
  pendingVerified: boolean;
  activityVerified: boolean;
  trackedVerified: boolean;
}) {
  const overlaysReady = !input.firstPage || (input.pendingVerified && input.activityVerified && input.trackedVerified);
  const ready = !input.failed && !input.artificial && input.hasSettledResults && input.hitsVerified && overlaysReady;
  const waiting = !input.failed && !ready && (!input.opened || !input.hitsVerified || input.artificial);
  return { ready, waiting };
}
