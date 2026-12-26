import AdminDebugSettings from '../../components/AdminDebugSettings';
import { useAdminDebug } from '../../context/user/AdminDebugContext';
import { SANDBOX_SOUNDCLOUD_ORIGIN, SOUNDCLOUD_ADVANCED_PATH } from '@upperroom/shared/shared/soundcloudAuth';
import { useProviderEnvironment } from '../../context/provider/ProviderEnvironmentContext';
import { useCallback, useEffect, useMemo, useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import Chip from '@mui/material/Chip';
import CircularProgress from '@mui/material/CircularProgress';
import Divider from '@mui/material/Divider';
import LaunchIcon from '@mui/icons-material/Launch';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import { useRouter } from '../../routing/useRouter';
import AppLayout from '../../layout/AppLayout';
import useAuth from '../../context/user/UserContext';
import { createFunctionV2 } from '../../utils/createFunction';
import type {
  CreateSoundCloudAuthSessionInput,
  CreateSoundCloudAuthSessionReturnType,
} from '@upperroom/contracts/createSoundCloudAuthSession';
import type {
  GetSoundCloudAuthStatusInput,
  GetSoundCloudAuthStatusReturnType,
} from '@upperroom/contracts/getSoundCloudAuthStatus';
import type {
  UpdateAllSpeakerTagsInputType,
  UpdateAllSpeakerTagsOutputType,
} from '@upperroom/contracts/updateAllSpeakerTags';
import type { UpdateAllSpeakerTagsResultType } from '@upperroom/contracts/updateAllSpeakerTags';
import type {
  BackfillSermonSubsplashStatusInputType,
  BackfillSermonSubsplashStatusOutputType,
  BackfillSermonSubsplashStatusResultType,
} from '@upperroom/contracts/backfillSermonSubsplashStatus';
import type {
  BackfillHolyWeekListsInputType,
  BackfillHolyWeekListsOutputType,
  BackfillHolyWeekListsResultType,
} from '@upperroom/contracts/backfillHolyWeekLists';

type NoticeState = {
  severity: 'success' | 'error' | 'info' | 'warning';
  text: string;
} | null;

const SCRIPT_RUNNER_EMAIL = 'youssef.a.asaad@gmail.com';

const isObjectRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const formatCallableError = (error: unknown, fallbackMessage: string): string => {
  if (error instanceof Error && error.message && error.message !== 'internal') {
    return error.message;
  }

  if (isObjectRecord(error)) {
    const details = isObjectRecord(error.details) ? error.details : null;
    const detailMessage =
      typeof details?.message === 'string'
        ? details.message
        : typeof details?.error === 'string'
        ? details.error
        : null;
    if (detailMessage) {
      return detailMessage;
    }

    const upstreamStatus = typeof details?.upstream_status === 'number' ? details.upstream_status : null;
    const upstreamText = details?.upstream ? JSON.stringify(details.upstream) : null;
    if (upstreamStatus && upstreamText) {
      return `Speaker tag sync failed upstream with status ${upstreamStatus}: ${upstreamText}`;
    }
    if (upstreamStatus) {
      return `Speaker tag sync failed upstream with status ${upstreamStatus}.`;
    }

    const code = typeof error.code === 'string' ? error.code : null;
    if (code === 'deadline-exceeded') {
      return 'The speaker tag sync ran longer than the current callable timeout before it could return a summary.';
    }
  }

  if (error instanceof Error && error.message) {
    return error.message === 'internal'
      ? 'The speaker tag sync failed before it could return a useful summary. Check the function logs for the last processed speaker.'
      : error.message;
  }

  return fallbackMessage;
};

const formatTimestamp = (value?: number): string => {
  if (!value) {
    return 'Not available';
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(value));
};

const AdvancedAdminPage: React.FC & { PageLayout?: React.ComponentType<{ children: React.ReactNode }> } = () => {
  const router = useRouter();
  const { user } = useAuth();
  const [status, setStatus] = useState<GetSoundCloudAuthStatusReturnType | null>(null);
  const [isLoadingStatus, setIsLoadingStatus] = useState(true);
  const [isConnecting, setIsConnecting] = useState(false);
  const [isRunningSpeakerTagUpdate, setIsRunningSpeakerTagUpdate] = useState(false);
  const [speakerTagUpdateResult, setSpeakerTagUpdateResult] = useState<UpdateAllSpeakerTagsResultType | null>(null);
  const [isRunningSubsplashStatusBackfill, setIsRunningSubsplashStatusBackfill] = useState(false);
  const [subsplashStatusBackfillResult, setSubsplashStatusBackfillResult] =
    useState<BackfillSermonSubsplashStatusResultType | null>(null);
  const [isRunningHolyWeekBackfill, setIsRunningHolyWeekBackfill] = useState(false);
  const [holyWeekBackfillResult, setHolyWeekBackfillResult] = useState<BackfillHolyWeekListsResultType | null>(null);
  const [notice, setNotice] = useState<NoticeState>(null);

  const isAdmin = user?.isAdmin() ?? false;
  const { enabled: debugMode } = useAdminDebug();
  const environment = useProviderEnvironment();
  const simulation = environment.status?.mode === 'sandbox';
  const modeReady = !environment.loading && !environment.error && environment.status?.ready === true;
  const showConnection = isAdmin && (debugMode || environment.status?.mode === 'live');
  const canRunScripts = debugMode && isAdmin && user?.email?.trim().toLowerCase() === SCRIPT_RUNNER_EMAIL;
  const redirectUri = useMemo(() => {
    if (typeof window === 'undefined') {
      return '';
    }

    const callbackPath = status?.callbackPath ?? '/auth/soundcloud/callback';
    return `${window.location.origin}${callbackPath}`;
  }, [status?.callbackPath]);

  const useCanonicalSandboxSite =
    simulation && Boolean(redirectUri) && !redirectUri.startsWith(SANDBOX_SOUNDCLOUD_ORIGIN + '/');

  const loadStatus = useCallback(async () => {
    if (!showConnection || !modeReady) {
      setIsLoadingStatus(false);
      return;
    }

    setIsLoadingStatus(true);
    try {
      const getStatus = createFunctionV2<GetSoundCloudAuthStatusInput, GetSoundCloudAuthStatusReturnType>(
        'getSoundCloudAuthStatus'
      );
      const nextStatus = await getStatus({});
      setStatus(nextStatus);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to load SoundCloud auth status.';
      setNotice({ severity: 'error', text: message });
    } finally {
      setIsLoadingStatus(false);
    }
  }, [showConnection, modeReady]);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!router.isReady) {
      return;
    }

    const soundCloudStatus = typeof router.query.soundcloud === 'string' ? router.query.soundcloud : null;
    if (soundCloudStatus === 'connected') {
      setNotice({ severity: 'success', text: 'SoundCloud was connected successfully.' });
      router.replace('/admin/advanced');
      loadStatus();
      return;
    }

    if (soundCloudStatus === 'error') {
      const message =
        typeof router.query.message === 'string' ? router.query.message : 'SoundCloud authorization did not complete.';
      setNotice({ severity: 'error', text: message });
      router.replace('/admin/advanced');
    }
  }, [loadStatus, router, router.isReady, router.query.message, router.query.soundcloud]);

  const startSoundCloudConnect = useCallback(async () => {
    if (useCanonicalSandboxSite) return;
    if (!modeReady || !status?.clientId || !redirectUri) {
      setNotice({
        severity: 'error',
        text: 'SoundCloud client configuration is missing. Set SOUNDCLOUD_CLIENT_ID and SOUNDCLOUD_CLIENT_SECRET first.',
      });
      return;
    }

    setIsConnecting(true);
    setNotice(null);

    try {
      const createAuthSession = createFunctionV2<
        CreateSoundCloudAuthSessionInput,
        CreateSoundCloudAuthSessionReturnType
      >('createSoundCloudAuthSession');

      const { authorizeUrl } = await createAuthSession({ redirectUri });
      const target = new URL(authorizeUrl);
      if (simulation && (target.origin !== window.location.origin || target.pathname !== '/auth/soundcloud/sandbox')) {
        throw new Error('The server did not return a staging simulation authorization page.');
      }
      window.location.assign(target.href);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to start the SoundCloud authorization flow.';
      setNotice({ severity: 'error', text: message });
      setIsConnecting(false);
    }
  }, [redirectUri, status?.clientId, modeReady, simulation, useCanonicalSandboxSite]);

  const runUpdateAllSpeakerTags = useCallback(async () => {
    if (!canRunScripts) {
      setNotice({ severity: 'error', text: 'You are not allowed to run admin scripts.' });
      return;
    }

    setIsRunningSpeakerTagUpdate(true);
    setSpeakerTagUpdateResult(null);
    setNotice({ severity: 'info', text: 'Updating Subsplash speaker tags from Firebase images…' });
    try {
      const updateAllSpeakerTags = createFunctionV2<UpdateAllSpeakerTagsInputType, UpdateAllSpeakerTagsOutputType>(
        'updateallspeakertags'
      );
      const result = await updateAllSpeakerTags({});
      if (result.status !== 'success') {
        setNotice({ severity: 'error', text: result.error });
        return;
      }

      setSpeakerTagUpdateResult(result.data);

      const rateLimitText = result.data.abortedDueToRateLimit
        ? ` Rate limited after ${result.data.updatedCount} updates.${
            result.data.retryAfterMs ? ` Retry after about ${Math.ceil(result.data.retryAfterMs / 1000)}s.` : ''
          }`
        : '';
      const failureText = result.data.failedCount > 0 ? ` ${result.data.failedCount} speaker tags failed.` : '';
      setNotice({
        severity: result.data.abortedDueToRateLimit || result.data.failedCount > 0 ? 'warning' : 'success',
        text: `Updated ${result.data.updatedCount} speaker tags. Skipped ${result.data.skippedNoTagCount} without tags, ${result.data.skippedNoSquareImageCount} without square images, and ${result.data.skippedNoNameCount} without names.${failureText}${rateLimitText}`,
      });
    } catch (error) {
      const message = formatCallableError(error, 'Failed to update speaker tags.');
      setNotice({ severity: 'error', text: message });
    } finally {
      setIsRunningSpeakerTagUpdate(false);
    }
  }, [canRunScripts]);

  const runBackfillSermonSubsplashStatus = useCallback(async () => {
    if (!canRunScripts) {
      setNotice({ severity: 'error', text: 'You are not allowed to run admin scripts.' });
      return;
    }

    setIsRunningSubsplashStatusBackfill(true);
    setSubsplashStatusBackfillResult(null);
    setNotice({ severity: 'info', text: 'Recomputing sermon Subsplash status from list counters…' });

    try {
      const backfillSermonSubsplashStatus = createFunctionV2<
        BackfillSermonSubsplashStatusInputType,
        BackfillSermonSubsplashStatusOutputType
      >('backfillsermonsubsplashstatus');
      const result = await backfillSermonSubsplashStatus({});
      if (result.status !== 'success') {
        setNotice({ severity: 'error', text: result.error });
        return;
      }

      setSubsplashStatusBackfillResult(result.data);
      setNotice({
        severity: 'success',
        text: `Checked ${result.data.totalSermons} sermons. Updated ${result.data.updatedCount} and left ${result.data.alreadyCorrectCount} unchanged.`,
      });
    } catch (error) {
      const message = formatCallableError(error, 'Failed to backfill sermon Subsplash status.');
      setNotice({ severity: 'error', text: message });
    } finally {
      setIsRunningSubsplashStatusBackfill(false);
    }
  }, [canRunScripts]);

  const runBackfillHolyWeekLists = useCallback(async () => {
    if (!canRunScripts) {
      setNotice({ severity: 'error', text: 'You are not allowed to run admin scripts.' });
      return;
    }

    setIsRunningHolyWeekBackfill(true);
    setHolyWeekBackfillResult(null);
    setNotice({ severity: 'info', text: 'Syncing Holy Week year/day lists from Subsplash…' });

    try {
      const backfillHolyWeekLists = createFunctionV2<BackfillHolyWeekListsInputType, BackfillHolyWeekListsOutputType>(
        'backfillholyweeklists'
      );
      const result = await backfillHolyWeekLists({});
      if (result.status !== 'success') {
        setNotice({ severity: 'error', text: result.error });
        return;
      }

      setHolyWeekBackfillResult(result.data);
      const hasWarnings = result.data.duplicateYears.length > 0 || result.data.invalidTitles.length > 0;
      setNotice({
        severity: hasWarnings ? 'warning' : 'success',
        text: `Processed ${result.data.processedYearLists.length} Pascha year lists and tagged ${
          result.data.taggedDayLists
        } Holy Week day lists.${hasWarnings ? ' Review duplicates/invalid titles below.' : ''}`,
      });
    } catch (error) {
      const message = formatCallableError(error, 'Failed to backfill Holy Week lists.');
      setNotice({ severity: 'error', text: message });
    } finally {
      setIsRunningHolyWeekBackfill(false);
    }
  }, [canRunScripts]);

  return (
    <Box sx={{ maxWidth: 960, mx: 'auto', width: '100%' }}>
      <Stack spacing={3}>
        <Box>
          <Typography variant="h5" fontWeight={700}>
            Advanced
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.75 }}>
            Manage your preferences and publishing connections.
          </Typography>
        </Box>

        {!isAdmin ? <Alert severity="warning">Only admins can manage advanced integration settings.</Alert> : null}

        {notice ? <Alert severity={notice.severity}>{notice.text}</Alert> : null}

        {isAdmin && <AdminDebugSettings />}

        {debugMode && isAdmin ? (
          <Card variant="outlined">
            <CardContent>
              <Stack spacing={1.5}>
                <Typography variant="h6" fontWeight={700}>
                  YouTube processing
                </Typography>
                <Typography variant="body2">
                  Check MosesTheStrong’s last download test and the number of outstanding YouTube requests.
                </Typography>
                <Box>
                  <Button variant="contained" href="/admin/youtube-auth">
                    Check YouTube processing
                  </Button>
                </Box>
              </Stack>
            </CardContent>
          </Card>
        ) : null}

        {showConnection && (
          <Card variant="outlined">
            <CardContent>
              <Stack spacing={2.5}>
                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  justifyContent="space-between"
                  alignItems={{ xs: 'flex-start', sm: 'center' }}
                  spacing={1.5}
                >
                  <Box>
                    <Typography variant="h6" fontWeight={700}>
                      {simulation ? 'SoundCloud simulation' : 'SoundCloud'}
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                      {simulation
                        ? 'Connect the simulated staging account to test authorization, token renewal and publishing. This does not connect a real SoundCloud account.'
                        : 'Connect the account used to publish sermons to SoundCloud.'}
                    </Typography>
                  </Box>
                  {isLoadingStatus ? (
                    <CircularProgress size={24} />
                  ) : (
                    <Chip
                      color={status?.connected ? 'success' : 'default'}
                      label={status?.connected ? 'Connected' : 'Not connected'}
                      variant={status?.connected ? 'filled' : 'outlined'}
                    />
                  )}
                </Stack>

                {debugMode && (
                  <>
                    <Divider />

                    <Stack spacing={1.25}>
                      <Typography variant="subtitle2">Callback URL</Typography>
                      <Typography variant="body2" sx={{ wordBreak: 'break-all' }}>
                        {redirectUri || 'Loading...'}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        {simulation
                          ? 'The simulation returns to this staging callback. No external account is used.'
                          : 'This exact URL must be registered in the SoundCloud app configuration.'}
                      </Typography>
                    </Stack>

                    <Stack spacing={1.25}>
                      <Typography variant="subtitle2">Connection details</Typography>
                      <Typography variant="body2" color="text.secondary">
                        Last connected: {formatTimestamp(status?.connectedAtMillis)}
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        Access token expires: {formatTimestamp(status?.accessTokenExpiresAtMillis)} (automatically
                        renewed)
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        Connected by: {status?.connectedByEmail ?? 'Not recorded'}
                      </Typography>
                      <Typography variant="body2" color="text.secondary">
                        Token source: {status?.tokenSource ?? 'unknown'}
                      </Typography>
                    </Stack>
                  </>
                )}

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  spacing={1.5}
                  alignItems={{ xs: 'stretch', sm: 'center' }}
                >
                  {useCanonicalSandboxSite ? (
                    <Button variant="contained" href={SANDBOX_SOUNDCLOUD_ORIGIN + SOUNDCLOUD_ADVANCED_PATH}>
                      Open SoundCloud settings on staging
                    </Button>
                  ) : (
                    <Button
                      variant="contained"
                      onClick={startSoundCloudConnect}
                      disabled={
                        !isAdmin ||
                        !modeReady ||
                        isLoadingStatus ||
                        isConnecting ||
                        !status?.configured ||
                        !status?.clientId
                      }
                    >
                      {isConnecting
                        ? 'Redirecting...'
                        : simulation
                        ? status?.connected
                          ? 'Reconnect simulated account'
                          : 'Connect simulated account'
                        : status?.connected
                        ? 'Reconnect SoundCloud'
                        : 'Connect SoundCloud'}
                    </Button>
                  )}
                  <Button
                    variant="outlined"
                    onClick={loadStatus}
                    disabled={!isAdmin || isLoadingStatus || isConnecting}
                  >
                    Refresh Status
                  </Button>
                  {debugMode && (
                    <Button
                      variant="text"
                      endIcon={<LaunchIcon />}
                      href="https://developers.soundcloud.com/docs/api/guide#authentication"
                      target="_blank"
                      rel="noreferrer"
                    >
                      SoundCloud auth docs
                    </Button>
                  )}
                </Stack>

                {!modeReady ? (
                  <Alert severity="warning">Publishing mode must be verified before connecting an account.</Alert>
                ) : !status?.configured ? (
                  <Alert severity="warning">
                    {!debugMode ? (
                      'SoundCloud is not configured for publishing yet.'
                    ) : simulation ? (
                      'The staging simulation is not configured yet.'
                    ) : (
                      <>
                        Functions still need <code>SOUNDCLOUD_CLIENT_ID</code> and <code>SOUNDCLOUD_CLIENT_SECRET</code>{' '}
                        configured before this flow can run.
                      </>
                    )}
                  </Alert>
                ) : null}
              </Stack>
            </CardContent>
          </Card>
        )}

        {canRunScripts ? (
          <Card variant="outlined">
            <CardContent>
              <Stack spacing={2.5}>
                <Box>
                  <Typography variant="h6" fontWeight={700}>
                    Scripts
                  </Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                    Temporary one-off maintenance actions. These are restricted to a single designated admin account.
                  </Typography>
                </Box>

                <Divider />

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  justifyContent="space-between"
                  alignItems={{ xs: 'flex-start', sm: 'center' }}
                  spacing={1.5}
                >
                  <Box>
                    <Typography variant="subtitle1" fontWeight={700}>
                      Backfill Holy Week Lists
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                      Tag the Pascha year lists under the configured Subsplash parent and tag the fixed Holy Week day
                      lists so the uploader can target them directly.
                    </Typography>
                  </Box>
                  <Button variant="contained" onClick={runBackfillHolyWeekLists} disabled={isRunningHolyWeekBackfill}>
                    {isRunningHolyWeekBackfill ? 'Backfilling…' : 'Backfill Holy Week Lists'}
                  </Button>
                </Stack>

                {holyWeekBackfillResult ? (
                  <Card variant="outlined" sx={{ bgcolor: 'background.default' }}>
                    <CardContent>
                      <Stack spacing={2}>
                        <Box>
                          <Typography variant="subtitle1" fontWeight={700}>
                            Last Holy Week Backfill
                          </Typography>
                          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                            Summary for the most recent Holy Week list sync run.
                          </Typography>
                        </Box>

                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} flexWrap="wrap" useFlexGap>
                          <Chip label={`${holyWeekBackfillResult.totalYearRows} source year rows`} />
                          <Chip color="success" label={`${holyWeekBackfillResult.createdYearLists} created`} />
                          <Chip color="success" label={`${holyWeekBackfillResult.updatedYearLists} updated`} />
                          <Chip label={`${holyWeekBackfillResult.skippedYearLists} unchanged`} />
                          <Chip label={`${holyWeekBackfillResult.taggedDayLists} day lists tagged`} />
                          <Chip
                            color={holyWeekBackfillResult.duplicateYears.length > 0 ? 'warning' : 'default'}
                            label={`${holyWeekBackfillResult.duplicateYears.length} duplicate years`}
                          />
                          <Chip
                            color={holyWeekBackfillResult.invalidTitles.length > 0 ? 'warning' : 'default'}
                            label={`${holyWeekBackfillResult.invalidTitles.length} invalid titles`}
                          />
                        </Stack>

                        {holyWeekBackfillResult.duplicateYears.length > 0 ? (
                          <Alert severity="warning">
                            <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>
                              Duplicate Pascha years detected
                            </Typography>
                            <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                              {holyWeekBackfillResult.duplicateYears.map((entry) => (
                                <Box component="li" key={entry.year}>
                                  <Typography variant="body2">
                                    {entry.year}: {entry.listIds.join(', ')}
                                  </Typography>
                                </Box>
                              ))}
                            </Box>
                          </Alert>
                        ) : null}

                        {holyWeekBackfillResult.invalidTitles.length > 0 ? (
                          <Alert severity="warning">
                            <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>
                              Invalid Pascha titles skipped
                            </Typography>
                            <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                              {holyWeekBackfillResult.invalidTitles.map((entry) => (
                                <Box component="li" key={entry.listId}>
                                  <Typography variant="body2">
                                    {entry.title || '(empty title)'} ({entry.listId})
                                  </Typography>
                                </Box>
                              ))}
                            </Box>
                          </Alert>
                        ) : null}
                      </Stack>
                    </CardContent>
                  </Card>
                ) : null}

                <Divider />

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  justifyContent="space-between"
                  alignItems={{ xs: 'flex-start', sm: 'center' }}
                  spacing={1.5}
                >
                  <Box>
                    <Typography variant="subtitle1" fontWeight={700}>
                      Update All Speaker Tags
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                      Sync every Subsplash speaker tag square icon with the current Firebase speaker square image.
                    </Typography>
                  </Box>
                  <Button variant="contained" onClick={runUpdateAllSpeakerTags} disabled={isRunningSpeakerTagUpdate}>
                    {isRunningSpeakerTagUpdate ? 'Updating…' : 'Update All Speaker Tags'}
                  </Button>
                </Stack>

                {speakerTagUpdateResult ? (
                  <Card variant="outlined" sx={{ bgcolor: 'background.default' }}>
                    <CardContent>
                      <Stack spacing={2}>
                        <Box>
                          <Typography variant="subtitle1" fontWeight={700}>
                            Last Run Summary
                          </Typography>
                          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                            Clear result summary for the most recent speaker-tag sync run.
                          </Typography>
                        </Box>

                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} flexWrap="wrap" useFlexGap>
                          <Chip color="success" label={`${speakerTagUpdateResult.updatedCount} updated`} />
                          <Chip label={`${speakerTagUpdateResult.totalSpeakers} total speakers`} />
                          <Chip label={`${speakerTagUpdateResult.skippedNoTagCount} skipped: no tag`} />
                          <Chip
                            label={`${speakerTagUpdateResult.skippedNoSquareImageCount} skipped: no square image`}
                          />
                          <Chip label={`${speakerTagUpdateResult.skippedNoNameCount} skipped: no name`} />
                          <Chip
                            color={speakerTagUpdateResult.failedCount > 0 ? 'error' : 'default'}
                            label={`${speakerTagUpdateResult.failedCount} failed`}
                          />
                          {speakerTagUpdateResult.abortedDueToRateLimit ? (
                            <Chip
                              color="warning"
                              label={
                                speakerTagUpdateResult.retryAfterMs
                                  ? `rate limited, retry after ~${Math.ceil(
                                      speakerTagUpdateResult.retryAfterMs / 1000
                                    )}s`
                                  : 'rate limited'
                              }
                            />
                          ) : null}
                        </Stack>

                        {speakerTagUpdateResult.failedSpeakers.length > 0 ? (
                          <Alert severity="warning">
                            <Typography variant="subtitle2" fontWeight={700} sx={{ mb: 1 }}>
                              Failed speaker tag updates
                            </Typography>
                            <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
                              {speakerTagUpdateResult.failedSpeakers.map((failedSpeaker) => (
                                <Box component="li" key={failedSpeaker.speakerId} sx={{ mb: 0.5 }}>
                                  <Typography variant="body2">
                                    {failedSpeaker.name} ({failedSpeaker.speakerId}): {failedSpeaker.error}
                                  </Typography>
                                </Box>
                              ))}
                            </Box>
                          </Alert>
                        ) : (
                          <Alert severity="success">No speaker tag updates failed in the last run.</Alert>
                        )}
                      </Stack>
                    </CardContent>
                  </Card>
                ) : null}

                <Divider />

                <Stack
                  direction={{ xs: 'column', sm: 'row' }}
                  justifyContent="space-between"
                  alignItems={{ xs: 'flex-start', sm: 'center' }}
                  spacing={1.5}
                >
                  <Box>
                    <Typography variant="subtitle1" fontWeight={700}>
                      Backfill Sermon Subsplash Status
                    </Typography>
                    <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                      Recompute <code>status.subsplash</code> as uploaded only when uploaded-list count equals
                      total-list count and total-list count is greater than zero.
                    </Typography>
                  </Box>
                  <Button
                    variant="contained"
                    onClick={runBackfillSermonSubsplashStatus}
                    disabled={isRunningSubsplashStatusBackfill}
                  >
                    {isRunningSubsplashStatusBackfill ? 'Backfilling…' : 'Backfill Subsplash Status'}
                  </Button>
                </Stack>

                {subsplashStatusBackfillResult ? (
                  <Card variant="outlined" sx={{ bgcolor: 'background.default' }}>
                    <CardContent>
                      <Stack spacing={2}>
                        <Box>
                          <Typography variant="subtitle1" fontWeight={700}>
                            Last Backfill Summary
                          </Typography>
                          <Typography variant="body2" color="text.secondary" sx={{ mt: 0.5 }}>
                            Summary for the most recent sermon Subsplash status reconciliation run.
                          </Typography>
                        </Box>

                        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1} flexWrap="wrap" useFlexGap>
                          <Chip color="success" label={`${subsplashStatusBackfillResult.updatedCount} updated`} />
                          <Chip label={`${subsplashStatusBackfillResult.alreadyCorrectCount} already correct`} />
                          <Chip label={`${subsplashStatusBackfillResult.totalSermons} total sermons`} />
                        </Stack>

                        <Typography variant="body2" color="text.secondary">
                          Sample updated sermon IDs:{' '}
                          {subsplashStatusBackfillResult.processedSermonIds.length > 0
                            ? subsplashStatusBackfillResult.processedSermonIds.join(', ')
                            : 'None'}
                        </Typography>
                      </Stack>
                    </CardContent>
                  </Card>
                ) : null}
              </Stack>
            </CardContent>
          </Card>
        ) : null}
      </Stack>
    </Box>
  );
};

AdvancedAdminPage.PageLayout = AppLayout;

export default AdvancedAdminPage;
