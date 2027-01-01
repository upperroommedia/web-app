import { useAdminDebug } from '../../../context/user/AdminDebugContext';
/**
 * Sermon Details Page
 * - View full sermon metadata
 * - Play controls
 * - Series information
 * - Inline publishing status (no popup)
 * - Edit and Delete actions
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useRouter } from '../../../routing/useRouter';
import Box from '@mui/material/Box';
import Accordion from '@mui/material/Accordion';
import AccordionSummary from '@mui/material/AccordionSummary';
import AccordionDetails from '@mui/material/AccordionDetails';
import ExpandMoreIcon from '@mui/icons-material/ExpandMore';
import Typography from '@mui/material/Typography';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import LinearProgress from '@mui/material/LinearProgress';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Divider from '@mui/material/Divider';
import Chip from '@mui/material/Chip';
import Alert from '@mui/material/Alert';
import Breadcrumbs from '@mui/material/Breadcrumbs';
import Stack from '@mui/material/Stack';
import TextField from '@mui/material/TextField';
import Autocomplete from '@mui/material/Autocomplete';
import ListItem from '@mui/material/ListItem';
import InputAdornment from '@mui/material/InputAdornment';
import Dialog from '@mui/material/Dialog';
import DialogTitle from '@mui/material/DialogTitle';
import DialogContent from '@mui/material/DialogContent';
import DialogActions from '@mui/material/DialogActions';
import ArrowBackIcon from '@mui/icons-material/ArrowBack';
import EditIcon from '@mui/icons-material/Edit';
import DeleteIcon from '@mui/icons-material/Delete';
import PlayCircleIcon from '@mui/icons-material/PlayCircle';
import PauseCircleIcon from '@mui/icons-material/PauseCircle';
import NavigateNextIcon from '@mui/icons-material/NavigateNext';
import CalendarTodayIcon from '@mui/icons-material/CalendarToday';
import ScheduleIcon from '@mui/icons-material/Schedule';
import UploadIcon from '@mui/icons-material/Upload';
import AddIcon from '@mui/icons-material/Add';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import Link from '../../../routing/Link';
import { alpha, useTheme } from '@mui/material/styles';

import AppLayout from '../../../layout/AppLayout';
import SeriesCover from '../../../components/SeriesCover';
import Image from '../../../components/Image';
import ChevronRightIcon from '@mui/icons-material/ChevronRight';
import AvatarWithDefaultImage from '../../../components/AvatarWithDefaultImage';
import DeleteEntityPopup from '../../../components/DeleteEntityPopup';
import SermonPublishPanel from '../../../components/SermonPublishPanel';
import ViewInApp from '../../../components/ViewInApp';
import firestore, { doc, getDoc, getDocs, collection, query, where, limit } from '../../../firebase/firestore';
import storage, { ref, getDownloadURL } from '../../../firebase/storage';
import { sermonStatusType } from '../../../types/SermonTypes';
import { sermonConverter } from '../../../types/Sermon';
import { Series, seriesConverter } from '../../../types/Series';
import useAuth from '../../../context/user/UserContext';
import useAudioPlayer from '../../../context/audio/audioPlayerContext';
import { usePlaybackActions, usePlaybackPlaying } from '@/context/audio/audioPlayback';
import { createFunctionV2 } from '../../../utils/createFunction';
import UserAvatar from '../../../components/UserAvatar';
import { DirectoryUser, User } from '../../../types/User';
import { GetUsersByIdsInputType, GetUsersByIdsOutputType } from '@upperroom/contracts/getUsersByIds';
import { useDocument } from 'react-firebase-hooks/firestore';
import MuiLink from '@mui/material/Link';
import {
  canEditSermonMetadata,
  isSermonProcessingLocked,
  isSermonPublishedExternally,
} from '../../../utils/sermonEditing';
import { reportHandledError } from '../../../utils/reportHandledError';
import { submitDurableIntent } from '../../../utils/durableJobs';
import EntityJobHistory from '../../../components/jobs/EntityJobHistory';
import JobStatusPanel from '../../../components/jobs/JobStatusPanel';
import { publicationStatus, publishingJob, sermonDeletionStatus } from '../../../utils/sermonActivity';
import { useDurableJob, useEntityJobSummary } from '../../../hooks/useDurableJobs';
import { getSermonProcessing } from '../../../utils/sermonProcessing';
import { getSermonFinalAudioPath } from '../../../utils/uploadUtils';

const getErrorField = (error: unknown, field: 'code' | 'details' | 'message'): string | undefined => {
  if (field === 'message' && error instanceof Error && error.message) {
    return error.message;
  }
  if (typeof error !== 'object' || error === null || !(field in error)) {
    return undefined;
  }
  const value = (error as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
};

const getErrorMessage = (error: unknown, fallbackMessage: string): string =>
  getErrorField(error, 'message') || fallbackMessage;

const SermonDetailsPage = () => {
  const router = useRouter();
  const { user } = useAuth();
  const theme = useTheme();
  const sermonId = router.query.sermonId as string;
  const { currentSermon, setCurrentSermon } = useAudioPlayer();
  const remote = usePlaybackActions();
  const playing = usePlaybackPlaying();
  const pageContainerSx = { maxWidth: 1400, mx: 'auto', width: '100%', px: { xs: 0.5, sm: 2, md: 3 } };

  const [series, setSeries] = useState<Series | null>(null);
  const [uploader, setUploader] = useState<DirectoryUser | User | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [deletePopup, setDeletePopup] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteRequest, setDeleteRequest] = useState<{ jobId: string; sermonId: string; uid: string }>();
  const request =
    deleteRequest && deleteRequest.sermonId === sermonId && deleteRequest.uid === user?.uid ? deleteRequest : undefined;
  const receipt = useDurableJob(request?.jobId);

  // Publishing-related series assignment state
  const [addToSeriesDialogOpen, setAddToSeriesDialogOpen] = useState(false);
  const [ownedSeriesOptions, setOwnedSeriesOptions] = useState<Series[]>([]);
  const [loadingOwnedSeries, setLoadingOwnedSeries] = useState(false);
  const [selectedOwnedSeriesId, setSelectedOwnedSeriesId] = useState('');
  const [ownedSeriesSearchQuery, setOwnedSeriesSearchQuery] = useState('');
  const [isAddingToSeries, setIsAddingToSeries] = useState(false);
  const { enabled: debugMode } = useAdminDebug();
  const [relatedJobId, setRelatedJobId] = useState<string>();
  const { job: relatedJob } = useDurableJob(debugMode ? relatedJobId : undefined);

  // Real-time sermon document listener
  const [sermonSnapshot, sermonLoading, sermonError] = useDocument(
    sermonId ? doc(firestore, 'sermons', sermonId).withConverter(sermonConverter) : null,
    {
      snapshotListenOptions: { includeMetadataChanges: true },
    }
  );
  const sermon = sermonSnapshot?.data();
  const processingEntity = useMemo(() => ({ type: 'sermon' as const, id: sermonId ?? '' }), [sermonId]);
  const { jobs: sermonJobs, stale, rechecking } = useEntityJobSummary(processingEntity, sermon?.activeDurableJobs);
  // Keep a known status on screen while its connection is re-established.
  const sermonJobsStale = stale && !rechecking;
  const deletion = request
    ? sermonDeletionStatus(receipt.jobs, sermonId, receipt.stale || Boolean(receipt.error), request)
    : sermonDeletionStatus(sermonJobs, sermonId, sermonJobsStale);
  const processing =
    sermon &&
    getSermonProcessing(
      sermonJobs,
      sermonSnapshot?.metadata.fromCache ? undefined : sermon.status.audioStatus,
      sermonJobsStale
    );
  const isAdmin = user?.isAdmin() ?? false;
  const canPublish = user?.canPublish() ?? false;
  const isCurrentlyPlaying = currentSermon?.id === sermonId && playing;
  const buildSeriesPreview = useCallback(
    (seriesId: string): Series => ({
      id: seriesId,
      name: sermon?.seriesName || 'Series',
      subtitle: '',
      summary: '',
      images: sermon?.seriesImage ? [sermon.seriesImage] : [],
      itemCount: 0,
      publishedItemCount: 0,
      status: 'draft',
      subsplashId: '',
      ownerId: '',
      createdAt: null,
      updatedAt: null,
    }),
    [sermon?.seriesImage, sermon?.seriesName]
  );
  const refreshSeriesState = useCallback(async (seriesId: string) => {
    const latestSeriesSnapshot = await getDoc(doc(firestore, 'series', seriesId).withConverter(seriesConverter));
    if (latestSeriesSnapshot.exists()) {
      setSeries(latestSeriesSnapshot.data());
    } else {
      setSeries(null);
    }
  }, []);

  const [resolvedSourceAudio, setResolvedSourceAudio] = useState<{
    sermonId: string;
    storagePath: string;
    url: string;
  } | null>(null);
  const sourceSermonId = sermon?.id;
  const sourceYouTubeUrl = sermon?.youtubeUrl;
  const sourceStoragePath = sermon ? getSermonFinalAudioPath(sermon) : undefined;
  const sourceAudioUrl =
    !sourceYouTubeUrl &&
    resolvedSourceAudio &&
    resolvedSourceAudio.sermonId === sourceSermonId &&
    resolvedSourceAudio.storagePath === sourceStoragePath
      ? resolvedSourceAudio.url
      : null;
  useEffect(() => {
    let cancelled = false;
    if (!sourceSermonId || !sourceStoragePath || sourceYouTubeUrl) return;
    getDownloadURL(ref(storage, sourceStoragePath))
      .then((url) => {
        if (!cancelled) setResolvedSourceAudio({ sermonId: sourceSermonId, storagePath: sourceStoragePath, url });
      })
      .catch(() => {
        if (!cancelled) setResolvedSourceAudio(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sourceSermonId, sourceYouTubeUrl, sourceStoragePath]);

  // Fetch series and uploader when relevant ids change (narrow deps to avoid refetch on every sermon snapshot)
  useEffect(() => {
    if (!sermon) return;

    if (!isAdmin && !canPublish && sermon.uploaderId !== user?.uid) {
      setError('You do not have permission to view this sermon');
      return;
    }
    setError(null);

    if (sermon.seriesId) {
      setSeries(buildSeriesPreview(sermon.seriesId));
      getDoc(doc(firestore, 'series', sermon.seriesId).withConverter(seriesConverter))
        .then((seriesDoc) => {
          if (seriesDoc.exists()) {
            setSeries(seriesDoc.data());
          }
        })
        .catch((err) => {
          console.error('Error fetching series:', err);
        });
    } else {
      setSeries(null);
    }

    if (sermon.uploaderId) {
      if (user?.uid === sermon.uploaderId) {
        setUploader(user);
      } else {
        const getUsersByIds = createFunctionV2<GetUsersByIdsInputType, GetUsersByIdsOutputType>('getusersbyids');
        getUsersByIds({ uids: [sermon.uploaderId] })
          .then((result) => {
            if (result.status === 'success') {
              setUploader(result.data[0]);
            }
          })
          .catch((err) => {
            console.error('Error fetching uploader:', err);
          });
      }
    } else {
      setUploader(undefined);
    }
    // Intentionally depend on ids only to avoid refetch on every sermon snapshot (e.g. metadata-only updates)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sermon read for permission/seriesId/uploaderId; ids are sufficient
  }, [buildSeriesPreview, sermon?.id, sermon?.seriesId, sermon?.uploaderId, isAdmin, canPublish, user?.uid]);

  // Handle errors from real-time listener
  useEffect(() => {
    if (sermonError) {
      console.error('Error fetching sermon:', sermonError);
      setError(sermonError.message || 'Failed to fetch sermon');
    }
  }, [sermonError]);

  // Check if sermon exists
  useEffect(() => {
    if (!sermonLoading && sermonId && sermonSnapshot && !sermonSnapshot.exists()) {
      setError('Sermon not found');
    }
  }, [sermonLoading, sermonId, sermonSnapshot]);

  // Handle delete
  const handleDelete = useCallback(async () => {
    if (!sermon || !user?.uid || isDeleting || deletion?.blocked) return;

    setIsDeleting(true);
    try {
      if (currentSermon?.id === sermon.id) {
        setCurrentSermon(undefined);
      }

      const accepted = await submitDurableIntent({
        kind: 'sermon.delete',
        entity: { type: 'sermon', id: sermon.id },
        payload: {},
      });
      setDeleteRequest({ uid: user.uid, sermonId: sermon.id, jobId: accepted.jobId });
      setDeletePopup(false);
    } catch (err) {
      console.error('Error deleting sermon:', err);
      const message = err instanceof Error ? err.message : 'Failed to start delete';
      reportHandledError(err, {
        area: 'sermon-details',
        action: 'delete-sermon',
        extras: {
          sermonId,
        },
      });
      alert(message);
    } finally {
      setIsDeleting(false);
    }
  }, [sermon, currentSermon, isDeleting, setCurrentSermon, sermonId, deletion?.blocked, user?.uid]);

  const openAddToSeriesDialog = useCallback(async () => {
    if (!user?.uid) {
      return;
    }

    setAddToSeriesDialogOpen(true);
    setLoadingOwnedSeries(true);
    setOwnedSeriesOptions([]);
    setSelectedOwnedSeriesId('');
    setOwnedSeriesSearchQuery('');
    try {
      const ownedSeriesSnapshot = await getDocs(
        query(
          collection(firestore, 'series').withConverter(seriesConverter),
          where('ownerId', '==', user.uid),
          limit(100)
        )
      );
      const ownedSeries = ownedSeriesSnapshot.docs
        .map((seriesDoc) => seriesDoc.data())
        .sort((a, b) => a.name.localeCompare(b.name));
      setOwnedSeriesOptions(ownedSeries);
      if (ownedSeries.length === 1) {
        setSelectedOwnedSeriesId(ownedSeries[0].id);
      }
    } catch (err: unknown) {
      console.error('Error loading owned series:', err);
      reportHandledError(err, {
        area: 'sermon-details',
        action: 'load-owned-series',
        extras: {
          sermonId,
          userId: user?.uid,
        },
      });
      alert(getErrorMessage(err, 'Failed to load your series'));
    } finally {
      setLoadingOwnedSeries(false);
    }
  }, [user?.uid, sermonId]);

  const addSermonToSelectedSeries = useCallback(async () => {
    if (!sermon || !user?.uid || !selectedOwnedSeriesId || isAddingToSeries) {
      return;
    }

    setIsAddingToSeries(true);
    try {
      const receipt = await submitDurableIntent({
        kind: 'series.membership',
        entity: { type: 'series', id: selectedOwnedSeriesId },
        payload: { operation: 'add', input: { sermonIds: [sermon.id], publishEligible: false } },
      });
      setRelatedJobId(receipt.jobId);
      setAddToSeriesDialogOpen(false);
      setSelectedOwnedSeriesId('');
      setOwnedSeriesSearchQuery('');
    } catch (err: unknown) {
      console.error('Error adding sermon to selected series:', err);
      reportHandledError(err, {
        area: 'sermon-details',
        action: 'add-sermon-to-series',
        extras: {
          sermonId: sermon.id,
          selectedOwnedSeriesId,
        },
      });
      alert(getErrorMessage(err, 'Failed to add sermon to series'));
    } finally {
      setIsAddingToSeries(false);
    }
  }, [isAddingToSeries, selectedOwnedSeriesId, sermon, user?.uid]);

  // Play/pause toggle
  const handlePlayPause = () => {
    if (!sermon) return;
    if (currentSermon?.id !== sermon.id) {
      setCurrentSermon(sermon);
    } else {
      remote.togglePaused();
    }
  };

  // Format duration to nearest second
  const formatDuration = (seconds: number) => {
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  // Get status chip info

  const selectedOwnedSeries = ownedSeriesOptions.find((candidate) => candidate.id === selectedOwnedSeriesId) || null;
  const uploaderName = uploader
    ? `${uploader.firstName ?? ''} ${uploader.lastName ?? ''}`.trim() || uploader.displayName || uploader.email
    : 'Unknown';
  const publication =
    canPublish && sermon?.status.audioStatus === sermonStatusType.PROCESSED
      ? publicationStatus(sermon, publishingJob(sermonJobs, sermon), sermonJobsStale)
      : undefined;

  // Check if user can edit/delete
  const canEdit = sermon && (canPublish || user?.canUpload()) && canEditSermonMetadata(sermon);

  const canDelete =
    sermon &&
    (canPublish || (user?.canUpload() && !isSermonPublishedExternally(sermon) && !isSermonProcessingLocked(sermon)));

  const deletionNotice = deletion && (
    <Alert role="status" severity={deletion.warning ? 'warning' : deletion.busy ? 'info' : 'success'}>
      <Typography fontWeight={600}>{deletion.label}</Typography>
      {deletion.detail}
      {deletion.busy && <LinearProgress aria-label={deletion.label} sx={{ mt: 1 }} />}
    </Alert>
  );
  if (deletion?.blocked || (deletion && !sermon)) {
    return (
      <Box sx={{ ...pageContainerSx, py: 2 }}>
        {deletionNotice}
        <Button startIcon={<ArrowBackIcon />} onClick={() => router.push('/admin/sermons')} sx={{ mt: 2 }}>
          Back to Sermons
        </Button>
      </Box>
    );
  }

  if (sermonLoading) {
    return (
      <Box sx={{ ...pageContainerSx, display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 400 }}>
        <CircularProgress />
      </Box>
    );
  }

  if (error || !sermon) {
    return (
      <Box sx={{ ...pageContainerSx, py: 2 }}>
        <Alert severity="error">{error || 'Sermon not found'}</Alert>
        <Button startIcon={<ArrowBackIcon />} onClick={() => router.push('/admin/sermons')} sx={{ mt: 2 }}>
          Back to Sermons
        </Button>
      </Box>
    );
  }

  const artwork = sermon.images?.find((img) => img.type === 'square');

  return (
    <>
      <title>{sermon.title} | Admin | Upper Room Media</title>

      <Box sx={pageContainerSx}>
        {deletionNotice}
        {/* Breadcrumbs */}
        <Breadcrumbs separator={<NavigateNextIcon fontSize="small" />} sx={{ mb: { xs: 1, sm: 2 } }}>
          <Link href="/admin/sermons" style={{ textDecoration: 'none' }}>
            <Typography
              sx={{
                color: 'text.secondary',
                '&:hover': { color: 'primary.main' },
                fontSize: { xs: '0.8rem', sm: '1rem' },
              }}
            >
              Sermons
            </Typography>
          </Link>
          <Typography
            color="text.primary"
            fontWeight={500}
            noWrap
            sx={{ maxWidth: { xs: 200, sm: 'none' }, fontSize: { xs: '0.8rem', sm: '1rem' } }}
          >
            {sermon.title}
          </Typography>
        </Breadcrumbs>

        {/* Main Card */}
        <Card sx={{ overflow: 'visible' }}>
          <CardContent sx={{ p: { xs: 1.5, sm: 2, md: 3 } }}>
            {/* Header with Image, Info, and Actions */}
            <Box
              data-testid="sermon-detail-header"
              sx={{
                display: 'grid',
                gridTemplateColumns: {
                  xs: '80px minmax(0, 1fr)',
                  sm: '120px minmax(0, 1fr) 120px',
                  md: '160px minmax(0, 1fr) 160px',
                },
                // The cover and actions span both rows, so the app link sits right under the details.
                gridTemplateRows: { sm: 'auto 1fr' },
                gap: { xs: 1.5, sm: 2, md: 3 },
                mb: { xs: 2, sm: 3 },
                alignItems: 'flex-start',
              }}
            >
              {/* Cover Image - On the left */}
              <Box data-testid="sermon-detail-artwork" sx={{ gridRow: { sm: '1 / span 2' }, flexShrink: 0 }}>
                <Stack spacing={1.25} sx={{ width: { xs: 80, sm: 120, md: 160 } }}>
                  <Box
                    sx={{
                      width: { xs: 80, sm: 120, md: 160 },
                      height: { xs: 80, sm: 120, md: 160 },
                      borderRadius: { xs: 1, sm: 2 },
                      overflow: 'hidden',
                      boxShadow: 2,
                      bgcolor: artwork?.averageColorHex || 'action.hover',
                    }}
                  >
                    <Image
                      src={artwork?.downloadLink || '/URM_icon.png'}
                      image={artwork}
                      alt=""
                      sizes="160px"
                      priority
                      style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }}
                    />
                  </Box>
                  {sermon.status.audioStatus === sermonStatusType.PROCESSED && (
                    <Button
                      variant="contained"
                      size="medium"
                      startIcon={isCurrentlyPlaying ? <PauseCircleIcon /> : <PlayCircleIcon />}
                      onClick={handlePlayPause}
                      fullWidth
                      sx={{
                        minHeight: { xs: 28, sm: 34, md: 38 },
                        px: { xs: 0.75, sm: 1.25 },
                        py: { xs: 0.35, sm: 0.75 },
                        fontSize: { xs: '0.68rem', sm: '0.82rem', md: '0.88rem' },
                        '& .MuiButton-startIcon svg': {
                          fontSize: { xs: '0.88rem', sm: '1.05rem', md: '1.15rem' },
                        },
                      }}
                    >
                      {isCurrentlyPlaying ? 'Pause' : 'Play'}
                    </Button>
                  )}
                </Stack>
              </Box>

              {/* Info Section - Center */}
              <Box data-testid="sermon-detail-info" sx={{ minWidth: 0 }}>
                <Stack spacing={{ xs: 1.25, sm: 1.75, md: 2 }}>
                  <Box>
                    <Typography
                      variant="h4"
                      fontWeight={700}
                      gutterBottom
                      sx={{
                        fontSize: { xs: '1.25rem', sm: '1.5rem', md: '2rem' },
                        overflowWrap: 'break-word',
                      }}
                    >
                      {sermon.title}
                    </Typography>

                    {processing && (processing.pending || processing.processing || processing.stopped) && (
                      <Stack spacing={0.75} sx={{ mb: 1.5, maxWidth: 420 }} data-testid="sermon-detail-processing">
                        <Typography variant="body2" fontWeight={600} role="status">
                          {processing.label === 'Queued'
                            ? 'Audio queued · Waiting for processing to start. You can leave this page.'
                            : processing.label}
                          {processing.percent !== undefined ? ` · ${processing.percent}%` : ''}
                        </Typography>
                        {processing.showBar && (
                          <LinearProgress
                            aria-label={processing.label}
                            variant={processing.percent === undefined ? 'indeterminate' : 'determinate'}
                            value={processing.percent}
                          />
                        )}
                      </Stack>
                    )}
                    {publication && (
                      <Stack
                        role="status"
                        aria-live="polite"
                        spacing={0.5}
                        sx={{ mb: 1.5, maxWidth: 540 }}
                        data-testid="sermon-detail-publishing"
                      >
                        <Typography
                          variant="body2"
                          fontWeight={600}
                          color={publication.warning ? 'warning.main' : 'text.primary'}
                        >
                          {publication.label}
                        </Typography>
                        <Typography variant="body2" color="text.secondary">
                          {publication.detail}
                        </Typography>
                        {publication.busy && <LinearProgress aria-label={publication.label} />}
                      </Stack>
                    )}
                    {sermon.subtitle && (
                      <Typography
                        variant="h6"
                        color="text.secondary"
                        gutterBottom
                        sx={{ fontSize: { xs: '0.9rem', sm: '1rem', md: '1.25rem' } }}
                      >
                        {sermon.subtitle}
                      </Typography>
                    )}

                    <Stack
                      direction="row"
                      spacing={0.75}
                      alignItems="center"
                      flexWrap="wrap"
                      useFlexGap
                      sx={{ mt: 0.75 }}
                    >
                      {sermon.speakers.map((speaker) => (
                        <Chip
                          key={speaker.id}
                          component={Link}
                          href={`/admin/speakers/${speaker.id}`}
                          clickable
                          avatar={
                            <AvatarWithDefaultImage
                              altName={speaker.name}
                              image={speaker.images?.find((image) => image.type === 'square')}
                              width={20}
                              height={20}
                              borderRadius={999}
                            />
                          }
                          label={speaker.name}
                          size="small"
                          variant="outlined"
                          sx={{
                            height: { xs: 24, sm: 30 },
                            cursor: 'pointer',
                            borderRadius: 999,
                            pl: { xs: '2px', sm: '3px' },
                            bgcolor: alpha(theme.palette.primary.main, 0.08),
                            textDecoration: 'none',
                            transition: theme.transitions.create(['background-color', 'border-color', 'box-shadow']),
                            '& .MuiChip-label': {
                              fontSize: { xs: '0.68rem', sm: '0.78rem' },
                              fontWeight: 700,
                              px: { xs: '7px', sm: '9px' },
                            },
                            '& .MuiChip-avatar': {
                              ml: 0,
                              mr: { xs: '4px', sm: '5px' },
                              width: { xs: 20, sm: 22 },
                              height: { xs: 20, sm: 22 },
                            },
                            '&:hover': {
                              backgroundColor: alpha(theme.palette.primary.main, 0.14),
                              borderColor: 'primary.main',
                            },
                            '&:focus-visible': {
                              boxShadow: `0 0 0 2px ${alpha(theme.palette.primary.main, 0.3)}`,
                            },
                          }}
                        />
                      ))}
                    </Stack>
                  </Box>

                  <Stack
                    direction={{ xs: 'column', md: 'row' }}
                    spacing={{ xs: 1.25, md: 2.5 }}
                    alignItems={{ xs: 'stretch', md: 'flex-end' }}
                    justifyContent="space-between"
                  >
                    <Stack
                      direction={{ xs: 'column', sm: 'row' }}
                      spacing={{ xs: 1.25, sm: 2, md: 2.5 }}
                      alignItems={{ xs: 'flex-start', sm: 'center' }}
                      flexWrap="wrap"
                      useFlexGap
                      sx={{ flex: 1, minWidth: 0 }}
                    >
                      <Stack spacing={0.5}>
                        <Stack direction="row" spacing={0.5} alignItems="center">
                          <CalendarTodayIcon sx={{ fontSize: { xs: 14, sm: 18 }, color: 'text.secondary' }} />
                          <Typography
                            variant="body2"
                            color="text.secondary"
                            sx={{ fontSize: { xs: '0.7rem', sm: '0.85rem' } }}
                          >
                            <strong>Date:</strong>{' '}
                            {new Date(sermon.dateMillis).toLocaleDateString('en-US', { dateStyle: 'medium' })}
                          </Typography>
                        </Stack>
                        <Stack direction="row" spacing={0.5} alignItems="center">
                          <UploadIcon sx={{ fontSize: { xs: 14, sm: 18 }, color: 'text.secondary' }} />
                          <Typography
                            variant="body2"
                            color="text.secondary"
                            sx={{ fontSize: { xs: '0.7rem', sm: '0.85rem' } }}
                          >
                            <strong>Uploaded:</strong>{' '}
                            {new Date(sermon.createdAtMillis).toLocaleDateString('en-US', { dateStyle: 'medium' })}
                          </Typography>
                        </Stack>
                        {sermon.durationSeconds > 0 && (
                          <Stack direction="row" spacing={0.5} alignItems="center">
                            <ScheduleIcon sx={{ fontSize: { xs: 14, sm: 18 }, color: 'text.secondary' }} />
                            <Typography
                              variant="body2"
                              color="text.secondary"
                              sx={{ fontSize: { xs: '0.7rem', sm: '0.85rem' } }}
                            >
                              <strong>Duration:</strong> {formatDuration(sermon.durationSeconds)}
                            </Typography>
                          </Stack>
                        )}
                      </Stack>

                      {debugMode && user?.isAdmin() && (
                        <Accordion
                          key={sermon.id}
                          disableGutters
                          elevation={0}
                          slotProps={{ transition: { unmountOnExit: true } }}
                          sx={{ width: '100%', border: 1, borderColor: 'divider', '&:before': { display: 'none' } }}
                        >
                          <AccordionSummary
                            expandIcon={<ExpandMoreIcon />}
                            id="sermon-advanced-activity-summary"
                            aria-controls="sermon-advanced-activity-content"
                          >
                            <Typography variant="body2">Advanced activity</Typography>
                          </AccordionSummary>
                          <AccordionDetails>
                            <EntityJobHistory
                              entity={{ type: 'sermon', id: sermon.id }}
                              activeRefs={sermon.activeDurableJobs}
                            />
                            {relatedJob && <JobStatusPanel job={relatedJob} />}
                          </AccordionDetails>
                        </Accordion>
                      )}
                    </Stack>
                  </Stack>
                </Stack>
              </Box>

              {/* A full-width row on phones, under the details elsewhere. Takes no space when there is no link. */}
              <Box sx={{ gridColumn: { xs: '1 / -1', sm: '2' }, minWidth: 0, '&:empty': { display: 'none' } }}>
                <ViewInApp sermon={sermon} unconfirmed={publication?.uncertainLists} checking={sermonJobsStale} />
              </Box>

              {/* Action Buttons - On the right */}
              <Box
                data-testid="sermon-detail-actions"
                sx={{
                  gridColumn: { xs: '1 / -1', sm: '3' },
                  gridRow: { sm: '1 / span 2' },
                  flexShrink: 0,
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  minWidth: 0,
                  minHeight: { xs: 0, sm: 160, md: 205 },
                }}
              >
                <Stack direction={{ xs: 'row', sm: 'column' }} spacing={0.75} sx={{ width: '100%' }}>
                  {canEdit && (
                    <Button
                      variant="outlined"
                      size="small"
                      startIcon={<EditIcon />}
                      onClick={() => router.push(`/admin/sermons/${sermonId}/edit`)}
                      sx={{
                        flex: { xs: 1, sm: 'initial' },
                        fontSize: { xs: '0.75rem', sm: '0.8rem' },
                        minHeight: { xs: 38, sm: 40 },
                      }}
                    >
                      Edit
                    </Button>
                  )}
                  {canDelete && (
                    <Button
                      variant="outlined"
                      color="error"
                      size="small"
                      startIcon={<DeleteIcon />}
                      onClick={() => setDeletePopup(true)}
                      sx={{
                        flex: { xs: 1, sm: 'initial' },
                        fontSize: { xs: '0.75rem', sm: '0.8rem' },
                        minHeight: { xs: 38, sm: 40 },
                      }}
                    >
                      Delete
                    </Button>
                  )}
                </Stack>
                <Stack
                  direction={{ xs: 'row', sm: 'column' }}
                  spacing={0.75}
                  alignItems={{ xs: 'center', sm: 'flex-end' }}
                  justifyContent={{ xs: 'space-between', sm: 'flex-end' }}
                  flexWrap="wrap"
                  useFlexGap
                  sx={{ mt: { xs: 1.25, sm: 1.5 }, minWidth: 0 }}
                >
                  <Stack direction="row" spacing={1} alignItems="center" justifyContent="flex-end">
                    <UserAvatar user={uploader} sx={{ width: { xs: 20, sm: 28 }, height: { xs: 20, sm: 28 } }} />
                    <Typography
                      variant="body2"
                      color="text.secondary"
                      sx={{ fontSize: { xs: '0.72rem', sm: '0.8rem' }, textAlign: { xs: 'left', sm: 'right' } }}
                    >
                      Uploaded by {uploaderName}
                    </Typography>
                  </Stack>
                  {sermon.youtubeUrl && typeof sermon.sourceStartTime === 'number' && (
                    <Stack direction="row" spacing={0.5} alignItems="center" justifyContent="flex-end">
                      <Typography
                        variant="body2"
                        color="text.secondary"
                        sx={{ fontSize: { xs: '0.7rem', sm: '0.8rem' } }}
                      >
                        <strong>Source:</strong>
                      </Typography>
                      <MuiLink
                        href={
                          sermon.sourceStartTime > 0
                            ? `${sermon.youtubeUrl}${sermon.youtubeUrl.includes('?') ? '&' : '?'}t=${Math.floor(
                                sermon.sourceStartTime
                              )}`
                            : sermon.youtubeUrl
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="body2"
                        sx={{ fontSize: { xs: '0.7rem', sm: '0.8rem' } }}
                      >
                        YouTube{sermon.sourceStartTime > 0 ? ` ${formatDuration(sermon.sourceStartTime)}` : ''}
                      </MuiLink>
                      <OpenInNewIcon sx={{ fontSize: { xs: 14, sm: 16 }, color: 'primary.main' }} />
                    </Stack>
                  )}
                  {sourceAudioUrl && (
                    <Stack direction="row" spacing={0.5} alignItems="center" justifyContent="flex-end">
                      <Typography
                        variant="body2"
                        color="text.secondary"
                        sx={{ fontSize: { xs: '0.7rem', sm: '0.8rem' } }}
                      >
                        <strong>Audio:</strong>
                      </Typography>
                      <MuiLink
                        href={sourceAudioUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        variant="body2"
                        sx={{ fontSize: { xs: '0.7rem', sm: '0.8rem' } }}
                      >
                        {sourceStoragePath !== `sermons/${sermon.id}` ? 'Processed audio' : 'Original upload'}
                      </MuiLink>
                      <OpenInNewIcon sx={{ fontSize: { xs: 14, sm: 16 }, color: 'primary.main' }} />
                    </Stack>
                  )}
                </Stack>
              </Box>
            </Box>

            <Divider sx={{ my: { xs: 2, sm: 3 } }} />

            {/* Description */}
            <Box sx={{ mb: { xs: 2, sm: 3 } }}>
              <Typography
                variant="subtitle1"
                fontWeight={600}
                gutterBottom
                sx={{ fontSize: { xs: '0.9rem', sm: '1rem' } }}
              >
                Description
              </Typography>
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ whiteSpace: 'pre-wrap', fontSize: { xs: '0.8rem', sm: '0.9rem' } }}
              >
                {sermon.description || 'No description provided.'}
              </Typography>
            </Box>

            {/* Topics */}
            {sermon.topics && sermon.topics.length > 0 && (
              <Box sx={{ mb: { xs: 2, sm: 3 } }}>
                <Typography
                  variant="subtitle1"
                  fontWeight={600}
                  gutterBottom
                  sx={{ fontSize: { xs: '0.9rem', sm: '1rem' } }}
                >
                  Topics
                </Typography>
                <Stack direction="row" spacing={0.5} flexWrap="wrap" useFlexGap>
                  {sermon.topics.map((topic) => (
                    <Chip
                      key={topic}
                      label={topic}
                      size="small"
                      variant="outlined"
                      sx={{
                        height: { xs: 22, sm: 26 },
                        '& .MuiChip-label': { fontSize: { xs: '0.7rem', sm: '0.8rem' } },
                      }}
                    />
                  ))}
                </Stack>
              </Box>
            )}

            {/* Series Info */}
            {series && (
              <>
                <Divider sx={{ my: { xs: 2, sm: 3 } }} />
                <Box sx={{ mb: { xs: 2, sm: 3 } }}>
                  <Typography
                    variant="subtitle1"
                    fontWeight={600}
                    gutterBottom
                    sx={{ fontSize: { xs: '0.9rem', sm: '1rem' } }}
                  >
                    Series
                  </Typography>
                  <Card
                    {...(canPublish
                      ? {
                          component: Link,
                          href: '/admin/series/' + series.id,
                          'aria-label': 'View series ' + series.name,
                        }
                      : {})}
                    variant="outlined"
                    sx={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: { xs: 1.25, sm: 2 },
                      pr: 1.25,
                      borderRadius: '12px',
                      color: 'inherit',
                      textDecoration: 'none',
                      '&:hover': canPublish
                        ? { borderColor: 'primary.main', bgcolor: alpha(theme.palette.primary.main, 0.04) }
                        : undefined,
                      '&:focus-visible': { outline: '3px solid', outlineColor: 'primary.main', outlineOffset: 2 },
                    }}
                  >
                    <Box sx={{ width: 'clamp(80px, 31%, 160px)', flexShrink: 0 }}>
                      <SeriesCover series={series} sizes="(max-width: 600px) 30vw, 160px" />
                    </Box>
                    <Box sx={{ flex: 1, minWidth: 0, py: 1.25 }}>
                      <Typography
                        dir="auto"
                        sx={{
                          fontWeight: 700,
                          fontSize: { xs: '0.9375rem', sm: '1.0625rem' },
                          lineHeight: 1.3,
                          overflowWrap: 'anywhere',
                          overflow: 'hidden',
                          display: '-webkit-box',
                          WebkitBoxOrient: 'vertical',
                          WebkitLineClamp: 2,
                        }}
                      >
                        {series.name}
                      </Typography>
                      <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5, fontSize: '0.8125rem' }}>
                        {series.itemCount
                          ? series.itemCount === 1
                            ? '1 sermon'
                            : series.itemCount + ' sermons'
                          : canPublish
                          ? 'View series'
                          : 'Series'}
                        {series.publishedItemCount > 0 ? ' · ' + series.publishedItemCount + ' published' : ''}
                      </Typography>
                    </Box>
                    {canPublish && <ChevronRightIcon sx={{ color: 'text.secondary', fontSize: 22 }} />}
                  </Card>
                </Box>
              </>
            )}

            {/* Publishing Status - Inline */}
            {canPublish && sermon.status.audioStatus === sermonStatusType.PROCESSED && (
              <>
                <Divider sx={{ my: { xs: 2, sm: 3 } }} />
                <Box>
                  <Typography data-guide="progress" variant="subtitle1" fontWeight={600} gutterBottom>
                    Publish Sermon
                  </Typography>
                  <SermonPublishPanel
                    sermon={sermon}
                    showActivityHistory={false}
                    showViewInApp={false}
                    onUpdate={() => {
                      if (sermon.seriesId) {
                        void refreshSeriesState(sermon.seriesId);
                      }
                    }}
                    onRequestAddToSeries={openAddToSeriesDialog}
                  />
                </Box>
              </>
            )}
          </CardContent>
        </Card>
      </Box>

      <Dialog
        open={addToSeriesDialogOpen}
        onClose={() => {
          if (isAddingToSeries) {
            return;
          }
          setAddToSeriesDialogOpen(false);
          setOwnedSeriesSearchQuery('');
        }}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle>Add Sermon To Series</DialogTitle>
        <DialogContent>
          {loadingOwnedSeries ? (
            <Box sx={{ py: 3, display: 'flex', justifyContent: 'center' }}>
              <CircularProgress size={24} />
            </Box>
          ) : ownedSeriesOptions.length === 0 ? (
            <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
              You don&apos;t have any series yet. Create one first from the series page.
            </Typography>
          ) : (
            <Autocomplete
              fullWidth
              options={ownedSeriesOptions}
              value={selectedOwnedSeries}
              disabled={isAddingToSeries}
              inputValue={ownedSeriesSearchQuery}
              onInputChange={(_, newInputValue) => setOwnedSeriesSearchQuery(newInputValue)}
              onChange={(_, newValue) => {
                setSelectedOwnedSeriesId(newValue?.id || '');
              }}
              getOptionLabel={(option) => option.name}
              isOptionEqualToValue={(option, value) => option.id === value.id}
              renderOption={(renderProps, option) => (
                <ListItem {...renderProps} key={option.id}>
                  <AvatarWithDefaultImage
                    defaultImageURL="/sermon_default.png"
                    altName={option.name}
                    width={28}
                    height={28}
                    image={option.images?.find((image) => image.type === 'square')}
                    borderRadius={5}
                    sx={{ marginRight: '12px' }}
                  />
                  <Box sx={{ minWidth: 0 }}>
                    <Typography variant="body2" noWrap>
                      {option.name}
                    </Typography>
                    <Typography variant="caption" color="text.secondary" noWrap>
                      {option.publishedItemCount || 0} part series
                    </Typography>
                  </Box>
                </ListItem>
              )}
              renderInput={(params) => (
                <TextField
                  {...params}
                  margin="dense"
                  label="Select your series"
                  placeholder="Search your series..."
                  InputProps={{
                    ...params.InputProps,
                    startAdornment: selectedOwnedSeries ? (
                      <InputAdornment position="start">
                        <AvatarWithDefaultImage
                          defaultImageURL="/sermon_default.png"
                          altName={selectedOwnedSeries.name}
                          width={26}
                          height={26}
                          image={selectedOwnedSeries.images?.find((image) => image.type === 'square')}
                          borderRadius={5}
                        />
                      </InputAdornment>
                    ) : (
                      params.InputProps.startAdornment
                    ),
                  }}
                />
              )}
            />
          )}
        </DialogContent>
        <DialogActions>
          <Button
            onClick={() => {
              setAddToSeriesDialogOpen(false);
              setOwnedSeriesSearchQuery('');
            }}
            disabled={isAddingToSeries}
          >
            Cancel
          </Button>
          <Button
            variant="contained"
            onClick={addSermonToSelectedSeries}
            disabled={
              isAddingToSeries || loadingOwnedSeries || ownedSeriesOptions.length === 0 || !selectedOwnedSeriesId
            }
            startIcon={isAddingToSeries ? <CircularProgress size={16} color="inherit" /> : <AddIcon fontSize="small" />}
          >
            Add To Series
          </Button>
        </DialogActions>
      </Dialog>

      {/* Delete Confirmation Popup */}
      {deletePopup && (
        <DeleteEntityPopup
          entityBeingDeleted="sermon"
          handleDelete={handleDelete}
          deleteConfirmationPopup={deletePopup}
          setDeleteConfirmationPopup={setDeletePopup}
          isDeleting={isDeleting}
        />
      )}
    </>
  );
};

const ProtectedSermonDetailsPage = () => {
  const { user, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading && !user) {
      router.push('/login');
    }
  }, [user, loading, router]);

  if (loading || !user) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: 400 }}>
        <CircularProgress />
      </Box>
    );
  }

  return <SermonDetailsPage />;
};

ProtectedSermonDetailsPage.PageLayout = AppLayout;

export default ProtectedSermonDetailsPage;
