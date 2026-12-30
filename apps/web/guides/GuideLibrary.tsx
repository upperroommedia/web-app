import ArrowForwardRounded from '@mui/icons-material/ArrowForwardRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import ButtonBase from '@mui/material/ButtonBase';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import IconButton from '@mui/material/IconButton';
import Tab from '@mui/material/Tab';
import Tabs from '@mui/material/Tabs';
import Typography from '@mui/material/Typography';
import { guidesFor, releasesFor, roleNames, type Guide, type Role } from './catalog';
import type { LibraryTab } from './GuideContext';
import { artFor } from './art';

interface Props {
  role: Role;
  preview?: Role;
  onPreview?: (value?: Role) => void;
  tab: LibraryTab;
  onTab: (tab: LibraryTab) => void;
  onStart: (guide: Guide) => void;
  onClose: () => void;
}

export default function GuideLibrary({ role, preview, onPreview, tab, onTab, onStart, onClose }: Props) {
  const audience = preview ?? role;
  return (
    <Dialog
      open
      onClose={onClose}
      maxWidth="sm"
      fullWidth
      aria-labelledby="guide-library-title"
      slotProps={{
        paper: { sx: { borderRadius: '20px', m: 1.5, width: 'calc(100% - 24px)', maxHeight: 'calc(100dvh - 32px)' } },
      }}
    >
      <DialogTitle
        id="guide-library-title"
        sx={{ fontWeight: 750, fontSize: 23, letterSpacing: '-0.65px', pb: 0.5, pr: 6 }}
      >
        Guides &amp; updates
      </DialogTitle>
      <IconButton
        aria-label="Close guides"
        onClick={onClose}
        sx={{ position: 'absolute', top: 10, right: 12, minWidth: 44, minHeight: 44 }}
      >
        <CloseRounded />
      </IconButton>
      {onPreview && (
        <Box sx={{ mx: 3, my: 1, display: 'flex', gap: 1, alignItems: 'center', flexWrap: 'wrap', fontSize: 13 }}>
          <Box component="label" htmlFor="guide-preview-role" sx={{ fontWeight: 650 }}>
            Preview as
          </Box>
          <Box
            component="select"
            id="guide-preview-role"
            value={preview ?? ''}
            onChange={(event) => onPreview((event.target.value || undefined) as Role | undefined)}
            sx={{
              font: 'inherit',
              color: 'text.primary',
              backgroundColor: 'background.paper',
              border: '1px solid',
              borderColor: 'divider',
              p: 1,
              borderRadius: '8px',
            }}
          >
            <option value="">My view</option>
            {Object.entries(roleNames).map(([key, title]) => (
              <option key={key} value={key}>
                {title}
              </option>
            ))}
          </Box>
          {preview && (
            <Typography variant="caption" color="text.secondary">
              Preview only. Your role and progress stay the same.
            </Typography>
          )}
        </Box>
      )}
      <Tabs
        value={tab}
        onChange={(_, value: LibraryTab) => onTab(value)}
        aria-label="Guide sections"
        textColor="inherit"
        sx={{
          px: 2,
          borderBottom: 1,
          borderColor: 'divider',
          '& .MuiTab-root': { textTransform: 'none', fontWeight: 650, px: 1.5, fontSize: 14 },
        }}
      >
        <Tab value="guides" id="walkthrough-tab" aria-controls="guide-list" label="Walkthroughs" />
        <Tab value="updates" id="updates-tab" aria-controls="updates-list" label="What’s new" />
      </Tabs>
      <DialogContent sx={{ p: { xs: 1.75, sm: 3 }, pt: { xs: 1.5, sm: 2.25 } }}>
        {tab === 'guides' ? (
          <Box role="tabpanel" id="guide-list" aria-labelledby="walkthrough-tab">
            <Typography sx={{ fontSize: 14, mb: 1.75 }} color="text.secondary">
              Explore at your own pace. You can stop and replay any walkthrough.
            </Typography>
            {guidesFor(audience).map((guide, index) => (
              <ButtonBase
                key={guide.id}
                onClick={() => onStart(guide)}
                sx={(theme) => ({
                  width: '100%',
                  display: 'flex',
                  textAlign: 'left',
                  justifyContent: 'flex-start',
                  gap: { xs: 1, sm: 2 },
                  p: { xs: 1.25, sm: 1.75 },
                  my: 1,
                  border: 1,
                  borderColor: 'divider',
                  borderRadius: '14px',
                  bgcolor: index === 0 ? (theme.palette.mode === 'dark' ? '#2c241e' : '#fff8ef') : 'background.paper',
                  '&:hover': { borderColor: 'primary.main' },
                  '&.Mui-focusVisible': { outline: '3px solid #3b82f6', outlineOffset: 1 },
                })}
              >
                <Box
                  component="img"
                  alt=""
                  src={artFor(
                    guide.id === 'publish' ? 'publish' : guide.id === 'upload' ? 'audio' : guide.steps[0].picture
                  )}
                  sx={{ width: { xs: 48, sm: 72 } }}
                />
                <Box component="span" sx={{ flex: 1 }}>
                  <Typography
                    component="span"
                    display="block"
                    fontWeight={700}
                    sx={{ fontSize: { xs: 15, sm: 16 }, letterSpacing: '-0.3px', lineHeight: 1.35 }}
                  >
                    {guide.title}
                  </Typography>
                  <Typography
                    component="span"
                    color="text.secondary"
                    sx={{ fontSize: 13.5, lineHeight: 1.45, display: 'block', my: 0.5 }}
                  >
                    {guide.summary}
                  </Typography>
                  <Typography component="span" color="text.secondary" sx={{ fontSize: 12, fontWeight: 650 }}>
                    {guide.steps.length} steps
                  </Typography>
                </Box>
                <ArrowForwardRounded fontSize="small" sx={{ color: 'text.secondary' }} />
              </ButtonBase>
            ))}
          </Box>
        ) : (
          <Box role="tabpanel" id="updates-list" aria-labelledby="updates-tab">
            {releasesFor(audience).map((release, index) => (
              <Box
                component="article"
                key={release.version}
                sx={{ '& + &': { mt: 3, pt: 2.5, borderTop: 1, borderColor: 'divider' } }}
              >
                <Typography sx={{ fontSize: 12, fontWeight: 680, mb: 0.5, color: 'text.secondary' }}>
                  {index === 0 ? 'Latest update' : 'Earlier update'}
                </Typography>
                <Typography component="h3" sx={{ fontSize: 19, fontWeight: 740, letterSpacing: '-0.45px' }}>
                  {release.title}
                </Typography>
                <Box component="ul" sx={{ pl: 2.5, my: 1.5, '& li::marker': { color: 'primary.main' } }}>
                  {release.notes.map((note) => (
                    <Typography
                      component="li"
                      key={note}
                      color="text.secondary"
                      sx={{ fontSize: 14.5, lineHeight: 1.55, mb: 1.3 }}
                    >
                      {note}
                    </Typography>
                  ))}
                </Box>
                <Button
                  variant="contained"
                  endIcon={<ArrowForwardRounded />}
                  disableElevation
                  onClick={() => onStart(release.tour)}
                >
                  Walk me through it
                </Button>
              </Box>
            ))}
          </Box>
        )}
      </DialogContent>
    </Dialog>
  );
}
