/**
 * SermonListCard: A component to display sermons in a list
 * Mobile-first responsive design with:
 * - Fixed height cards with square image
 * - Mobile: Actions stacked on right side
 * - Desktop: Actions in bottom row
 * - Publishing status badges (SoundCloud, Subsplash)
 * - Series tag with image and name
 * - Click to navigate to details page
 */
import React, { FunctionComponent, useEffect, useMemo, useState } from 'react';
import { useRouter } from '../routing/useRouter';
import deferred from './deferred';
import Link from '../routing/Link';
import type { GetUsersByIdsInputType, GetUsersByIdsOutputType } from '@upperroom/contracts/getUsersByIds';
import Card from '@mui/material/Card';
import Typography from '@mui/material/Typography';
import Box from '@mui/material/Box';
import Stack from '@mui/material/Stack';
import Chip from '@mui/material/Chip';
import IconButton from '@mui/material/IconButton';

import { Sermon, sermonStatusType, uploadStatus } from '../types/SermonTypes';
import { Series, seriesConverter } from '../types/Series';

import useMediaQuery from '@mui/material/useMediaQuery';
import { alpha, useTheme } from '@mui/material/styles';
import { ErrorBoundary } from 'react-error-boundary';
import ErrorIcon from '@mui/icons-material/Error';
import CloudIcon from '@mui/icons-material/Cloud';
import CollectionsIcon from '@mui/icons-material/Collections';
import RefreshIcon from '@mui/icons-material/Refresh';
import PlayArrowIcon from '@mui/icons-material/PlayArrow';
import PauseIcon from '@mui/icons-material/Pause';
import PendingIcon from '@mui/icons-material/Pending';

import { useDocument } from 'react-firebase-hooks/firestore';
import firestore, { doc, getDoc } from '../firebase/firestore';
import Tooltip from '@mui/material/Tooltip';
import CircularProgress from '@mui/material/CircularProgress';
import { DirectoryUser, User } from '../types/User';
import { createFunctionV2 } from '../utils/createFunction';
import UserAvatar from './UserAvatar';
import useAuth from '../context/user/UserContext';
import LinearProgress from '@mui/material/LinearProgress';
import { sermonConverter } from '../types/Sermon';
import SermonCover from './SermonCover';
import { usePlaybackActions } from '../context/audio/audioPlayback';
import AvatarWithDefaultImage from './AvatarWithDefaultImage';
import { useEntityJobSummary } from '../hooks/useDurableJobs';
import { isDurableJobTerminal } from '@upperroom/contracts/temporal';
import { jobStateLabel, stoppedRepairMessage } from '../utils/durableJobPresentation';
import { publicationStatus, publishingJob, sermonDeletionStatus } from '../utils/sermonActivity';
import { getSermonProcessing } from '../utils/sermonProcessing';
import { sermonCardSize } from '../utils/sermonCardSize';

const ManagePublishingPopup = deferred(() => import('./ManagePublishingPopup'));

const uploaderCache = new Map<string, DirectoryUser | User>();
const pendingUploaderIds = new Set<string>();
const pendingUploaderResolvers = new Map<string, Array<(user: DirectoryUser | User | undefined) => void>>();
let uploaderBatchScheduled = false;
let uploaderBatchInFlight = false;
const seriesCache = new Map<string, Series | null>();
const pendingSeriesRequests = new Map<string, Promise<Series | null>>();

const resolvePendingUploader = (uid: string, user: DirectoryUser | User | undefined) => {
  const resolvers = pendingUploaderResolvers.get(uid);
  if (!resolvers) {
    return;
  }
  for (const resolve of resolvers) {
    resolve(user);
  }
  pendingUploaderResolvers.delete(uid);
};

const flushUploaderBatch = async () => {
  if (uploaderBatchInFlight || pendingUploaderIds.size === 0) {
    return;
  }

  uploaderBatchInFlight = true;
  const requestedUids = Array.from(pendingUploaderIds);
  pendingUploaderIds.clear();

  try {
    const getUsersByIds = createFunctionV2<GetUsersByIdsInputType, GetUsersByIdsOutputType>('getusersbyids');
    const result = await getUsersByIds({ uids: requestedUids });

    if (result.status === 'success') {
      const returnedUsers = new Map(result.data.map((lookupUser) => [lookupUser.uid, lookupUser]));

      for (const uid of requestedUids) {
        const matchedUser = returnedUsers.get(uid);
        if (matchedUser) {
          uploaderCache.set(uid, matchedUser);
        }
        resolvePendingUploader(uid, matchedUser);
      }
      return;
    }

    for (const uid of requestedUids) {
      resolvePendingUploader(uid, undefined);
    }
  } catch (error) {
    console.error('Failed batch uploader lookup:', error);
    for (const uid of requestedUids) {
      resolvePendingUploader(uid, undefined);
    }
  } finally {
    uploaderBatchInFlight = false;
    if (pendingUploaderIds.size > 0) {
      uploaderBatchScheduled = true;
      setTimeout(() => {
        uploaderBatchScheduled = false;
        flushUploaderBatch().catch((error) => {
          console.error('Failed to flush queued uploader lookup:', error);
        });
      }, 0);
    }
  }
};

const requestUploaderInBatch = (uid: string): Promise<DirectoryUser | User | undefined> => {
  const cachedUser = uploaderCache.get(uid);
  if (cachedUser) {
    return Promise.resolve(cachedUser);
  }

  return new Promise((resolve) => {
    const existingResolvers = pendingUploaderResolvers.get(uid);
    if (existingResolvers) {
      existingResolvers.push(resolve);
    } else {
      pendingUploaderResolvers.set(uid, [resolve]);
    }
    pendingUploaderIds.add(uid);

    if (!uploaderBatchScheduled) {
      uploaderBatchScheduled = true;
      setTimeout(() => {
        uploaderBatchScheduled = false;
        flushUploaderBatch().catch((error) => {
          console.error('Failed to flush uploader lookup batch:', error);
        });
      }, 0);
    }
  });
};

const fetchSeriesWithCache = async (seriesId: string): Promise<Series | null> => {
  const cachedSeries = seriesCache.get(seriesId);
  if (cachedSeries !== undefined) {
    return cachedSeries;
  }

  const inFlightRequest = pendingSeriesRequests.get(seriesId);
  if (inFlightRequest) {
    return inFlightRequest;
  }

  const request = getDoc(doc(firestore, 'series', seriesId).withConverter(seriesConverter))
    .then((seriesDoc) => {
      const resolvedSeries = seriesDoc.exists() ? seriesDoc.data() : null;
      seriesCache.set(seriesId, resolvedSeries);
      return resolvedSeries;
    })
    .catch((error) => {
      console.error('Error fetching series:', error);
      return null;
    })
    .finally(() => {
      pendingSeriesRequests.delete(seriesId);
    });

  pendingSeriesRequests.set(seriesId, request);
  return request;
};

interface Props {
  sermon: Sermon;
  playing: boolean;
  remainingTimeComponent: React.ReactNode;
  trackProgressComponent: React.ReactNode;
  audioPlayerCurrentSermonId: string | undefined;
  audioPlayerSetCurrentSermon: (sermon: Sermon | undefined) => void;
  minimal?: boolean;
  onRefresh?: () => void;
  /** When true, parent already subscribes to sermon doc; skip internal useDocument to avoid duplicate listeners. */
  subscriptionOwnedByParent?: boolean;
  enableProcessingProgress?: boolean;
  enableSeriesRealtime?: boolean;
}

const SermonListCard: FunctionComponent<Props> = ({
  sermon,
  playing,
  remainingTimeComponent: _remainingTimeComponent,
  trackProgressComponent: _trackProgressComponent,
  audioPlayerCurrentSermonId,
  audioPlayerSetCurrentSermon,
  minimal: _minimal,
  onRefresh,
  subscriptionOwnedByParent = false,
  enableProcessingProgress: _enableProcessingProgress = true,
  enableSeriesRealtime = true,
}: Props) => {
  const router = useRouter();
  const { user } = useAuth();
  const theme = useTheme();
  const isDesktop = useMediaQuery(theme.breakpoints.up('md'));
  const isTablet = useMediaQuery(theme.breakpoints.up('sm'));
  const isMobile = useMediaQuery(theme.breakpoints.down('sm'));

  const docRef = useMemo(
    () => (sermon.id ? doc(firestore, 'sermons', sermon.id).withConverter(sermonConverter) : null),
    [sermon.id]
  );
  const [sermonSnapshot, _sermonLoading, _sermonError] = useDocument(subscriptionOwnedByParent ? null : docRef, {
    snapshotListenOptions: { includeMetadataChanges: false },
  });
  const realTimeSermon = sermonSnapshot?.data();
  const currentSermon = subscriptionOwnedByParent ? sermon : realTimeSermon || sermon;

  const audioStatus = currentSermon.status.audioStatus;
  const canPublish = user?.canPublish() ?? false;
  const isProcessed = audioStatus === sermonStatusType.PROCESSED;
  const isError = audioStatus === sermonStatusType.ERROR;
  const isSoundCloudUploaded = currentSermon.status.soundCloud === uploadStatus.UPLOADED;
  const subsplashUploaded = currentSermon.numberOfListsUploadedTo ?? 0;
  const subsplashTotal = currentSermon.numberOfLists ?? 0;
  const isSubsplashPartial = subsplashUploaded > 0 && subsplashUploaded < subsplashTotal;
  const isSubsplashComplete = subsplashTotal > 0 && subsplashUploaded === subsplashTotal;
  const { togglePaused } = usePlaybackActions();
  const isCurrentlyPlaying = audioPlayerCurrentSermonId === currentSermon.id && playing;
  const jobEntity = useMemo(() => ({ type: 'sermon' as const, id: currentSermon.id }), [currentSermon.id]);
  const { job: latestJob, jobs, stale, rechecking } = useEntityJobSummary(jobEntity, currentSermon.activeDurableJobs);
  // A known status stays while the connection is re-established. If that takes
  // too long or fails, it is shown as unconfirmed again.
  const jobStateStale = stale && !rechecking;
  const [statusConfirmed, setStatusConfirmed] = useState(false);
  if (!stale && !statusConfirmed) setStatusConfirmed(true);
  const {
    pending: isPending,
    processing: isProcessing,
    stopped: isSourceStopped,
    label: processingStageLabel,
    percent: processingProgress,
    showBar: showProcessingBar,
  } = getSermonProcessing(jobs, audioStatus, jobStateStale);
  const activeJob = latestJob && !isDurableJobTerminal(latestJob.state) ? latestJob : undefined;
  const [uploader, setUploader] = useState<DirectoryUser | User>();
  const [uploaderLoading, setUploaderLoading] = useState(false);
  const [showUploaderTooltip, setShowUploaderTooltip] = useState(false);
  const [publishPopup, setPublishPopup] = useState(false);
  const [series, setSeries] = useState<Series | null>(null);
  const seriesItemRef = useMemo(
    () =>
      enableSeriesRealtime && currentSermon.seriesId && currentSermon.id
        ? doc(firestore, `series/${currentSermon.seriesId}/seriesItems`, currentSermon.id)
        : null,
    [currentSermon.seriesId, currentSermon.id, enableSeriesRealtime]
  );
  const [seriesItemSnapshot] = useDocument(seriesItemRef, {
    snapshotListenOptions: { includeMetadataChanges: false },
  });
  const seriesPublishedToSubsplash = enableSeriesRealtime
    ? seriesItemSnapshot?.exists() && seriesItemSnapshot.data()?.publishedToSubsplash === true
    : currentSermon.seriesPublishedToSubsplash === true;
  const publishTaskRunning = Boolean(activeJob?.kind === 'sermon.publish' || activeJob?.kind === 'sermon.unpublish');
  const subsplashListsPublishing =
    publishTaskRunning &&
    activeJob?.destinations?.some((result) => result.destination === 'subsplash' && result.state === 'running') ===
      true;
  const soundCloudPublishing =
    publishTaskRunning &&
    activeJob?.destinations?.some((result) => result.destination === 'soundcloud' && result.state === 'running') ===
      true;
  const seriesPublishing = subsplashListsPublishing;
  const listsUnpublishing = activeJob?.kind === 'sermon.unpublish';
  const soundCloudUnpublishing = listsUnpublishing;
  const uploaderName =
    currentSermon.uploaderDisplayName ||
    currentSermon.uploaderEmail ||
    `${uploader?.firstName ?? ''} ${uploader?.lastName ?? ''}`.trim() ||
    uploader?.displayName ||
    uploader?.email ||
    currentSermon.uploaderId ||
    'uploader';

  // Resolve uploader details using cache + batched backend lookup (avoids one network call per card).
  useEffect(() => {
    if (currentSermon.uploaderDisplayName || currentSermon.uploaderEmail) {
      queueMicrotask(() => {
        setUploader(undefined);
        setUploaderLoading(false);
      });
      return;
    }

    const uid = currentSermon.uploaderId;
    if (!uid) {
      queueMicrotask(() => {
        setUploader(undefined);
        setUploaderLoading(false);
      });
      return;
    }

    const cachedUser = uploaderCache.get(uid);
    if (cachedUser) {
      queueMicrotask(() => {
        setUploader(cachedUser);
        setUploaderLoading(false);
      });
      return;
    }

    // Non-admin uploader view only shows their own sermons; avoid backend lookup when it is the signed-in user.
    if (user?.uid === uid) {
      uploaderCache.set(uid, user);
      queueMicrotask(() => {
        setUploader(user);
        setUploaderLoading(false);
      });
      return;
    }

    // Older rows may lack an embedded attribution. Resolve it on demand,
    // without waking a directory service for every list visit.
    if (!showUploaderTooltip) return;
    let cancelled = false;
    queueMicrotask(() => {
      setUploaderLoading(true);
    });
    requestUploaderInBatch(uid)
      .then((lookupUser) => {
        if (cancelled) {
          return;
        }
        setUploader(lookupUser);
      })
      .finally(() => {
        if (!cancelled) {
          setUploaderLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [
    currentSermon.uploaderDisplayName,
    currentSermon.uploaderEmail,
    currentSermon.uploaderId,
    user,
    showUploaderTooltip,
  ]);

  useEffect(() => {
    let cancelled = false;
    const seriesId = currentSermon.seriesId;
    if (currentSermon.seriesName) {
      queueMicrotask(() => {
        setSeries({
          id: seriesId || '',
          name: currentSermon.seriesName || '',
          subtitle: '',
          summary: '',
          images: currentSermon.seriesImage ? [currentSermon.seriesImage] : [],
          itemCount: 0,
          publishedItemCount: 0,
          status: 'draft',
          subsplashId: '',
          ownerId: '',
          createdAt: null,
          updatedAt: null,
        });
      });
      return;
    }

    if (!seriesId) {
      queueMicrotask(() => {
        setSeries(null);
      });
      return;
    }

    const cachedSeries = seriesCache.get(seriesId);
    if (cachedSeries !== undefined) {
      queueMicrotask(() => {
        setSeries(cachedSeries);
      });
      return;
    }

    fetchSeriesWithCache(seriesId).then((resolvedSeries) => {
      if (!cancelled) {
        setSeries(resolvedSeries);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [currentSermon.seriesId, currentSermon.seriesImage, currentSermon.seriesName]);

  const handleCardClick = (e: React.MouseEvent) => {
    const target = e.target as HTMLElement;
    if (target.closest('button') || target.closest('[role="button"]') || target.closest('a')) {
      return;
    }
    router.push(`/admin/sermons/${currentSermon.id}`);
  };

  const handlePublishClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (canPublish && isProcessed) {
      setPublishPopup(true);
    }
  };

  const handlePlayPause = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (audioPlayerCurrentSermonId !== currentSermon.id) {
      audioPlayerSetCurrentSermon(currentSermon);
    } else {
      togglePaused();
    }
  };

  const formatDuration = (seconds: number) => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const formatDate = (millis: number) => {
    const date = new Date(millis);
    if (isTablet) {
      return date.toLocaleDateString('en-US', { dateStyle: 'medium' });
    }
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: '2-digit' });
  };

  // The rest of the card shows that audio is ready and what is published. Nothing else shows
  // that an edit reached its destinations.
  const successShown =
    latestJob?.state === 'succeeded' &&
    latestJob.kind !== 'sermon.update' &&
    !jobStateStale &&
    !stoppedRepairMessage(latestJob);
  const deletion = sermonDeletionStatus(jobs, currentSermon.id, jobStateStale);
  const publication =
    deletion ??
    (isProcessed && canPublish && !isProcessing
      ? publicationStatus(currentSermon, publishingJob(jobs, currentSermon), jobStateStale)
      : undefined);
  // Below the text rather than under it, so that it takes no height of its own. On larger
  // screens every progress bar runs along the bottom of the card's content instead.
  const statusBar = { height: 2, borderRadius: 1, position: 'absolute', left: 0, right: 0, bottom: -3 };
  const publicationLine = publication && (
    <Box
      role="status"
      aria-live="polite"
      sx={{ position: isMobile ? 'relative' : 'static', minWidth: 0, width: '100%', flexShrink: 0 }}
    >
      <Typography
        component="div"
        noWrap={!isMobile}
        title={publication.detail}
        sx={{
          // On a phone the longest status just fits one line beside the picture.
          fontSize: { xs: '0.69rem', sm: '0.7rem', md: '0.81rem' },
          fontWeight: 600,
          // A tablet card has 16px between the speaker and its controls.
          lineHeight: { xs: 1.35, sm: 1.2, md: 1.35 },
          color: publication.warning ? 'warning.main' : 'text.secondary',
          // Nothing is known on a first load. Its answer usually takes a moment, so
          // fill the reserved line once instead of flashing a placeholder first.
          ...(jobStateStale &&
            !statusConfirmed && {
              animation: 'publication-pending 1ms 1s both',
              '@keyframes publication-pending': { from: { opacity: 0 }, to: { opacity: 1 } },
            }),
        }}
      >
        {publication.label}
        {/* A phone has one line, and the count is on the lists chip above. Here it goes with
          statuses about lists or needing review. */}
        {!deletion &&
        !jobStateStale &&
        subsplashTotal > 0 &&
        (!isMobile || publication.warning || publication.label.includes('lists'))
          ? ' · ' + subsplashUploaded + '/' + subsplashTotal + ' lists'
          : ''}
      </Typography>
      {publication.busy && <LinearProgress aria-label={publication.label} sx={statusBar} />}
    </Box>
  );
  const processingText = `${processingStageLabel === 'Queued' ? 'Audio queued' : processingStageLabel}${
    processingProgress !== undefined ? ` ${Math.round(processingProgress)}%` : ''
  }`;
  const processingBar = showProcessingBar && (
    <LinearProgress
      aria-label={processingStageLabel}
      variant={processingProgress === undefined ? 'indeterminate' : 'determinate'}
      value={processingProgress}
      sx={{
        height: 2,
        width: '100%',
        borderRadius: 1,
        overflow: 'hidden',
        ...(!isMobile || canPublish ? statusBar : undefined),
        bgcolor: alpha(theme.palette.warning.main, 0.15),
        '& .MuiLinearProgress-bar': { bgcolor: 'warning.main' },
      }}
    />
  );
  const { image: imageSize, height: cardHeight } = sermonCardSize(
    isDesktop ? 'desktop' : isTablet ? 'tablet' : 'phone',
    canPublish
  );
  const sermonImage = currentSermon.images?.find((image) => image.type === 'square');
  const seriesImage =
    series?.images?.find((img) => img.type === 'wide') ||
    series?.images?.find((img) => img.type === 'banner') ||
    series?.images?.find((img) => img.type === 'square');

  const renderUploaderAvatar = () => (
    <Tooltip
      open={showUploaderTooltip}
      onOpen={() => setShowUploaderTooltip(true)}
      onClose={() => setShowUploaderTooltip(false)}
      placement="top"
      title={
        uploader
          ? `Uploaded by: ${uploaderName}`
          : currentSermon.uploaderId
          ? `Uploader ID: ${currentSermon.uploaderId}`
          : 'No Uploader Found'
      }
    >
      <Box
        onClick={(e) => {
          e.stopPropagation();
          setShowUploaderTooltip((previousOpen) => !previousOpen);
        }}
        sx={{ flexShrink: 0 }}
      >
        <UserAvatar
          user={uploader}
          fallbackLabel={uploaderName}
          sx={{ width: { xs: 18, sm: 24, md: 40 }, height: { xs: 18, sm: 24, md: 40 } }}
          loading={uploaderLoading}
        />
      </Box>
    </Tooltip>
  );

  const renderPlayButton = () => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }}>
      <IconButton
        data-track="play_sermon"
        aria-label={isCurrentlyPlaying ? 'Pause sermon' : 'Play sermon'}
        onClick={handlePlayPause}
        size="small"
        sx={{
          bgcolor: theme.palette.primary.main,
          color: theme.palette.primary.contrastText,
          width: { xs: 40, sm: 26, md: 30 },
          height: { xs: 40, sm: 26, md: 30 },
          flexShrink: 0,
          '&:hover': { bgcolor: theme.palette.primary.dark },
          // Keep the production 18px disc and reserve an unobtrusive 40px touch target.
          [theme.breakpoints.down('sm')]: {
            m: '-11px',
            backgroundClip: 'content-box',
            p: '11px',
            '&:hover': { backgroundClip: 'content-box' },
          },
        }}
      >
        {isCurrentlyPlaying ? (
          <PauseIcon sx={{ fontSize: { xs: 12, sm: 16, md: 18 } }} />
        ) : (
          <PlayArrowIcon sx={{ fontSize: { xs: 12, sm: 16, md: 18 } }} />
        )}
      </IconButton>
    </Box>
  );

  const renderSubsplashStatus = () => (
    <Tooltip
      title={
        subsplashListsPublishing
          ? listsUnpublishing
            ? 'Unpublishing from Subsplash lists…'
            : 'Publishing to Subsplash lists…'
          : `Published to ${subsplashUploaded} of ${subsplashTotal} lists`
      }
    >
      <Chip
        icon={
          subsplashListsPublishing ? (
            <CircularProgress size={13} color="inherit" />
          ) : (
            <CollectionsIcon sx={{ fontSize: 13 }} />
          )
        }
        label={
          subsplashListsPublishing
            ? listsUnpublishing
              ? 'Unpublishing…'
              : 'Publishing…'
            : `${subsplashUploaded}/${subsplashTotal}`
        }
        size="small"
        variant={subsplashListsPublishing || isSubsplashComplete ? 'filled' : 'outlined'}
        color={
          subsplashListsPublishing
            ? 'info'
            : isSubsplashComplete
            ? 'success'
            : isSubsplashPartial
            ? 'warning'
            : 'default'
        }
        onClick={handlePublishClick}
        sx={{
          height: { xs: 16, sm: 22 },
          cursor: 'pointer',
          '& .MuiChip-label': { fontSize: { xs: '0.52rem', sm: '0.65rem' }, px: { xs: 0.35, sm: 0.5 } },
          '& .MuiChip-icon': { fontSize: { xs: 10, sm: 13 }, ml: { xs: 0.35, sm: 0.5 }, mr: { xs: 0.25, sm: 0.5 } },
          '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.1) },
        }}
      />
    </Tooltip>
  );

  const renderSoundCloudStatus = () => (
    <Tooltip
      title={
        soundCloudPublishing
          ? soundCloudUnpublishing
            ? 'Unpublishing from SoundCloud…'
            : 'Publishing to SoundCloud…'
          : isSoundCloudUploaded
          ? 'Published to SoundCloud'
          : 'Not on SoundCloud'
      }
    >
      <Chip
        icon={
          soundCloudPublishing ? <CircularProgress size={13} color="inherit" /> : <CloudIcon sx={{ fontSize: 13 }} />
        }
        label={soundCloudPublishing ? (soundCloudUnpublishing ? 'Unpublishing…' : 'Publishing…') : 'SC'}
        size="small"
        variant={isSoundCloudUploaded || soundCloudPublishing ? 'filled' : 'outlined'}
        color={isSoundCloudUploaded ? 'success' : soundCloudPublishing ? 'info' : 'default'}
        onClick={handlePublishClick}
        sx={{
          height: { xs: 16, sm: 22 },
          cursor: 'pointer',
          '& .MuiChip-label': { fontSize: { xs: '0.52rem', sm: '0.65rem' }, px: { xs: 0.35, sm: 0.5 } },
          '& .MuiChip-icon': { fontSize: { xs: 10, sm: 13 }, ml: { xs: 0.35, sm: 0.5 }, mr: { xs: 0.25, sm: 0.5 } },
          '&:hover': { bgcolor: alpha(theme.palette.primary.main, 0.1) },
        }}
      />
    </Tooltip>
  );

  const renderSeriesTag = (compact: boolean) => {
    if (!series) return null;
    const tag = (
      <Chip
        avatar={
          <AvatarWithDefaultImage
            image={seriesImage}
            altName={series.name}
            width={compact ? 32 : 40}
            height={compact ? 18 : 26}
            borderRadius={0}
          />
        }
        label={
          <Stack direction="row" spacing={0.5} alignItems="center" sx={{ minWidth: 0 }}>
            <Box
              component="span"
              sx={{
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {series.name}
            </Box>
            {seriesPublishing ? <CircularProgress size={compact ? 9 : 11} color="inherit" /> : null}
          </Stack>
        }
        size="small"
        variant="filled"
        sx={{
          height: compact ? 18 : { sm: 22, md: 26 },
          cursor: canPublish ? 'pointer' : 'inherit',
          overflow: 'hidden',
          maxWidth: compact ? 120 : 'none',
          bgcolor: seriesPublishing
            ? alpha(theme.palette.info.main, 0.14)
            : seriesPublishedToSubsplash
            ? alpha(theme.palette.success.main, 0.12)
            : alpha(theme.palette.warning.main, 0.16),
          border: `1px solid ${
            seriesPublishing
              ? alpha(theme.palette.info.main, 0.34)
              : seriesPublishedToSubsplash
              ? alpha(theme.palette.success.main, 0.35)
              : alpha(theme.palette.warning.main, 0.4)
          }`,
          '& .MuiChip-label': {
            fontSize: compact ? '0.48rem' : { sm: '0.58rem', md: '0.68rem' },
            pl: compact ? 0.2 : { sm: 0.35, md: 0.45 },
            pr: compact ? 0.45 : { sm: 0.75, md: 1 },
            fontWeight: 500,
            color: seriesPublishing
              ? theme.palette.info.dark
              : seriesPublishedToSubsplash
              ? theme.palette.success.dark
              : theme.palette.warning.dark,
          },
          '& .MuiChip-avatar': {
            ml: 0,
            mr: compact ? 0.2 : { sm: 0.35, md: 0.45 },
            width: compact ? 26 : { sm: 34, md: 40 },
            height: compact ? 18 : { sm: 22, md: 26 },
            borderRadius: 0,
          },
          '&:hover': canPublish
            ? {
                bgcolor: seriesPublishing
                  ? alpha(theme.palette.info.main, 0.2)
                  : seriesPublishedToSubsplash
                  ? alpha(theme.palette.success.main, 0.18)
                  : alpha(theme.palette.warning.main, 0.24),
                borderColor: seriesPublishing
                  ? theme.palette.info.main
                  : seriesPublishedToSubsplash
                  ? theme.palette.success.main
                  : theme.palette.warning.main,
              }
            : undefined,
        }}
      />
    );
    if (!canPublish) return tag;
    return (
      <Link
        href={`/admin/series/${series.id}`}
        onClick={(e) => e.stopPropagation()}
        style={{ textDecoration: 'none', display: 'inline-flex', alignItems: 'center', minWidth: 0 }}
      >
        {tag}
      </Link>
    );
  };

  const renderProcessingChip = () =>
    isProcessing || isSourceStopped ? (
      <Chip
        label={processingText}
        size="small"
        color="warning"
        variant="outlined"
        sx={{
          height: { xs: 16, sm: 20 },
          width: 'fit-content',
          maxWidth: '100%',
          flexShrink: 1,
          '& .MuiChip-label': {
            fontSize: { xs: '0.5rem', sm: '0.6rem' },
            px: 0.25,
            mr: 0.25,
            p: 1,
            whiteSpace: 'nowrap',
          },
        }}
      />
    ) : null;

  const renderPendingChip = () =>
    isPending ? (
      <Chip
        icon={<PendingIcon />}
        label={processingStageLabel}
        size="small"
        color="default"
        variant="outlined"
        sx={{
          height: { xs: 16, sm: 20 },
          width: 'fit-content',
          maxWidth: '100%',
          flexShrink: 1,
          '& .MuiChip-label': {
            fontSize: { xs: '0.5rem', sm: '0.6rem' },
            px: 0.5,
            whiteSpace: 'nowrap',
          },
          '& .MuiChip-icon': {
            ml: 0.5,
            mr: -0.25,
            fontSize: { xs: '0.7rem', sm: '0.85rem' },
          },
        }}
      />
    ) : null;

  const renderErrorIndicator = () =>
    isError ? (
      <Tooltip title={currentSermon.status.message || 'Error'}>
        <ErrorIcon sx={{ fontSize: 12, color: 'error.main' }} />
      </Tooltip>
    ) : null;

  // Desktop Actions Component (horizontal bottom row)
  const renderDesktopActions = () => (
    <Stack direction="row" spacing={0.5} alignItems="center" justifyContent="space-between" sx={{ mt: 0.5 }}>
      {isProcessed && canPublish && (
        <Stack direction="row" spacing={0.5} alignItems="center">
          {renderSoundCloudStatus()}
          {renderSubsplashStatus()}
          {isError && onRefresh && (
            <Tooltip title="Retry processing">
              <IconButton
                size="small"
                onClick={(e) => {
                  e.stopPropagation();
                  onRefresh();
                }}
                sx={{ width: 20, height: 20, color: 'error.main' }}
              >
                <RefreshIcon sx={{ fontSize: 14 }} />
              </IconButton>
            </Tooltip>
          )}
        </Stack>
      )}
    </Stack>
  );

  return (
    <ErrorBoundary fallback={<Box>Error Loading Card</Box>}>
      <Card
        data-guide={isProcessed ? 'ready-sermon' : undefined}
        data-sermon-id={currentSermon.id}
        onClick={handleCardClick}
        sx={{
          display: 'flex',
          flexDirection: 'row',
          borderRadius: 1,
          cursor: 'pointer',
          overflow: 'hidden',
          mb: { xs: 1, sm: 1.5 },
          height: isMobile ? 'auto' : imageSize,
          minHeight: cardHeight,
          width: '100%',
          position: 'relative',
          contentVisibility: 'auto',
          // Excludes the card's 1px borders.
          containIntrinsicSize: 'auto ' + (cardHeight - 2) + 'px',
          '&::before': {
            content: '""',
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            bgcolor: alpha(theme.palette.primary.main, 0.05),
            opacity: 0,
            pointerEvents: 'none',
            zIndex: 0,
          },
          '&:hover::before': {
            opacity: 1,
          },
          '& > *': {
            position: 'relative',
            zIndex: 1,
          },
        }}
      >
        {/* Square image. If large text makes a phone's card taller, the picture stays whole and centered. */}
        <Box
          sx={{
            flexShrink: 0,
            width: imageSize,
            height: isMobile ? 'auto' : imageSize,
            display: 'flex',
            alignItems: 'center',
            bgcolor: sermonImage?.averageColorHex || 'action.hover',
          }}
        >
          <Box sx={{ width: imageSize, height: imageSize }}>
            <SermonCover image={sermonImage} size={imageSize} src={sermonImage?.downloadLink || '/URM_icon.png'} />
          </Box>
        </Box>

        {/* Content Area */}
        <Box
          sx={{
            flex: 1,
            minWidth: 0,
            display: 'flex',
            flexDirection: 'row',
            p: { xs: 0.5, sm: 1 },
            overflow: isMobile ? 'visible' : 'hidden',
          }}
        >
          {isMobile ? (
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                // The most that keeps a row with a status line within its 82px.
                gap: 0.25,
                flex: 1,
                minWidth: 0,
                justifyContent: 'space-between',
                containerType: 'inline-size',
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  gap: 0.5,
                  minWidth: 0,
                }}
              >
                <Typography
                  fontWeight={600}
                  noWrap
                  sx={{
                    lineHeight: 1.2,
                    fontSize: '0.7rem',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                    minWidth: 0,
                    flex: 1,
                  }}
                >
                  {currentSermon.title}
                </Typography>
                {renderUploaderAvatar()}
              </Box>

              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 0.5,
                  minWidth: 0,
                  // The series tag arrives after the row; keep its height out of the layout.
                  [!canPublish && publicationLine ? 'minHeight' : 'height']: '0.875rem',
                }}
              >
                {/* Without a reserved status line, a deletion takes the speaker's place. */}
                {!canPublish && publicationLine ? (
                  publicationLine
                ) : (
                  <>
                    <Typography
                      color="text.secondary"
                      noWrap
                      sx={{
                        lineHeight: 1.2,
                        fontSize: '0.55rem',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        minWidth: 0,
                        flex: 1,
                      }}
                    >
                      {currentSermon.speakers?.map((speaker) => speaker.name).join(', ') || 'Unknown Speaker'}
                    </Typography>
                    {isProcessed ? renderSeriesTag(true) : null}
                  </>
                )}
              </Box>

              <Box
                sx={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 0.5,
                  minWidth: 0,
                  // Under 11rem the text is large for the screen, not just the screen narrow.
                  // The row may then grow to show every label in full.
                  '@container (max-width: 11rem)': {
                    flexWrap: 'wrap',
                    '& .MuiStack-root': { flexWrap: 'wrap' },
                    '& .MuiChip-root': { height: 'auto', minHeight: 16 },
                    '& .MuiChip-root .MuiChip-label': { whiteSpace: 'normal' },
                  },
                }}
              >
                <Stack direction="row" spacing={0.35} alignItems="center" sx={{ minWidth: 0, flexShrink: 0 }}>
                  {isProcessed ? renderPlayButton() : null}
                  <Typography
                    variant="caption"
                    color="text.secondary"
                    sx={{ fontSize: '0.55rem', whiteSpace: 'nowrap' }}
                  >
                    {formatDate(currentSermon.dateMillis)}
                  </Typography>
                  {currentSermon.durationSeconds > 0 ? (
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontSize: '0.55rem', whiteSpace: 'nowrap' }}
                    >
                      • {formatDuration(currentSermon.durationSeconds)}
                    </Typography>
                  ) : null}
                </Stack>

                <Stack
                  direction="row"
                  spacing={0.35}
                  alignItems="center"
                  sx={{ minWidth: 0, maxWidth: '100%', flexShrink: 1 }}
                >
                  {renderPendingChip()}
                  {!canPublish && renderProcessingChip()}
                  {renderErrorIndicator()}
                </Stack>

                {isProcessed && canPublish ? (
                  // Both read "Publishing…" at times. On the narrowest phones they shorten; the
                  // status line below names the destinations in full.
                  <Stack
                    direction="row"
                    spacing={0.35}
                    useFlexGap
                    alignItems="center"
                    sx={{ minWidth: 0, '& .MuiChip-root': { minWidth: 0 } }}
                  >
                    {renderSoundCloudStatus()}
                    {renderSubsplashStatus()}
                  </Stack>
                ) : null}
              </Box>
              {canPublish ? (
                // Reserves one line. There is no hover here to reveal a cut-off status, so a
                // longer one wraps and makes its own row taller.
                <Box sx={{ position: 'relative', minHeight: '0.972rem', flexShrink: 0, minWidth: 0 }}>
                  {publicationLine || (
                    <>
                      {(isProcessing || isSourceStopped) && (
                        <Typography
                          sx={{ fontSize: '0.72rem', fontWeight: 600, lineHeight: 1.35, color: 'warning.main' }}
                        >
                          {processingText}
                        </Typography>
                      )}
                      {processingBar}
                    </>
                  )}
                </Box>
              ) : (
                processingBar
              )}
            </Box>
          ) : (
            <Box
              sx={{
                display: 'flex',
                flexDirection: 'column',
                gap: { md: 0.5 },
                flex: 1,
                minHeight: 0,
                minWidth: 0,
                justifyContent: 'space-between',
                position: 'relative',
              }}
            >
              <Box
                sx={{
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'flex-start',
                  justifyContent: 'space-between',
                  minWidth: 0,
                  flexShrink: 0,
                  overflow: 'hidden',
                  width: '100%',
                }}
              >
                <Stack gap={{ sm: 0.25, md: 0.5 }} sx={{ flex: 1, minWidth: 0, width: 0, overflow: 'hidden' }}>
                  <Typography
                    fontWeight={600}
                    noWrap
                    sx={{
                      lineHeight: 1.2,
                      fontSize: { xs: '0.7rem', sm: '0.75rem', md: '0.8rem', lg: '1rem' },
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      minWidth: 0,
                      width: '100%',
                    }}
                  >
                    {currentSermon.title}
                  </Typography>

                  {currentSermon.speakers?.length > 0 && (
                    <Typography
                      color="text.secondary"
                      noWrap
                      sx={{
                        lineHeight: 1.2,
                        fontSize: { xs: '0.55rem', sm: '0.7rem', md: '0.75rem' },
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        minWidth: 0,
                      }}
                    >
                      {currentSermon.speakers.map((speaker) => speaker.name).join(', ')}
                    </Typography>
                  )}
                </Stack>
                {renderUploaderAvatar()}
              </Box>
              {isDesktop && (
                <Typography
                  variant="caption"
                  color="text.secondary"
                  sx={{
                    fontSize: { xs: '0.55rem', sm: '0.65rem' },
                    minHeight: 0,
                    display: '-webkit-box',
                    WebkitBoxOrient: 'vertical',
                    // Two lines and a status take less room than three.
                    WebkitLineClamp: publicationLine ? 2 : 3,
                    overflow: 'hidden',
                    wordBreak: 'break-word',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {currentSermon.description}
                </Typography>
              )}

              {/* Between the text and the controls, so neither moves when it comes and goes. */}
              {publicationLine}

              <Box sx={{ display: 'flex', flexDirection: 'row', gap: { xs: 0.35, sm: 0.5 }, flexShrink: 0 }}>
                <Stack
                  direction="column"
                  spacing={{ xs: 0.35, sm: 0.5 }}
                  flex={1}
                  sx={{ overflow: 'hidden', minWidth: 0 }}
                >
                  <Stack
                    direction="row"
                    spacing={{ xs: 0.35, sm: 0.5 }}
                    alignItems="center"
                    // The play button's size, which is missing until the audio is ready.
                    sx={{ overflow: 'hidden', minWidth: 0, minHeight: { sm: 26, md: 30 } }}
                  >
                    {isProcessed ? renderPlayButton() : null}
                    <Typography
                      variant="caption"
                      color="text.secondary"
                      sx={{ fontSize: { xs: '0.55rem', sm: '0.65rem' }, whiteSpace: 'nowrap' }}
                    >
                      {formatDate(currentSermon.dateMillis)}
                    </Typography>
                    {currentSermon.durationSeconds > 0 && (
                      <Typography
                        variant="caption"
                        color="text.secondary"
                        sx={{ fontSize: { xs: '0.55rem', sm: '0.65rem' }, whiteSpace: 'nowrap' }}
                      >
                        • {formatDuration(currentSermon.durationSeconds)}
                      </Typography>
                    )}
                    {isProcessed && renderSeriesTag(false)}
                    <Stack
                      direction="row"
                      spacing={{ xs: 0.35, sm: 0.5 }}
                      alignItems="center"
                      // A long series name gives way to these.
                      sx={{ flexShrink: 0, maxWidth: '100%' }}
                    >
                      {renderPendingChip()}
                      {renderProcessingChip()}
                      {!publication && latestJob && !isProcessing && !isSourceStopped && !successShown && (
                        <Chip
                          size="small"
                          variant="outlined"
                          label={
                            jobStateStale
                              ? 'Reconnecting'
                              : stoppedRepairMessage(latestJob)
                              ? jobStateLabel(latestJob)
                              : latestJob.state === 'needs_attention'
                              ? 'Needs attention'
                              : latestJob.state === 'retrying'
                              ? 'Retrying'
                              : latestJob.state === 'cancel_requested'
                              ? 'Cancellation requested'
                              : latestJob.state === 'reconciling'
                              ? 'Checking destination'
                              : latestJob.state === 'succeeded'
                              ? 'Completed'
                              : latestJob.state === 'failed'
                              ? 'Failed'
                              : latestJob.state === 'waiting_for_auth'
                              ? 'Reconnect provider'
                              : latestJob.state === 'cancelled'
                              ? 'Cancelled'
                              : latestJob.state === 'queued'
                              ? 'Queued'
                              : latestJob.steps.find((step) => ['running', 'retrying', 'waiting'].includes(step.state))
                                  ?.label || latestJob.state.replaceAll('_', ' ')
                          }
                          color={
                            stoppedRepairMessage(latestJob)
                              ? 'warning'
                              : latestJob.state === 'needs_attention' || latestJob.state === 'failed'
                              ? 'warning'
                              : latestJob.state === 'succeeded'
                              ? 'success'
                              : 'info'
                          }
                          sx={{ '& .MuiChip-label': { fontSize: '0.7rem' } }}
                        />
                      )}
                      {renderErrorIndicator()}
                    </Stack>
                  </Stack>
                </Stack>
                <Stack direction="column" spacing={0.5} justifyContent="center" alignItems="center" flexShrink={0}>
                  {isTablet ? renderDesktopActions() : null}
                </Stack>
              </Box>

              {processingBar}
              {!publication &&
                publishTaskRunning &&
                !jobStateStale &&
                ['running', 'queued', 'reconciling'].includes(activeJob?.state ?? '') && (
                  <LinearProgress
                    sx={{
                      ...statusBar,
                      bgcolor: alpha(theme.palette.info.main, 0.12),
                      '& .MuiLinearProgress-bar': { bgcolor: 'info.main' },
                    }}
                  />
                )}
            </Box>
          )}
        </Box>
      </Card>
      <ManagePublishingPopup
        sermon={currentSermon}
        open={publishPopup}
        onClose={() => setPublishPopup(false)}
        onUpdate={onRefresh}
      />
    </ErrorBoundary>
  );
};

export default SermonListCard;
