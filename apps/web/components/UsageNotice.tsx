import { useSyncExternalStore } from 'react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import FormControlLabel from '@mui/material/FormControlLabel';
import Paper from '@mui/material/Paper';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import {
  asksFirst,
  chooseUsage,
  subscribeToUsageChoice,
  usageAllowed,
  usageChoice,
  usageMeasured,
} from '../utils/usage';

const about =
  'Google Analytics counts the pages and buttons people use, with their device type and rough location. It gets no sermon details, names, emails or searches.';

/** Tells people about usage measurement. Where consent is needed, nothing is measured until they allow it. */
export function UsageNotice() {
  const chosen = useSyncExternalStore(subscribeToUsageChoice, usageChoice);
  if (!usageMeasured() || chosen) return null;
  const ask = asksFirst();
  return (
    <Paper
      component="section"
      aria-label="Usage measurement"
      elevation={8}
      sx={{
        position: 'fixed',
        zIndex: 'snackbar',
        left: { xs: 12, sm: 'auto' },
        right: { xs: 12, sm: 24 },
        bottom: 'calc(16px + env(safe-area-inset-bottom, 0px))',
        maxWidth: { sm: 400 },
        p: 2,
        borderRadius: 3,
      }}
    >
      <Typography component="h2" sx={{ fontSize: 16, fontWeight: 700, mb: 0.5 }}>
        {ask ? 'Can we measure how the uploader is used?' : 'Helping us improve the uploader'}
      </Typography>
      <Typography variant="body2" color="text.secondary">
        {about} You can change this on your Profile page.
      </Typography>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1.5 }}>
        <Button variant="outlined" color="inherit" onClick={() => chooseUsage('no')} sx={{ minHeight: 40 }}>
          {ask ? 'No thanks' : 'Turn off'}
        </Button>
        <Button variant="outlined" color="inherit" onClick={() => chooseUsage('yes')} sx={{ minHeight: 40 }}>
          {ask ? 'Allow' : 'OK'}
        </Button>
      </Box>
    </Paper>
  );
}

export function UsageSetting() {
  const allowed = useSyncExternalStore(subscribeToUsageChoice, usageAllowed);
  if (!usageMeasured()) return null;
  return (
    <Box sx={{ maxWidth: 420, px: 2, textAlign: 'center' }}>
      <FormControlLabel
        label="Share how I use the uploader"
        control={<Switch checked={allowed} onChange={(_, checked) => chooseUsage(checked ? 'yes' : 'no')} />}
      />
      <Typography variant="body2" color="text.secondary">
        {about} This applies to this device.
      </Typography>
    </Box>
  );
}
