import { reloadPage, usePullRefresh } from '../../components/PullToRefresh';
import { rememberPage, previewPage } from '../../utils/browsePreview';
import { phase, milestone } from '../../utils/pageTiming';
import deferred from '../../components/deferred';
/**
 * Admin page for managing media series
 * - Publishers see only their own series
 * - Admins see all series with owner info
 * - Click to navigate to series details page
 */
import Box from '@mui/material/Box';
import AppLayout from '../../layout/AppLayout';
import Button from '@mui/material/Button';
import firestore, {
  collection,
  limit,
  orderBy,
  query,
  where,
  getDocs,
  onSnapshot,
  startAfter,
  type QueryDocumentSnapshot,
} from '../../firebase/firestore';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import SeriesCard from '../../components/SeriesCard';
import Skeleton from '@mui/material/Skeleton';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import { createFunctionV2 } from '../../utils/createFunction';
import Alert from '@mui/material/Alert';
import { isDurableJobTerminal } from '@upperroom/contracts/temporal';
import { useDurableJob, useVisibleJobs } from '../../hooks/useDurableJobs';
import { submitDurableIntent } from '../../utils/durableJobs';
import Card from '@mui/material/Card';
import AddIcon from '@mui/icons-material/Add';
import CollectionsIcon from '@mui/icons-material/Collections';
import { Series, seriesConverter } from '../../types/Series';
import TextField from '@mui/material/TextField';
import Select from '@mui/material/Select';
import MenuItem from '@mui/material/MenuItem';
import InputLabel from '@mui/material/InputLabel';
import FormControl from '@mui/material/FormControl';
import InputAdornment from '@mui/material/InputAdornment';
import SearchIcon from '@mui/icons-material/Search';
import useAuth from '../../context/user/UserContext';
import type { DirectoryUser as AppUser } from '../../types/User';
import type { GetUsersByIdsInputType, GetUsersByIdsOutputType } from '@upperroom/contracts/getUsersByIds';
import { formatLockBusyRetryMessage, parseLockBusyDetails } from '../../utils/callableConcurrency';
import { reportHandledError } from '../../utils/reportHandledError';

const NewSeriesPopup = deferred(() => import('../../components/NewSeriesPopup'));
const EntityJobHistory = deferred(() => import('../../components/jobs/EntityJobHistory'));
const DeleteEntityPopup = deferred(() => import('../../components/DeleteEntityPopup'));

const ITEMS_PER_PAGE = 20;
const seriesGrid = {
  display: 'grid',
  gridTemplateColumns: 'minmax(0, 1fr)',
  gap: { xs: 2, md: 2.5 },
  // Base columns on space left after the sidebar, gutters and scrollbars.
  '@container (min-width: 536px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' },
  '@container (min-width: 856px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' },
};

type FilterType = 'all' | 'published' | 'draft';

const getLockBusyMessage = (error: unknown, fallbackMessage: string): string => {
  const lockBusyDetails = parseLockBusyDetails(error);
  if (!lockBusyDetails) {
    return fallbackMessage;
  }

  return formatLockBusyRetryMessage(fallbackMessage, lockBusyDetails);
};

const getErrorMessage = (error: unknown, fallbackMessage: string): string => {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return fallbackMessage;
};

type SeriesDeletion = { uid: string; jobId: string; seriesId: string; name: string };

// Follow the exact accepted request until it settles. A removed row or a job
// falling out of the shared active window does not prove the cleanup succeeded.
function SeriesDeleteStatus({
  request,
  onSettled,
}: {
  request: SeriesDeletion;
  onSettled: (request: SeriesDeletion, succeeded: boolean) => void;
}) {
  const { job, stale, error, loading } = useDurableJob(request.jobId);
  const matching =
    job?.kind === 'series.delete' &&
    job.entity.type === 'series' &&
    job.entity.id === request.seriesId &&
    job.requestedBy === request.uid;
  useEffect(() => {
    if (!stale && !error && matching && job && isDurableJobTerminal(job.state)) {
      onSettled(request, job.state === 'succeeded');
    }
  }, [job, matching, stale, error, request, onSettled]);
  const uncertain = error || (!loading && (stale || !matching));
  const attention = job?.state === 'needs_attention' || job?.state === 'waiting_for_auth';
  return (
    <Alert role="status" severity={uncertain || attention ? 'warning' : 'info'} sx={{ mb: 1 }}>
      {uncertain
        ? 'Checking deletion status for “' + request.name + '”. Please don’t submit again.'
        : attention
        ? 'Deletion of “' + request.name + '” needs review.'
        : 'Deleting “' + request.name + '”… You can leave this page.'}
    </Alert>
  );
}

const AdminSeriesPage = () => {
  const { user } = useAuth();
  usePullRefresh(reloadPage);
  const [seriesList, setSeriesList] = useState<Series[]>([]);
  const [ownerById, setOwnerById] = useState<Record<string, AppUser>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [filter, setFilter] = useState<FilterType>('all');
  const [newSeriesPopup, setNewSeriesPopup] = useState<boolean>(false);
  const [editSeriesPopup, setEditSeriesPopup] = useState<boolean>(false);
  const [deleteSeriesPopup, setDeleteSeriesPopup] = useState<boolean>(false);
  const [selectedSeries, setSelectedSeries] = useState<Series | undefined>();
  const [isDeleting, setIsDeleting] = useState<boolean>(false);
  const [deletions, setDeletions] = useState<SeriesDeletion[]>([]);
  const [unconfirmed, setUnconfirmed] = useState<SeriesDeletion[]>([]);
  const settleDelete = useCallback((request: SeriesDeletion, succeeded: boolean) => {
    setDeletions((previous) => previous.filter((item) => item.jobId !== request.jobId));
    if (succeeded) {
      // Filter results after the first page are fetched once and have no listener.
      setSeriesList((previous) => previous.filter((item) => item.id !== request.seriesId));
    } else {
      setUnconfirmed((previous) => [...previous.filter((item) => item.jobId !== request.jobId), request]);
    }
  }, []);

  const isAdmin = user?.isAdmin() ?? false;

  // Share the existing bounded activity stream. A draft accepted by an older
  // backend remains visible even when its dialog closes during a worker start.
  const { jobs: activeJobs } = useVisibleJobs(true);
  const myDeletions = deletions.filter((request) => request.uid === user?.uid);
  const pendingDeleteIds = new Set([
    ...myDeletions.map((request) => request.seriesId),
    ...activeJobs
      .filter((job) => job.kind === 'series.delete' && job.entity.type === 'series')
      .map((job) => job.entity.id),
  ]);
  const pendingCreates = activeJobs.filter(
    (job) =>
      job.kind === 'series.create' &&
      job.requestedBy === user?.uid &&
      !seriesList.some((series) => series.id === job.entity.id)
  );

  const uid = user?.uid;
  const previews =
    loading && !searchQuery && filter === 'all'
      ? previewPage(
          user,
          'series',
          deletions.map((d) => d.seriesId)
        )
      : [];
  const [cursor, setCursor] = useState<QueryDocumentSnapshot<Series>>();
  const [filterFailed, setFilterFailed] = useState(false);
  const filtering = Boolean(searchQuery) || filter !== 'all';
  const seriesQuery = useCallback(
    (after?: QueryDocumentSnapshot<Series>) => {
      if (!uid) throw new Error('Sign in first');
      return query(
        collection(firestore, 'series'),
        ...(!isAdmin ? [where('ownerId', '==', uid)] : []),
        orderBy('updatedAt', 'desc'),
        ...(after ? [startAfter(after)] : []),
        limit(after ? ITEMS_PER_PAGE * 4 : ITEMS_PER_PAGE)
      ).withConverter(seriesConverter);
    },
    [uid, isAdmin]
  );

  // A refreshed sign-in token is a new user object for the same viewer. It must
  // not restart the list; the page itself remounts when the uid or role changes.
  const viewer = useRef(user);
  useEffect(() => {
    viewer.current = user;
  }, [user]);
  // A refused or failed listener is finished. Start another when something that could change
  // the answer happens: a refreshed token, returning to the page or reconnecting.
  const [attempt, setAttempt] = useState(0);
  const failedRef = useRef(false);
  const recover = useCallback(() => {
    if (!failedRef.current || document.visibilityState !== 'visible') return;
    failedRef.current = false;
    setAttempt((count) => count + 1);
  }, []);
  useEffect(recover, [recover, user]);
  useEffect(() => {
    window.addEventListener('focus', recover);
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      window.removeEventListener('focus', recover);
      window.removeEventListener('online', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [recover]);
  useEffect(() => {
    if (!uid) return;
    failedRef.current = false;
    setLoading(true);
    setError(null);
    setCursor(undefined);
    setFilterFailed(false);
    // Observe only the newest page, including drafts completed in another tab.
    // A cached empty query cannot establish that the user's collection is empty.
    return onSnapshot(
      seriesQuery(),
      { includeMetadataChanges: true },
      (snapshot) => {
        if (snapshot.metadata.fromCache) return;
        phase('list_query');
        const rows = snapshot.docs.map((item) => item.data());
        rememberPage(
          viewer.current,
          'series',
          rows.map((series) => ({ id: series.id, label: series.name }))
        );
        setSeriesList(rows);
        setCursor(snapshot.docs.length === ITEMS_PER_PAGE ? snapshot.docs.at(-1) : undefined);
        setLoading(false);
        setError(null);
      },
      (err) => {
        rememberPage(viewer.current, 'series', []);
        failedRef.current = true;
        setError(getErrorMessage(err, 'Failed to fetch series'));
        setLoading(false);
      }
    );
  }, [uid, seriesQuery, attempt]);

  useEffect(() => {
    if (!loading)
      milestone('series', error ? 'error' : 'ready', error ? 'error' : seriesList.length ? 'content' : 'empty');
  }, [loading, error, seriesList.length]);

  // Preserve the existing 100-record filter window, fetching the other 80
  // only on first use. Keystrokes and status changes share that one read.
  useEffect(() => {
    if (!filtering || !cursor || loading || filterFailed) return;
    let cancelled = false;
    void getDocs(seriesQuery(cursor))
      .then((snapshot) => {
        if (cancelled) return;
        const older = snapshot.docs.map((item) => item.data());
        setSeriesList((current) => {
          const found = new Set(current.map((item) => item.id));
          return [...current, ...older.filter((item) => !found.has(item.id))];
        });
        setCursor(undefined);
      })
      .catch(() => {
        if (!cancelled) setFilterFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [filtering, cursor, loading, filterFailed, seriesQuery]);

  // Filter series based on search query and filter type
  const filteredSeries = useMemo(
    () =>
      seriesList
        .filter((series) => {
          // Search filter
          const matchesSearch = searchQuery ? series.name.toLowerCase().includes(searchQuery.toLowerCase()) : true;

          // Status filter
          let matchesFilter = true;
          if (filter === 'published') {
            matchesFilter = !!series.subsplashId;
          } else if (filter === 'draft') {
            matchesFilter = !series.subsplashId;
          }

          return matchesSearch && matchesFilter;
        })
        .slice(0, ITEMS_PER_PAGE),
    [seriesList, searchQuery, filter]
  );

  useEffect(() => {
    if (!isAdmin) {
      setOwnerById({});
      return;
    }

    const ownerIds = Array.from(
      new Set(
        filteredSeries
          .map((series) => series.ownerId)
          .filter((ownerId): ownerId is string => Boolean(ownerId && ownerId !== user?.uid))
      )
    );

    if (ownerIds.length === 0) {
      setOwnerById({});
      return;
    }

    let cancelled = false;
    const getUsersByIds = createFunctionV2<GetUsersByIdsInputType, GetUsersByIdsOutputType>('getusersbyids');

    getUsersByIds({ uids: ownerIds })
      .then((result) => {
        if (cancelled || result.status !== 'success') {
          return;
        }

        const nextOwnerById: Record<string, AppUser> = {};
        result.data.forEach((owner) => {
          nextOwnerById[owner.uid] = owner as AppUser;
        });
        setOwnerById(nextOwnerById);
      })
      .catch((err) => {
        if (!cancelled) {
          console.error('Error fetching series owners:', err);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isAdmin, filteredSeries, user?.uid]);

  const handleSeriesDelete = async () => {
    if (!selectedSeries || !user || isDeleting || pendingDeleteIds.has(selectedSeries.id)) return;

    try {
      setIsDeleting(true);

      const receipt = await submitDurableIntent({
        kind: 'series.delete',
        entity: { type: 'series', id: selectedSeries.id },
        payload: { input: {} },
      });
      const request = { uid: user.uid, jobId: receipt.jobId, seriesId: selectedSeries.id, name: selectedSeries.name };
      setDeletions((previous) => [...previous.filter((item) => item.jobId !== request.jobId), request]);
      setUnconfirmed((previous) => previous.filter((item) => item.seriesId !== request.seriesId));
      setDeleteSeriesPopup(false);
    } catch (err: unknown) {
      console.error('Error deleting series:', err);
      const fallbackMessage = `Error deleting series: ${getErrorMessage(err, 'Unknown error')}`;
      reportHandledError(err, {
        area: 'admin-series-list',
        action: 'delete-series',
        extras: {
          seriesId: selectedSeries.id,
        },
      });
      alert(getLockBusyMessage(err, fallbackMessage));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleSeriesCreated = (newSeries: Series) => {
    setFilter('all');
    setSearchQuery('');
    setSeriesList((prev) => [newSeries, ...prev.filter((item) => item.id !== newSeries.id)]);
  };

  const handleEditSeries = useCallback((s: Series) => {
    setSelectedSeries(s);
    setEditSeriesPopup(true);
  }, []);

  const handleDeleteSeriesClick = useCallback((s: Series) => {
    setSelectedSeries(s);
    setDeleteSeriesPopup(true);
  }, []);

  if (!user) {
    return (
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '50vh',
        }}
      >
        <CircularProgress />
      </Box>
    );
  }

  return (
    <>
      <Box sx={{ maxWidth: 1200, mx: 'auto', width: '100%', containerType: 'inline-size' }}>
        {error ? (
          <Box sx={{ textAlign: 'center', py: 4 }}>
            <Typography color="error">{`Error: ${error}`}</Typography>
          </Box>
        ) : (
          <>
            {/* Header */}
            <Box
              sx={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 1,
                mb: 2.5,
              }}
            >
              <Typography
                component="h1"
                variant="h4"
                sx={{ fontWeight: 700, fontSize: { xs: '1.15rem', sm: '1.5rem' }, letterSpacing: '-.02em' }}
              >
                Manage Series
              </Typography>
              <Button
                variant="contained"
                sx={{ minHeight: 42, px: { xs: 1.25, sm: 2 } }}
                startIcon={<AddIcon />}
                onClick={() => setNewSeriesPopup(true)}
              >
                Add Series
              </Button>
            </Box>

            {/* Filters */}
            <Box
              sx={{
                display: 'flex',
                gap: { xs: 1, sm: 1.5 },
                mb: { xs: 2, sm: 3 },
                '@media (max-width: 359px)': { flexDirection: 'column' },
              }}
            >
              <TextField
                placeholder="Search series"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                size="small"
                sx={{ flex: 1, minWidth: 0, '& input': { textOverflow: 'ellipsis' } }}
                inputProps={{ 'aria-label': 'Search series' }}
                InputProps={{
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchIcon color="action" />
                    </InputAdornment>
                  ),
                }}
              />
              <FormControl
                size="small"
                sx={{ width: { xs: 118, sm: 200 }, flexShrink: 0, '@media (max-width: 359px)': { width: '100%' } }}
              >
                <InputLabel id="status-filter-label">Status</InputLabel>
                <Select
                  value={filter}
                  label="Status"
                  renderValue={(value) => ({ all: 'All', published: 'Published', draft: 'Draft' }[value])}
                  labelId="status-filter-label"
                  onChange={(e) => setFilter(e.target.value as FilterType)}
                >
                  <MenuItem value="all">All</MenuItem>
                  <MenuItem value="published">Published to Subsplash</MenuItem>
                  <MenuItem value="draft">Draft (Not Published)</MenuItem>
                </Select>
              </FormControl>
            </Box>

            {myDeletions.map((request) => (
              <SeriesDeleteStatus key={request.jobId} request={request} onSettled={settleDelete} />
            ))}
            {unconfirmed
              .filter((request) => request.uid === user.uid)
              .map((request) => (
                <Alert
                  key={request.jobId}
                  severity="warning"
                  sx={{ mb: 1 }}
                  onClose={() => setUnconfirmed((previous) => previous.filter((item) => item.jobId !== request.jobId))}
                >
                  Couldn’t confirm deletion of “{request.name}”. Check the Series before trying again.
                </Alert>
              ))}
            {pendingCreates.map((job) => (
              <Alert
                key={job.jobId}
                severity={job.state === 'needs_attention' ? 'warning' : 'info'}
                role="status"
                sx={{ mb: 1 }}
              >
                {job.state === 'needs_attention' ? 'Review needed for' : 'Creating'} {job.entity.label || 'your series'}
                {job.state === 'needs_attention' ? '.' : '… You can leave this page.'}
              </Alert>
            ))}
            {/* Series List */}
            {filtering && filterFailed ? (
              <Button onClick={() => setFilterFailed(false)}>Could not load older series. Retry</Button>
            ) : filtering && cursor ? (
              <Typography role="status">Checking older series…</Typography>
            ) : null}
            {loading ? (
              <Box sx={seriesGrid} role="status" aria-label="Loading series">
                {Array.from({ length: previews.length || 6 }, (_, index) => (
                  <Card key={index} aria-hidden="true" sx={{ borderRadius: '14px' }}>
                    <Skeleton variant="rectangular" sx={{ aspectRatio: '16 / 9', height: 'auto' }} />
                    <Box sx={{ p: 2 }}>
                      {previews[index] ? (
                        <Typography noWrap fontWeight={600}>
                          {previews[index].label}
                        </Typography>
                      ) : (
                        <Skeleton width="72%" />
                      )}
                      <Skeleton width="45%" />
                    </Box>
                  </Card>
                ))}
              </Box>
            ) : filteredSeries.length === 0 &&
              ((filtering && cursor) || pendingCreates.length > 0) ? null : filteredSeries.length === 0 ? (
              <Card
                sx={{
                  borderRadius: 1,
                  textAlign: 'center',
                  py: 6,
                  px: 3,
                  border: '2px dashed',
                  borderColor: 'divider',
                  bgcolor: 'transparent',
                }}
              >
                <CollectionsIcon sx={{ fontSize: 48, color: 'text.disabled', mb: 2 }} />
                <Typography variant="h6" color="text.secondary" gutterBottom>
                  {searchQuery || filter !== 'all' ? 'No series found matching your filters' : 'No series yet'}
                </Typography>
                <Typography variant="body2" color="text.disabled" sx={{ mb: 3 }}>
                  {searchQuery || filter !== 'all'
                    ? 'Try adjusting your search or filter'
                    : 'Create your first series to organize your content'}
                </Typography>
                {!searchQuery && filter === 'all' && (
                  <Button
                    variant="contained"
                    sx={{ minHeight: 42, px: { xs: 1.25, sm: 2 } }}
                    startIcon={<AddIcon />}
                    onClick={() => setNewSeriesPopup(true)}
                  >
                    Create Your First Series
                  </Button>
                )}
              </Card>
            ) : (
              <Box component="section" aria-label="Series" sx={seriesGrid}>
                {filteredSeries.map((series) => (
                  <SeriesCard
                    key={series.id}
                    series={series}
                    owner={
                      isAdmin && series.ownerId && series.ownerId !== user.uid ? ownerById[series.ownerId] : undefined
                    }
                    disableButtons={pendingDeleteIds.has(series.id) || (isDeleting && selectedSeries?.id === series.id)}
                    deletionPending={pendingDeleteIds.has(series.id)}
                    onEdit={handleEditSeries}
                    onDelete={handleDeleteSeriesClick}
                  />
                ))}
              </Box>
            )}
          </>
        )}
      </Box>

      {deleteSeriesPopup && (
        <DeleteEntityPopup
          entityBeingDeleted="series"
          itemName={selectedSeries?.name}
          handleDelete={handleSeriesDelete}
          deleteConfirmationPopup={deleteSeriesPopup}
          setDeleteConfirmationPopup={setDeleteSeriesPopup}
          isDeleting={isDeleting}
        />
      )}

      {selectedSeries && <EntityJobHistory entity={{ type: 'series', id: selectedSeries.id }} />}
      {newSeriesPopup && (
        <NewSeriesPopup open={newSeriesPopup} setOpen={setNewSeriesPopup} onSeriesCreated={handleSeriesCreated} />
      )}

      {editSeriesPopup && selectedSeries && (
        <NewSeriesPopup open={editSeriesPopup} setOpen={setEditSeriesPopup} existingSeries={selectedSeries} />
      )}
    </>
  );
};

const ProtectedAdminSeriesPage = () => {
  const { user } = useAuth();

  // Allow both admins and publishers to see this page
  if (!user?.canPublish()) {
    return (
      <Box
        sx={{
          display: 'flex',
          justifyContent: 'center',
          alignItems: 'center',
          minHeight: '50vh',
        }}
      >
        <Typography color="text.secondary">You don&apos;t have permission to view this page.</Typography>
      </Box>
    );
  }

  return <AdminSeriesPage key={JSON.stringify([user.uid, user.role])} />;
};

ProtectedAdminSeriesPage.PageLayout = AppLayout;

export default ProtectedAdminSeriesPage;
