import Alert from '@mui/material/Alert';
import Button from '@mui/material/Button';
import { useProviderEnvironment } from '../context/provider/ProviderEnvironmentContext';
export default function ProviderSimulationBanner() {
  const { status, loading, error, refresh } = useProviderEnvironment(true);
  if (loading) return null;
  if (error || !status || status.mode === 'blocked')
    return (
      <Alert
        severity="warning"
        sx={{ mb: 2 }}
        action={
          <Button color="inherit" onClick={refresh}>
            Check again
          </Button>
        }
      >
        Publishing mode could not be verified. Publishing is paused.
        {status?.mode === 'blocked' && status.reason === 'catalog-not-ready'
          ? ' The staging test catalog is not ready.'
          : ''}
      </Alert>
    );
  if (status.mode === 'live') return null;
  return (
    <Alert
      severity="info"
      sx={{
        mb: { xs: 1, sm: 2 },
        px: { xs: 1.25, sm: 2 },
        py: { xs: 0.25, sm: 0.75 },
        color: 'text.primary',
        '& .MuiAlert-message': { fontSize: { xs: '0.8125rem', sm: '0.875rem' }, lineHeight: 1.4 },
        '& .MuiAlert-icon': { mr: { xs: 1, sm: 1.5 } },
      }}
    >
      Subsplash and SoundCloud changes are simulated. Uploads and audio processing still use staging services.
    </Alert>
  );
}
