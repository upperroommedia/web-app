/**
 * AppLayout - Main wrapper for authenticated pages
 * Handles auth checks and uses the sidebar navigation layout
 */
import PullToRefresh from '../components/PullToRefresh';
import ProviderSimulationBanner from '../components/ProviderSimulationBanner';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Card from '@mui/material/Card';
import { useRouter } from '../routing/useRouter';
import useAuth from '../context/user/UserContext';
import Stack from '@mui/material/Stack';
import AppLoading from '../components/AppLoading';
import Typography from '@mui/material/Typography';
import LogoutIcon from '@mui/icons-material/Logout';
import RequestRoleChange from '../components/RequestUploadPrivalige';
import UserAvatar from '../components/UserAvatar';
import SidebarLayout from './SidebarLayout';
import { useEffect, useRef } from 'react';
import GuideStage from '../guides/GuideStage';
import GuideProvider from '../guides/GuideProvider';
import { GuideButton, GuideInvitation } from '../guides/GuideContext';

const MAIN_SCROLL_BOTTOM_INSET = 'calc(var(--floating-player-offset, 0px) + env(safe-area-inset-bottom, 0px))';

const AppLayout = ({ children }: { children: React.ReactNode }) => {
  const { user, logoutUser, loading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (!loading && !user) void router.replace(`/login?callbackurl=${encodeURIComponent(router.asPath)}`);
  }, [loading, user, router]);

  const scroller = useRef<HTMLElement>(null);
  if (loading || !user) return <AppLoading />;

  const role = user.canUpload() && user.role ? user.role : 'user';
  const withGuides = (content: React.ReactNode) => (
    <GuideProvider
      key={JSON.stringify([user.uid, role])}
      uid={user.uid}
      role={role}
      createdAt={user.metadata?.creationTime}
      path={router.asPath}
    >
      {content}
    </GuideProvider>
  );
  if (!user.canUpload()) {
    return withGuides(
      <Stack
        sx={{
          justifyContent: 'flex-start',
          alignItems: 'stretch',
          flex: 1,
          bgcolor: 'background.default',
          px: { xs: 2, sm: 3, md: 4 },
          pt: { xs: 'max(24px, env(safe-area-inset-top, 0px))', sm: 4, md: 6 },
          pb: { xs: 'max(24px, env(safe-area-inset-bottom, 0px))', sm: 4, md: 6 },
        }}
      >
        <Stack
          sx={{
            width: '100%',
            maxWidth: 960,
            mx: 'auto',
            gap: 2,
          }}
        >
          <Card
            variant="outlined"
            sx={{
              p: 2,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 2,
              flexWrap: 'wrap',
            }}
          >
            <Stack direction="row" spacing={1.5} alignItems="center" sx={{ minWidth: 0 }}>
              <UserAvatar user={user} sx={{ width: 44, height: 44 }} />
              <Box sx={{ minWidth: 0 }}>
                <Typography variant="body2" color="text.secondary">
                  Logged in as
                </Typography>
                <Typography
                  variant="subtitle1"
                  color="text.primary"
                  sx={{
                    fontWeight: 600,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {user.displayName || user.email || 'Unknown user'}
                </Typography>
                {user.email && user.displayName && (
                  <Typography
                    variant="body2"
                    color="text.secondary"
                    sx={{
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {user.email}
                  </Typography>
                )}
              </Box>
            </Stack>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
              <GuideButton />
              <Button
                variant="outlined"
                color="inherit"
                startIcon={<LogoutIcon fontSize="small" />}
                onClick={async () => {
                  await logoutUser();
                  await router.push('/login');
                }}
              >
                Log Out
              </Button>
            </Box>
          </Card>
          <GuideInvitation />
          <Stack alignItems="center" textAlign="center" spacing={1}>
            <Typography variant="h4" color="text.primary">
              Get access to the uploader
            </Typography>
            <Typography color="text.secondary" sx={{ maxWidth: 680 }}>
              Choose Uploader to prepare sermons or Publisher to publish them too. Tell the team how you’ll help, then
              submit your request.
            </Typography>
          </Stack>
          <Box sx={{ mt: 2, width: '100%' }}>
            <RequestRoleChange />
          </Box>
        </Stack>
      </Stack>
    );
  }

  return withGuides(
    <>
      <>
        <title>Upper Room Media</title>
        <meta property="og:title" content="Upper Room Media" key="title" />
      </>
      <SidebarLayout>
        <Box
          ref={scroller}
          data-testid="main-content-scroll"
          sx={{
            flex: 1,
            maxWidth: '100%',
            overflow: 'auto',
            scrollbarGutter: { lg: 'stable' },
            minHeight: 0,
            // The visible controls occupy space even while paused or waiting for their source.
            pb: MAIN_SCROLL_BOTTOM_INSET,
            scrollPaddingBottom: MAIN_SCROLL_BOTTOM_INSET,
          }}
        >
          <PullToRefresh scroller={scroller}>
            <Box
              sx={{
                px: { xs: 2, sm: 3, md: 4 },
                pt: { xs: 2, sm: 3, md: 4 },
                pb: { xs: 2, sm: 3, md: 4 },
                maxWidth: '100%',
              }}
            >
              <ProviderSimulationBanner />
              <GuideStage>
                {(router.pathname === '/' || router.pathname === '/admin/sermons') && <GuideInvitation />}
                {children}
              </GuideStage>
            </Box>
          </PullToRefresh>
        </Box>
      </SidebarLayout>
    </>
  );
};

export default AppLayout;
