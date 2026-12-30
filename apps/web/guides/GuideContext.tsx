import { createContext, useContext } from 'react';
import AutoStoriesOutlined from '@mui/icons-material/AutoStoriesOutlined';
import CloseRounded from '@mui/icons-material/CloseRounded';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import { artFor } from './art';
import type { Guide } from './catalog';

export type Invitation = { welcome: boolean; guide: Guide; version: number };
export type LibraryTab = 'guides' | 'updates';
interface GuideActions {
  screen?: string;
  showMenu?: boolean;
  invite?: Invitation;
  dismiss: () => void;
  browse: (tab: LibraryTab) => void;
  start: (guide: Guide) => void;
}
export const GuideContext = createContext<GuideActions>({
  dismiss: () => {},
  browse: () => {},
  start: () => {},
});

export function GuideButton({ onOpen }: { onOpen?: () => void }) {
  const { invite, browse } = useContext(GuideContext);
  return (
    <Button
      color="inherit"
      startIcon={<AutoStoriesOutlined />}
      onClick={() => {
        onOpen?.();
        browse('guides');
      }}
      sx={{
        minHeight: 44,
        textTransform: 'none',
        px: 1.5,
        gap: 0.5,
        fontSize: '0.85rem',
        justifyContent: 'flex-start',
        fontWeight: 550,
      }}
    >
      Guides &amp; updates
      {invite && (
        <Box component="span" sx={{ bgcolor: 'primary.main', borderRadius: '50%', width: 7, height: 7, ml: 0.5 }} />
      )}
    </Button>
  );
}

export function GuideInvitation() {
  const { invite, dismiss, start, browse } = useContext(GuideContext);
  if (!invite) return null;
  const { guide, welcome } = invite;
  return (
    <Box
      component="section"
      aria-label={welcome ? 'Welcome tour' : 'New features'}
      sx={(theme) => ({
        position: 'relative',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        gap: { xs: 1.25, sm: 2 },
        maxWidth: 940,
        mx: 'auto',
        mb: 2.5,
        p: { xs: 1.75, sm: 2 },
        pr: { xs: 1.75, sm: 6 },
        border: '1px solid',
        borderColor: theme.palette.mode === 'dark' ? '#64422d' : '#ffdab6',
        borderRadius: '16px',
        bgcolor: theme.palette.mode === 'dark' ? '#29201c' : '#fff8ef',
      })}
    >
      <Box
        component="img"
        src={artFor(welcome ? guide.steps[0].picture : 'received')}
        alt=""
        sx={{ width: { xs: 54, sm: 84 }, alignSelf: { xs: 'flex-start', sm: 'center' } }}
      />
      <Box sx={{ flex: '1 1 168px', minWidth: 0, pr: { xs: 2.5, sm: 0 } }}>
        <Typography
          sx={{
            fontSize: 12,
            mb: 0.35,
            fontWeight: 700,
            color: (theme) => (theme.palette.mode === 'dark' ? '#ffb475' : '#9b450a'),
          }}
        >
          {welcome ? 'Welcome to Upper Room' : 'What’s new'}
        </Typography>
        <Typography
          component="h2"
          sx={{ fontSize: { xs: 17, sm: 19 }, lineHeight: 1.22, letterSpacing: '-0.4px', fontWeight: 720 }}
        >
          {guide.title}
        </Typography>
        <Typography color="text.secondary" sx={{ fontSize: 13.5, mt: 0.6, lineHeight: 1.45 }}>
          {guide.summary}
        </Typography>
      </Box>
      <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center', flexWrap: 'wrap' }}>
        <Button
          variant="contained"
          size="small"
          disableElevation
          onClick={() => start(guide)}
          sx={{ minHeight: 40, px: 1.75, fontSize: 13, fontWeight: 650 }}
        >
          {welcome ? 'Take a tour' : 'Show me'}
        </Button>
        <Button color="inherit" size="small" sx={{ minHeight: 40, fontSize: 13 }} onClick={() => browse('updates')}>
          Read updates
        </Button>
      </Box>
      <IconButton
        aria-label="Dismiss invitation"
        onClick={dismiss}
        sx={{ position: 'absolute', top: 3, right: 3, height: 40, width: 40 }}
      >
        <CloseRounded fontSize="small" />
      </IconButton>
    </Box>
  );
}
