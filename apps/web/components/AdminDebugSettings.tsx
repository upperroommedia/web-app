import Alert from '@mui/material/Alert';
import Card from '@mui/material/Card';
import CardContent from '@mui/material/CardContent';
import FormControlLabel from '@mui/material/FormControlLabel';
import Stack from '@mui/material/Stack';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import { useAdminDebug } from '../context/user/AdminDebugContext';

export default function AdminDebugSettings() {
  const { enabled, loading, saving, error, save } = useAdminDebug();
  return (
    <Card variant="outlined">
      <CardContent>
        <Stack spacing={1.5}>
          <Typography variant="h6" component="h2" fontWeight={700}>
            Admin settings
          </Typography>
          <FormControlLabel
            sx={{ alignSelf: 'flex-start' }}
            control={
              <Switch
                checked={enabled}
                disabled={loading || saving}
                onChange={(_, checked) => save(checked)}
                slotProps={{ input: { role: 'switch', 'aria-describedby': 'admin-debug-description' } }}
              />
            }
            label="Debug mode"
          />
          <Typography id="admin-debug-description" variant="body2" color="text.secondary">
            Show Activity, publishing diagnostics and repair tools for your account only.
          </Typography>
          {(loading || saving) && (
            <Typography variant="body2" role="status">
              {saving ? 'Saving…' : 'Loading settings…'}
            </Typography>
          )}
          {error && <Alert severity="warning">{error}</Alert>}
        </Stack>
      </CardContent>
    </Card>
  );
}
