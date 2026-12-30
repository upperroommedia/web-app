import { memo, useEffect, useId, useState } from 'react';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import IconButton from '@mui/material/IconButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import Menu from '@mui/material/Menu';
import MenuItem from '@mui/material/MenuItem';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import MoreHorizIcon from '@mui/icons-material/MoreHoriz';
import EditOutlinedIcon from '@mui/icons-material/EditOutlined';
import DeleteOutlineIcon from '@mui/icons-material/DeleteOutline';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import ScheduleIcon from '@mui/icons-material/Schedule';
import Link from '../routing/Link';
import type { Series } from '../types/Series';
import type { DirectoryUser } from '../types/User';
import SeriesCover from './SeriesCover';
import UserAvatar from './UserAvatar';

const coverSizes =
  '(min-width: 1264px) 386px, (min-width: 960px) calc((100vw - 104px) / 3), (min-width: 600px) calc((100vw - 64px) / 2), calc(100vw - 32px)';
interface SeriesCardProps {
  series: Series;
  owner?: DirectoryUser;
  disableButtons: boolean;
  deletionPending: boolean;
  onEdit: (series: Series) => void;
  onDelete: (series: Series) => void;
}

const SeriesCard = memo(function SeriesCard({
  series,
  owner,
  disableButtons,
  deletionPending,
  onEdit,
  onDelete,
}: SeriesCardProps) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const titleId = useId();
  const menuId = useId();
  const published = Boolean(series.subsplashId);
  const ownerName =
    owner && (`${owner.firstName ?? ''} ${owner.lastName ?? ''}`.trim() || owner.displayName || owner.email);
  const count = series.itemCount || 0;
  const close = () => setAnchor(null);
  useEffect(() => {
    if (disableButtons) setAnchor(null);
  }, [disableButtons]);
  return (
    <Card
      component="article"
      aria-labelledby={titleId}
      sx={(theme) => ({
        display: 'flex',
        flexDirection: 'column',
        position: 'relative',
        borderRadius: '14px',
        minWidth: 0,
        transition: theme.transitions.create(['border-color', 'box-shadow'], { duration: 160 }),
        '@media (hover: hover)': {
          '&:hover': {
            borderColor: alpha(theme.palette.primary.main, 0.5),
            boxShadow: '0 6px 18px ' + alpha('#000', theme.palette.mode === 'dark' ? 0.24 : 0.09),
          },
        },
        '&:has(a:focus-visible)': { outline: '3px solid', outlineColor: 'primary.main', outlineOffset: 2 },
        '@media (prefers-reduced-motion: reduce)': { transition: 'none' },
      })}
    >
      <SeriesCover series={series} sizes={coverSizes} />
      <Box sx={{ px: 2, pt: 1.6, pb: 1.8, display: 'flex', flexDirection: 'column', flex: 1, gap: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
          <Box
            component={Link}
            title={series.name}
            href={'/admin/series/' + series.id}
            sx={{
              minWidth: 0,
              flex: 1,
              color: 'inherit',
              textDecoration: 'none',
              '&::after': { content: '""', position: 'absolute', inset: 0 },
            }}
          >
            <Typography
              component="h2"
              id={titleId}
              dir="auto"
              sx={{
                fontWeight: 700,
                fontSize: { xs: '1rem', md: '1.0625rem' },
                letterSpacing: '-.015em',
                lineHeight: 1.35,
                display: '-webkit-box',
                WebkitBoxOrient: 'vertical',
                WebkitLineClamp: { xs: 3, sm: 2 },
                overflow: 'hidden',
                overflowWrap: 'anywhere',
              }}
            >
              {series.name}
            </Typography>
          </Box>
          <IconButton
            aria-label={'Actions for ' + series.name}
            aria-haspopup="menu"
            aria-expanded={Boolean(anchor) && !disableButtons}
            aria-controls={anchor && !disableButtons ? menuId : undefined}
            disabled={disableButtons}
            onClick={(event) => setAnchor(event.currentTarget)}
            sx={{
              flexShrink: 0,
              mt: '-10px',
              mb: '-10px',
              mr: '-9px',
              width: 44,
              height: 44,
              color: 'text.secondary',
              '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' },
            }}
          >
            <MoreHorizIcon />
          </IconButton>
        </Box>
        <Box
          sx={{ mt: 'auto', display: 'flex', alignItems: 'center', gap: 1.25, color: 'text.secondary', minWidth: 0 }}
        >
          <Box
            component="span"
            role={deletionPending ? 'status' : undefined}
            sx={(theme) => {
              const live = published && !deletionPending;
              const dark = theme.palette.mode === 'dark';
              return {
                display: 'inline-flex',
                alignItems: 'center',
                gap: 0.5,
                fontSize: '0.75rem',
                lineHeight: 1.5,
                fontWeight: 600,
                whiteSpace: 'nowrap',
                color: live ? (dark ? '#86efac' : '#166534') : dark ? '#fcd497' : '#92400e',
                backgroundColor: alpha(
                  live ? theme.palette.success.main : theme.palette.warning.main,
                  dark ? 0.12 : 0.14
                ),
                borderRadius: 999,
                px: 1,
                py: '3px',
              };
            }}
          >
            {deletionPending ? (
              <ScheduleIcon sx={{ fontSize: 15 }} />
            ) : published ? (
              <CheckCircleIcon sx={{ fontSize: 15 }} />
            ) : (
              <Box
                component="span"
                sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: 'currentColor', mx: '2px' }}
              />
            )}
            {deletionPending ? 'Deletion pending' : published ? 'Published' : 'Draft'}
          </Box>
          <Typography variant="body2" sx={{ fontSize: '0.8125rem', whiteSpace: 'nowrap' }}>
            {count === 1 ? '1 sermon' : count + ' sermons'}
          </Typography>
          {owner && ownerName && (
            <Box
              title={'Created by ' + ownerName}
              sx={{ display: 'flex', gap: 0.7, ml: 'auto', alignItems: 'center', minWidth: 0, overflow: 'hidden' }}
            >
              <UserAvatar user={owner} fallbackLabel={ownerName} sx={{ width: 22, height: 22 }} />
              <Typography variant="body2" noWrap dir="auto" sx={{ fontSize: '0.8125rem' }}>
                {ownerName}
              </Typography>
            </Box>
          )}
        </Box>
      </Box>
      {anchor && (
        <Menu
          id={menuId}
          anchorEl={anchor}
          open={!disableButtons}
          onClose={close}
          anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
          transformOrigin={{ vertical: 'top', horizontal: 'right' }}
          slotProps={{
            paper: { sx: { minWidth: 172, borderRadius: '12px' } },
            list: { 'aria-label': 'Actions for ' + series.name },
          }}
        >
          <MenuItem
            disabled={disableButtons}
            onClick={() => {
              close();
              onEdit(series);
            }}
          >
            <ListItemIcon>
              <EditOutlinedIcon fontSize="small" />
            </ListItemIcon>
            Edit series
          </MenuItem>
          <MenuItem
            disabled={disableButtons}
            onClick={() => {
              close();
              onDelete(series);
            }}
            sx={{ color: 'error.main' }}
          >
            <ListItemIcon sx={{ color: 'inherit' }}>
              <DeleteOutlineIcon fontSize="small" />
            </ListItemIcon>
            Delete series
          </MenuItem>
        </Menu>
      )}
    </Card>
  );
});
export default SeriesCard;
