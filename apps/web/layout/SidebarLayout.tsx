import { GuideButton, GuideContext } from '../guides/GuideContext';
import { useAdminDebug } from '../context/user/AdminDebugContext';
/**
 * SidebarLayout - Modern sidebar navigation
 * - Desktop: Fixed 260px sidebar on the left
 * - Mobile: Hamburger menu with slide-out drawer
 * - Role-based navigation (Publishers vs Admins)
 * - Light/Dark mode toggle
 */
import { useState, useContext, ReactNode, useCallback, useEffect, memo } from 'react';
import { colors } from '../styles/theme';
import { useRouter } from '../routing/useRouter';
import Link from '../routing/Link';
import Image from '../components/Image';
import Box from '@mui/material/Box';
import Drawer from '@mui/material/Drawer';
import AppBar from '@mui/material/AppBar';
import Toolbar from '@mui/material/Toolbar';
import List from '@mui/material/List';
import ListItem from '@mui/material/ListItem';
import ListItemButton from '@mui/material/ListItemButton';
import ListItemIcon from '@mui/material/ListItemIcon';
import ListItemText from '@mui/material/ListItemText';
import Typography from '@mui/material/Typography';
import Divider from '@mui/material/Divider';
import IconButton from '@mui/material/IconButton';
import Avatar from '@mui/material/Avatar';
import useMediaQuery from '@mui/material/useMediaQuery';
import { useTheme as useMuiTheme, alpha } from '@mui/material/styles';
import Tooltip from '@mui/material/Tooltip';
import Badge from '@mui/material/Badge';
import { useTheme } from 'next-themes';

// Icons
import MenuIcon from '@mui/icons-material/Menu';
import MicIcon from '@mui/icons-material/Mic';
import PeopleIcon from '@mui/icons-material/People';
import RecordVoiceOverIcon from '@mui/icons-material/RecordVoiceOver';
import PlaylistPlayIcon from '@mui/icons-material/PlaylistPlay';
import LocalOfferIcon from '@mui/icons-material/LocalOffer';
import CollectionsIcon from '@mui/icons-material/Collections';
import SettingsSuggestIcon from '@mui/icons-material/SettingsSuggest';
import LogoutIcon from '@mui/icons-material/Logout';
import CloudUploadIcon from '@mui/icons-material/CloudUpload';
import DarkModeIcon from '@mui/icons-material/DarkMode';
import LightModeIcon from '@mui/icons-material/LightMode';
import HistoryIcon from '@mui/icons-material/History';

import useAuth from '../context/user/UserContext';
import UserAvatar from '../components/UserAvatar';
import { useVisibleJobs } from '../hooks/useDurableJobs';
import { useHydratedTheme } from '../hooks/useHydratedTheme';

const DRAWER_WIDTH = 260;

interface NavItem {
  label: string;
  path: string;
  icon: ReactNode;
  requiresPublish?: boolean;
}

// Navigation items for publishers/uploaders
const publisherNavItems: NavItem[] = [
  { label: 'Sermons', path: '/admin/sermons', icon: <MicIcon /> },
  { label: 'Series', path: '/admin/series', requiresPublish: true, icon: <CollectionsIcon /> },
];

// Additional navigation items for admins only
function ActivityBadge() {
  const activity = useVisibleJobs(true);
  const activeCount =
    activity.stale || activity.error ? undefined : activity.jobs.length >= 100 ? '100+' : activity.jobs.length;

  return (
    <Badge badgeContent={activeCount} color="primary">
      <HistoryIcon />
    </Badge>
  );
}

const adminOnlyNavItems: NavItem[] = [
  { label: 'Activity', path: '/admin/activity', icon: <ActivityBadge /> },
  { label: 'Users', path: '/admin/users', icon: <PeopleIcon /> },
  { label: 'Speakers', path: '/admin/speakers', icon: <RecordVoiceOverIcon /> },
  { label: 'Lists', path: '/admin/lists', icon: <PlaylistPlayIcon /> },
  { label: 'Topics', path: '/admin/topics', icon: <LocalOfferIcon /> },
  { label: 'Advanced', path: '/admin/advanced', icon: <SettingsSuggestIcon /> },
];

interface SidebarLayoutProps {
  children: ReactNode;
}

const MainContentSlot = memo(function MainContentSlot({ children }: { children: ReactNode }) {
  return (
    <Box
      component="main"
      sx={{
        flexGrow: 1,
        minWidth: 0,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'background.default',
      }}
    >
      {children}
    </Box>
  );
});

const SidebarLayout = ({ children }: SidebarLayoutProps) => {
  const muiTheme = useMuiTheme();
  const { theme: currentTheme, resolvedTheme, setTheme } = useTheme();
  const displayTheme = useHydratedTheme(resolvedTheme);
  const router = useRouter();
  const { user, logoutUser } = useAuth();
  const sidebarCollapsed = useMediaQuery(muiTheme.breakpoints.down('lg'));
  const { screen, showMenu } = useContext(GuideContext);
  const visiblePath = screen ?? router.pathname;
  const [mobileOpen, setMobileOpen] = useState(false);

  const isAdmin = user?.isAdmin() ?? false;
  const { enabled } = useAdminDebug();
  const formattedRole = user?.role ? user.role.charAt(0).toUpperCase() + user.role.slice(1).toLowerCase() : 'User';

  const handleDrawerToggle = useCallback(() => {
    setMobileOpen((prev) => !prev);
  }, []);

  const closeDrawer = useCallback(() => {
    setMobileOpen(false);
  }, []);

  // The status bar of a phone continues the app bar.
  useEffect(() => {
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', colors[displayTheme].background.paper);
  }, [displayTheme]);

  const toggleTheme = useCallback(() => {
    const activeTheme = resolvedTheme ?? currentTheme;
    const nextTheme = activeTheme === 'dark' ? 'light' : 'dark';
    setTheme(nextTheme);
  }, [currentTheme, resolvedTheme, setTheme]);

  const isActivePath = useCallback(
    (path: string) => {
      if (path === '/') return visiblePath === '/';
      if (path === '/admin/sermons' && visiblePath === '/admin') return true;
      return visiblePath === path || visiblePath.startsWith(path + '/');
    },
    [visiblePath]
  );

  const closeDrawerIfMobile = useCallback(() => {
    if (sidebarCollapsed) setMobileOpen(false);
  }, [sidebarCollapsed]);

  const renderNavItem = useCallback(
    (item: NavItem) => (
      <ListItem key={item.path} disablePadding>
        <ListItemButton
          component={Link}
          href={item.path}
          data-guide={item.path === '/admin/sermons' ? 'sermons' : item.path === '/admin/users' ? 'people' : undefined}
          aria-label={item.label}
          selected={isActivePath(item.path)}
          aria-current={isActivePath(item.path) ? 'page' : undefined}
          onClick={closeDrawerIfMobile}
          sx={{
            width: '100%',
            textDecoration: 'none',
            py: 0.5,
            minHeight: { xs: 44, lg: 36 },
            '&.Mui-selected': {
              '& .MuiListItemIcon-root': {
                color: 'primary.main',
              },
              '& .MuiListItemText-primary': {
                color: 'text.primary',
                fontWeight: 600,
              },
            },
          }}
        >
          <ListItemIcon aria-hidden="true" sx={{ minWidth: 36 }}>
            {item.icon}
          </ListItemIcon>
          <ListItemText
            primary={item.label}
            primaryTypographyProps={{
              fontSize: '0.85rem',
              fontWeight: 500,
            }}
          />
        </ListItemButton>
      </ListItem>
    ),
    [isActivePath, closeDrawerIfMobile]
  );

  const drawerContent = (
    <Box
      sx={{
        height: '100%',
        display: 'flex',
        flexDirection: 'column',
        bgcolor: 'background.paper',
      }}
    >
      {/* Logo Section - Clickable to navigate to sermons */}
      <Link href="/admin/sermons" onClick={closeDrawerIfMobile} style={{ textDecoration: 'none' }}>
        <Box
          sx={{
            px: 1.5,
            py: 1,
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            cursor: 'pointer',
            borderRadius: 1,
            '&:hover': {
              bgcolor: 'action.hover',
            },
          }}
        >
          <Avatar
            variant="square"
            sx={{
              width: 32,
              height: 32,
              bgcolor: 'transparent',
              position: 'relative',
            }}
          >
            <Image src="/URM_icon.png" alt="Upper Room Media Logo" fill sizes="32px" />
          </Avatar>
          <Box>
            <Typography
              variant="h6"
              sx={{
                fontWeight: 700,
                fontSize: '1rem',
                letterSpacing: '-0.01em',
                color: 'text.primary',
                lineHeight: 1.2,
              }}
            >
              Upper Room
            </Typography>
            <Typography
              variant="caption"
              sx={{
                color: 'primary.main',
                fontWeight: 500,
                letterSpacing: '0.05em',
                textTransform: 'uppercase',
                fontSize: '0.65rem',
              }}
            >
              Uploader
            </Typography>
          </Box>
        </Box>
      </Link>

      <Divider sx={{ mx: 1.5 }} />

      {/* Upload Sermon - Primary Action */}
      <Box sx={{ px: 0.5, pt: 1 }}>
        <ListItemButton
          component={Link}
          href="/"
          data-guide="upload-link"
          aria-label="Upload Sermon"
          selected={isActivePath('/')}
          aria-current={isActivePath('/') ? 'page' : undefined}
          onClick={closeDrawerIfMobile}
          sx={{
            background: isActivePath('/')
              ? `linear-gradient(135deg, ${alpha(muiTheme.palette.primary.main, 0.2)} 0%, ${alpha(
                  muiTheme.palette.primary.light,
                  0.15
                )} 100%)`
              : `linear-gradient(135deg, ${alpha(muiTheme.palette.primary.main, 0.1)} 0%, ${alpha(
                  muiTheme.palette.primary.light,
                  0.05
                )} 100%)`,
            border: '1px solid',
            borderColor: isActivePath('/') ? 'primary.main' : alpha(muiTheme.palette.primary.main, 0.2),
            borderRadius: 1.5,
            mx: 0.5,
            py: 0.75,
            minHeight: { xs: 44, lg: 0 },
            '&:hover': {
              background: `linear-gradient(135deg, ${alpha(muiTheme.palette.primary.main, 0.2)} 0%, ${alpha(
                muiTheme.palette.primary.light,
                0.15
              )} 100%)`,
              borderColor: 'primary.main',
            },
            '&.Mui-selected': {
              '& .MuiListItemIcon-root': {
                color: 'primary.main',
              },
              '& .MuiListItemText-primary': {
                color: 'primary.main',
                fontWeight: 600,
              },
            },
          }}
        >
          <ListItemIcon aria-hidden="true" sx={{ color: isActivePath('/') ? 'primary.main' : 'primary.light' }}>
            <CloudUploadIcon />
          </ListItemIcon>
          <ListItemText
            primary="Upload Sermon"
            primaryTypographyProps={{
              fontSize: '0.9rem',
              fontWeight: 600,
              color: isActivePath('/') ? 'primary.main' : 'text.primary',
            }}
          />
        </ListItemButton>
      </Box>

      <Divider sx={{ mx: 1.5, my: 1 }} />

      {/* Content Management Section */}
      <Typography
        variant="overline"
        sx={{
          px: 2,
          color: 'text.secondary',
          fontSize: '0.6rem',
          fontWeight: 600,
          letterSpacing: '0.1em',
        }}
      >
        Content
      </Typography>

      {/* Publisher Nav Items (Sermons, Series) */}
      <List sx={{ py: 0, px: 0.5 }} dense>
        {publisherNavItems.filter((item) => !item.requiresPublish || user?.canPublish()).map(renderNavItem)}
      </List>

      {/* Admin Only Section */}
      {isAdmin && (
        <>
          <Divider sx={{ mx: 1.5, my: 1 }} />

          <Typography
            variant="overline"
            sx={{
              px: 2,
              color: 'text.secondary',
              fontSize: '0.6rem',
              fontWeight: 600,
              letterSpacing: '0.1em',
            }}
          >
            Administration
          </Typography>

          <List sx={{ py: 0, px: 0.5 }} dense>
            {adminOnlyNavItems
              .filter((item) => item.path !== '/admin/activity' || enabled)
              .map((item) => renderNavItem(item))}
          </List>
        </>
      )}

      {/* Spacer */}
      <Box sx={{ flex: 1 }} />
      <GuideButton onOpen={closeDrawerIfMobile} />

      <Divider sx={{ mx: 1.5 }} />

      {/* Theme Toggle & User Section */}
      <Box sx={{ p: 1 }}>
        {/* Theme Toggle */}
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            mb: 1,
            px: 0.5,
          }}
        >
          <Typography variant="body2" sx={{ color: 'text.secondary', fontWeight: 500 }}>
            Theme
          </Typography>
          <Tooltip title={displayTheme === 'dark' ? 'Switch to Light Mode' : 'Switch to Dark Mode'}>
            <IconButton
              onClick={toggleTheme}
              size="small"
              sx={{
                bgcolor: 'background.default',
                border: '1px solid',
                borderColor: 'divider',
                '&:hover': {
                  bgcolor: 'primary.main',
                  color: 'white',
                  borderColor: 'primary.main',
                },
              }}
            >
              {displayTheme === 'dark' ? <LightModeIcon fontSize="small" /> : <DarkModeIcon fontSize="small" />}
            </IconButton>
          </Tooltip>
        </Box>

        {/* User Info */}
        <Box
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            p: 0.75,
            borderRadius: 1.5,
            bgcolor: 'background.default',
          }}
        >
          <UserAvatar user={user} sx={{ width: 32, height: 32 }} />
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Typography
              variant="body2"
              sx={{
                fontWeight: 600,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {user?.displayName || user?.email?.split('@')[0] || 'User'}
            </Typography>
            <Typography
              variant="caption"
              sx={{
                color: 'text.secondary',
                display: 'block',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {formattedRole}
            </Typography>
          </Box>
          <Tooltip title="Sign Out">
            <IconButton
              size="small"
              onClick={logoutUser}
              sx={{
                color: 'text.secondary',
                '&:hover': {
                  color: 'error.main',
                  bgcolor: alpha(muiTheme.palette.error.main, 0.15),
                },
              }}
            >
              <LogoutIcon fontSize="small" />
            </IconButton>
          </Tooltip>
        </Box>
      </Box>
    </Box>
  );

  return (
    <Box
      sx={{
        display: 'flex',
        flex: 1,
        flexDirection: sidebarCollapsed ? 'column' : 'row',
        ...(sidebarCollapsed && {
          flex: 'none',
          height: '100vh',
          '@supports (height: 100dvh)': { height: '100dvh' },
          overflow: 'hidden',
        }),
        bgcolor: 'background.default',
      }}
    >
      {/* Mobile App Bar */}
      {sidebarCollapsed && (
        <AppBar
          position="static"
          sx={{
            flexShrink: 0,
            zIndex: (theme) => theme.zIndex.appBar,
            pt: 'env(safe-area-inset-top, 0px)',
            bgcolor: 'background.paper',
            borderBottom: 1,
            borderColor: 'divider',
          }}
        >
          <Toolbar sx={{ gap: 1 }}>
            <IconButton
              color="inherit"
              data-guide="menu"
              aria-label="open drawer"
              aria-expanded={mobileOpen || !!showMenu}
              aria-controls="mobile-navigation"
              edge="start"
              onClick={handleDrawerToggle}
              sx={{ color: 'text.primary', minWidth: 44, minHeight: 44 }}
            >
              <MenuIcon />
            </IconButton>
            <Link
              href="/admin/sermons"
              style={{ display: 'flex', alignItems: 'center', gap: 8, textDecoration: 'none', flex: 1, minWidth: 0 }}
            >
              <Avatar
                variant="square"
                sx={{
                  width: 32,
                  height: 32,
                  flexShrink: 0,
                  bgcolor: 'transparent',
                  position: 'relative',
                }}
              >
                <Image src="/URM_icon.png" alt="Upper Room Media Logo" fill sizes="32px" />
              </Avatar>
              <Typography
                variant="h6"
                noWrap
                sx={{
                  fontWeight: 700,
                  fontSize: '1rem',
                  letterSpacing: '-0.01em',
                  color: 'text.primary',
                }}
              >
                Upper Room
              </Typography>
            </Link>
            {/* Mobile Theme Toggle */}
            <Tooltip title={displayTheme === 'dark' ? 'Light Mode' : 'Dark Mode'}>
              <IconButton
                aria-label={displayTheme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
                onClick={toggleTheme}
                sx={{ color: 'text.primary', minWidth: 44, minHeight: 44 }}
              >
                {displayTheme === 'dark' ? <LightModeIcon /> : <DarkModeIcon />}
              </IconButton>
            </Tooltip>
            <UserAvatar user={user} sx={{ width: 32, height: 32 }} />
          </Toolbar>
        </AppBar>
      )}

      {/* Desktop Drawer (Permanent) */}
      {!sidebarCollapsed && (
        <Drawer
          variant="permanent"
          sx={{
            width: DRAWER_WIDTH,
            flexShrink: 0,
            '& .MuiDrawer-paper': {
              width: DRAWER_WIDTH,
              boxSizing: 'border-box',
              borderRight: 1,
              borderColor: 'divider',
            },
          }}
        >
          {drawerContent}
        </Drawer>
      )}

      {/* Mobile Drawer (Temporary) */}
      {sidebarCollapsed && (
        <Drawer
          variant={showMenu ? 'persistent' : 'temporary'}
          open={mobileOpen || !!showMenu}
          onClose={closeDrawer}
          slotProps={{ paper: { id: 'mobile-navigation', component: 'nav', 'aria-label': 'Main navigation' } }}
          ModalProps={{
            keepMounted: true,
          }}
          sx={{
            '& .MuiDrawer-paper': {
              width: DRAWER_WIDTH,
              maxWidth: '100%',
              boxSizing: 'border-box',
              pt: 'env(safe-area-inset-top, 0px)',
              pb: 'env(safe-area-inset-bottom, 0px)',
              pl: 'env(safe-area-inset-left, 0px)',
              overscrollBehaviorY: 'contain',
            },
          }}
        >
          {drawerContent}
        </Drawer>
      )}

      {/* Main Content Area - memoized so layout state (e.g. mobileOpen) doesn't force page re-render */}
      <MainContentSlot>{children}</MainContentSlot>
    </Box>
  );
};

export default SidebarLayout;
