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
import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import AvatarWithDefaultImage from '../../components/AvatarWithDefaultImage';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import { createFunctionV2 } from '../../utils/createFunction';
import Alert from '@mui/material/Alert';
import { isDurableJobTerminal } from '@upperroom/contracts/temporal';
import { useDurableJob, useVisibleJobs } from '../../hooks/useDurableJobs';
import { submitDurableIntent } from '../../utils/durableJobs';
import Link from '../../routing/Link';
import Card from '@mui/material/Card';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Tooltip from '@mui/material/Tooltip';
import DeleteIcon from '@mui/icons-material/Delete';
import EditIcon from '@mui/icons-material/Edit';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import PendingIcon from '@mui/icons-material/Pending';
import AddIcon from '@mui/icons-material/Add';
import CollectionsIcon from '@mui/icons-material/Collections';
import { Series, seriesConverter } from '../../types/Series';
import TextField from '@mui/material/TextField';
import Select from '@mui/material/Select';
import MenuItem from '@mui/material/MenuItem';
import InputLabel from '@mui/material/InputLabel';
import FormControl from '@mui/material/FormControl';
import Chip from '@mui/material/Chip';
import Stack from '@mui/material/Stack';
import InputAdornment from '@mui/material/InputAdornment';
import SearchIcon from '@mui/icons-material/Search';
import useAuth from '../../context/user/UserContext';
import { alpha, useTheme } from '@mui/material/styles';
import UserAvatar from '../../components/UserAvatar';
import type { DirectoryUser as AppUser } from '../../types/User';
import type { GetUsersByIdsInputType, GetUsersByIdsOutputType } from '@upperroom/contracts/getUsersByIds';
import { formatLockBusyRetryMessage, parseLockBusyDetails } from '../../utils/callableConcurrency';
import { reportHandledError } from '../../utils/reportHandledError';

const NewSeriesPopup = deferred(() => import('../../components/NewSeriesPopup'));
const EntityJobHistory = deferred(() => import('../../components/jobs/EntityJobHistory'));
const DeleteEntityPopup = deferred(() => import('../../components/DeleteEntityPopup'));

const ITEMS_PER_PAGE = 20;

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

interface SeriesListItemRowProps {
  deletionPending: boolean;
  series: Series;
  isAdmin: boolean;
  currentUserId: string | undefined;
  owner?: AppUser;
  disableButtons: boolean;
  onEdit: (series: Series) => void;
  onDelete: (series: Series) => void;
}

const SeriesListItemRow = memo(function SeriesListItemRow({
  series,
  isAdmin,
  currentUserId,
  owner,
  disableButtons,
  deletionPending,
  onEdit,
  onDelete,
}: SeriesListItemRowProps) {
  const theme = useTheme();
  const compactSeriesRow = theme.breakpoints.down(750);
  const seriesImage =
    series.images?.find((image) => image.type === 'wide') ||
    series.images?.find((image) => image.type === 'banner') ||
    series.images?.find((image) => image.type === 'square');
  const ownerDisplayName = owner
    ? `${owner.firstName ?? ''} ${owner.lastName ?? ''}`.trim() || owner.displayName || owner.email || owner.uid
    : series.ownerId;
  return (
    <Box>
      <Link href={`/admin/series/${series.id}`} style={{ textDecoration: 'none' }}>
        <Box
          sx={{
            display: 'flex',
            flexDirection: 'row',
            alignItems: 'stretch',
            justifyContent: 'space-between',
            minHeight: { xs: 88, sm: 96 },
            gap: 0,
            cursor: 'pointer',
            transition: 'background-color 0.15s ease',
            '&:hover': { bgcolor: 'action.hover' },
            [compactSeriesRow]: {
              flexDirection: 'column',
            },
          }}
        >
          <Box
            sx={{
              display: 'flex',
              alignItems: 'stretch',
              gap: 0,
              flex: 1,
              minWidth: 0,
            }}
          >
            <AvatarWithDefaultImage
              image={seriesImage}
              altName={`Image of Series: ${series.name}`}
              width={1}
              height={1}
              sizes="(max-width: 750px) 135px, 170px"
              borderRadius={0}
              sx={{
                flexShrink: 0,
                width: 'auto',
                height: '100%',
                aspectRatio: '16 / 9',
                [compactSeriesRow]: {
                  height: 76,
                },
              }}
            />
            <Box
              sx={{
                minWidth: 0,
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'center',
                px: { xs: 1.5, sm: 2 },
                py: { xs: 1.25, sm: 1.5 },
                [compactSeriesRow]: {
                  py: 0.75,
                  px: 1,
                },
              }}
            >
              <Typography
                variant="subtitle1"
                fontWeight={600}
                sx={{
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                  [compactSeriesRow]: {
                    fontSize: '0.84rem',
                    lineHeight: 1.2,
                  },
                }}
              >
                {series.name}
              </Typography>
              {deletionPending && (
                <Typography role="status" variant="caption" color="text.secondary">
                  Deletion pending
                </Typography>
              )}
              <Box
                sx={{
                  display: 'flex',
                  gap: { xs: 0.75, sm: 1 },
                  alignItems: 'center',
                  flexWrap: 'wrap',
                  mt: 0.5,
                  [compactSeriesRow]: {
                    gap: 0.5,
                    mt: 0.35,
                  },
                }}
              >
                <Typography
                  variant="body2"
                  color="text.secondary"
                  sx={{
                    [compactSeriesRow]: {
                      fontSize: '0.72rem',
                      lineHeight: 1.2,
                    },
                  }}
                >
                  {series.itemCount || 0} items
                </Typography>
                {series.subsplashId ? (
                  <Chip
                    icon={<CheckCircleIcon />}
                    label="Published"
                    size="small"
                    color="success"
                    variant="outlined"
                    sx={{
                      height: 22,
                      [compactSeriesRow]: {
                        height: 18,
                        '& .MuiChip-icon': {
                          fontSize: '0.8rem',
                          ml: '5px',
                          mr: '-3px',
                        },
                        '& .MuiChip-label': {
                          fontSize: '0.64rem',
                          px: 0.5,
                        },
                      },
                      '& .MuiChip-label': {
                        px: 0.75,
                      },
                    }}
                  />
                ) : (
                  <Chip
                    icon={<PendingIcon />}
                    label="Draft"
                    size="small"
                    color="warning"
                    variant="outlined"
                    sx={{
                      height: 22,
                      [compactSeriesRow]: {
                        height: 18,
                        '& .MuiChip-icon': {
                          fontSize: '0.8rem',
                          ml: '5px',
                          mr: '-3px',
                        },
                        '& .MuiChip-label': {
                          fontSize: '0.64rem',
                          px: 0.5,
                        },
                      },
                      '& .MuiChip-label': {
                        px: 0.75,
                      },
                    }}
                  />
                )}
                {isAdmin && series.ownerId !== currentUserId && (
                  <Chip
                    avatar={
                      <UserAvatar
                        user={owner}
                        fallbackLabel={ownerDisplayName}
                        sx={{ width: { xs: 18, sm: 20 }, height: { xs: 18, sm: 20 } }}
                      />
                    }
                    label={ownerDisplayName}
                    size="small"
                    variant="outlined"
                    sx={{
                      height: { xs: 22, sm: 26 },
                      borderRadius: 999,
                      pl: { xs: '1px', sm: '2px' },
                      bgcolor: alpha(theme.palette.primary.main, 0.08),
                      maxWidth: {
                        xs: '100%',
                        sm: 'min(100%, 240px)',
                      },
                      [compactSeriesRow]: {
                        height: 18,
                        minWidth: 0,
                        maxWidth: '100%',
                        pl: '1px',
                      },
                      '& .MuiChip-label': {
                        fontSize: { xs: '0.6rem', sm: '0.7rem' },
                        fontWeight: 700,
                        px: { xs: '5px', sm: '8px' },
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        [compactSeriesRow]: {
                          fontSize: '0.58rem',
                          px: '4px',
                        },
                      },
                      '& .MuiChip-avatar': {
                        ml: 0,
                        mr: { xs: '3px', sm: '4px' },
                        width: { xs: 18, sm: 20 },
                        height: { xs: 18, sm: 20 },
                        [compactSeriesRow]: {
                          width: 16,
                          height: 16,
                          mr: '2px',
                        },
                      },
                    }}
                  />
                )}
              </Box>
            </Box>
          </Box>

          <Stack
            direction="row"
            spacing={0.5}
            sx={{
              flexShrink: 0,
              alignItems: 'center',
              px: { xs: 1, sm: 1.5 },
              [compactSeriesRow]: {
                justifyContent: 'flex-end',
                px: 1,
                pb: 0.75,
                pt: 0,
              },
            }}
          >
            <Tooltip title="Edit Series">
              <span>
                <IconButton
                  disabled={disableButtons}
                  aria-label="edit series"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onEdit(series);
                  }}
                  sx={{
                    '&:hover': {
                      bgcolor: alpha(theme.palette.primary.main, 0.15),
                      color: 'primary.main',
                    },
                    [compactSeriesRow]: {
                      width: 28,
                      height: 28,
                      '& svg': {
                        fontSize: '1rem',
                      },
                    },
                  }}
                >
                  <EditIcon />
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title="Delete Series">
              <span>
                <IconButton
                  disabled={disableButtons}
                  aria-label="delete series"
                  onClick={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    onDelete(series);
                  }}
                  sx={{
                    color: 'error.main',
                    '&:hover': {
                      bgcolor: alpha(theme.palette.error.main, 0.15),
                    },
                    [compactSeriesRow]: {
                      width: 28,
                      height: 28,
                      '& svg': {
                        fontSize: '1rem',
                      },
                    },
                  }}
                >
                  <DeleteIcon />
                </IconButton>
              </span>
            </Tooltip>
          </Stack>
        </Box>
      </Link>
    </Box>
  );
});

const AdminSeriesPage = () => {
  const { user } = useAuth();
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

  useEffect(() => {
    if (!uid) return;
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
        setSeriesList(snapshot.docs.map((item) => item.data()));
        setCursor(snapshot.docs.length === ITEMS_PER_PAGE ? snapshot.docs.at(-1) : undefined);
        setLoading(false);
        setError(null);
      },
      (err) => {
        setError(getErrorMessage(err, 'Failed to fetch series'));
        setLoading(false);
      }
    );
  }, [uid, seriesQuery]);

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
      <Box sx={{ maxWidth: 1200, mx: 'auto', width: '100%' }}>
        {error ? (
          <Box sx={{ textAlign: 'center', py: 4 }}>
            <Typography color="error">{`Error: ${error}`}</Typography>
          </Box>
        ) : loading ? (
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
        ) : (
          <>
            {/* Header */}
            <Box
              sx={{
                display: 'flex',
                flexDirection: { xs: 'column', sm: 'row' },
                justifyContent: 'space-between',
                alignItems: { xs: 'flex-start', sm: 'center' },
                gap: 2,
                mb: 4,
              }}
            >
              <Typography variant="h4" fontWeight={700}>
                Manage Series
              </Typography>
              <Button variant="contained" startIcon={<AddIcon />} onClick={() => setNewSeriesPopup(true)}>
                Add Series
              </Button>
            </Box>

            {/* Filters */}
            <Box
              sx={{
                display: 'flex',
                flexDirection: { xs: 'column', sm: 'row' },
                gap: 2,
                mb: 3,
              }}
            >
              <TextField
                placeholder="Search series by name..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                size="small"
                sx={{ flex: 2 }}
                InputProps={{
                  startAdornment: (
                    <InputAdornment position="start">
                      <SearchIcon color="action" />
                    </InputAdornment>
                  ),
                }}
              />
              <FormControl size="small" sx={{ flex: 1, minWidth: { xs: 0, sm: 160 } }}>
                <InputLabel id="status-filter-label">Status</InputLabel>
                <Select
                  value={filter}
                  label="Status"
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
            {filteredSeries.length === 0 &&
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
                  <Button variant="contained" startIcon={<AddIcon />} onClick={() => setNewSeriesPopup(true)}>
                    Create Your First Series
                  </Button>
                )}
              </Card>
            ) : (
              <Card sx={{ borderRadius: 1 }}>
                {filteredSeries.map((series, index) => (
                  <Box key={series.id}>
                    <SeriesListItemRow
                      series={series}
                      isAdmin={isAdmin}
                      currentUserId={user?.uid}
                      owner={series.ownerId ? ownerById[series.ownerId] : undefined}
                      disableButtons={
                        pendingDeleteIds.has(series.id) || (isDeleting && selectedSeries?.id === series.id)
                      }
                      deletionPending={pendingDeleteIds.has(series.id)}
                      onEdit={handleEditSeries}
                      onDelete={handleDeleteSeriesClick}
                    />
                    {index < filteredSeries.length - 1 && <Divider />}
                  </Box>
                ))}
              </Card>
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
