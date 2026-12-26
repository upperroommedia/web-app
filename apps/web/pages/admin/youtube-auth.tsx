import Head from 'next/head';
import { useCallback, useEffect, useState } from 'react';
import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
import Typography from '@mui/material/Typography';
import AppLayout from '../../layout/AppLayout';
import useAuth from '../../context/user/UserContext';
import { getYouTubeAdminToken } from '../../utils/youtubeAdminToken';

type Status = {
  ready: boolean;
  busy: boolean;
  checkedAt: string | null;
  outstanding: number | null;
  source?: 'temporal';
  paused?: boolean;
};

const YouTubeAuthPage = () => {
  const { user } = useAuth();
  const [status, setStatus] = useState<Status>();
  const [error, setError] = useState(false);
  const [checking, setChecking] = useState(false);
  const isAdmin = user?.isAdmin() ?? false;
  const refresh = useCallback(async () => {
    if (!user || !isAdmin) return;
    setChecking(true);
    try {
      const response = await fetch('/api/admin/youtube-auth', {
        headers: { Authorization: `Bearer ${await getYouTubeAdminToken(user.uid)}` },
        cache: 'no-store',
      });
      if (!response.ok) throw new Error();
      setStatus(await response.json());
      setError(false);
    } catch {
      setError(true);
    } finally {
      setChecking(false);
    }
  }, [isAdmin, user]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 60_000);
    return () => clearInterval(timer);
  }, [refresh]);
  if (!isAdmin) return <Alert severity="warning">Sign in as an administrator to check audio processing.</Alert>;
  return (
    <Stack spacing={3} sx={{ maxWidth: 680, mx: 'auto', p: 3 }}>
      <Head>
        <title>YouTube processing</title>
      </Head>
      <Typography variant="h4" component="h1">
        YouTube processing
      </Typography>
      {error ? (
        <Alert severity="error">Could not load the current status.</Alert>
      ) : (
        status && (
          <>
            <Alert severity={status.ready ? 'success' : 'warning'}>
              {status.paused
                ? 'Staging media admission is paused or the Moses release is not active.'
                : status.busy
                ? 'MosesTheStrong is downloading audio.'
                : status.ready
                ? 'MosesTheStrong is ready.'
                : 'MosesTheStrong is unavailable or its download check has failed.'}
            </Alert>
            {status.source === 'temporal' ? (
              <Button href="/admin/activity">View Temporal jobs in Activity</Button>
            ) : (
              <Typography>Outstanding YouTube requests: {status.outstanding}</Typography>
            )}
            {status.checkedAt && (
              <Typography>
                {status.source === 'temporal' ? 'Last renderer check' : 'Last download check'}{' '}
                {new Date(status.checkedAt).toLocaleString()}
              </Typography>
            )}
          </>
        )
      )}
      {status && !status.paused && (
        <Typography>
          Queued uploads wait for MosesTheStrong to come online. Recovery checks run every five minutes.
        </Typography>
      )}
      <Button variant="outlined" disabled={checking} onClick={refresh}>
        {checking ? 'Checking…' : 'Refresh status'}
      </Button>
    </Stack>
  );
};
YouTubeAuthPage.PageLayout = AppLayout;
export default YouTubeAuthPage;
