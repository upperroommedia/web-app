import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import CheckCircleIcon from '@mui/icons-material/CheckCircle';
import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import WarningAmberIcon from '@mui/icons-material/WarningAmber';
import { useProviderEnvironment } from '../context/provider/ProviderEnvironmentContext';
import useSermonLink from '../hooks/useSermonLink';
import { uploadStatus, type Sermon } from '../types/SermonTypes';

interface ViewInAppProps {
  sermon: Sermon;
  /** Defaults to the counts kept on the sermon. */
  lists?: { published: number; total: number };
  seriesPublished?: boolean;
  /** A publish request ended without proof that the missing lists were updated. */
  unconfirmed?: boolean;
  /** The list status may be out of date. */
  checking?: boolean;
}
type SermonLink = ReturnType<typeof useSermonLink>;
type ListPresence = NonNullable<ViewInAppProps['lists']> & Pick<ViewInAppProps, 'unconfirmed' | 'checking'>;

/**
 * Subsplash's short links only open its website on a phone, so phones get the app's own address.
 * Android goes to the website by itself when the app is missing; iPhone has no such fallback.
 */
export function viewInAppAddress(shortLink: string, userAgent: string) {
  const iPhone = /iPhone|iPod/.test(userAgent);
  if (!iPhone && !/Android/.test(userAgent)) return shortLink;
  const code = shortLink.slice(shortLink.lastIndexOf('/') + 1);
  const action = JSON.stringify({ handler: 'nativeShell', moduleCommand: { route: `/media/d/${code}` } });
  const path = `sap/${btoa(action).replace(/\+/g, '-').replace(/\//g, '_')}`;
  return iPhone
    ? `sap9xtshd://${path}`
    : `intent://${path}#Intent;scheme=sap9xtshd;S.browser_fallback_url=${encodeURIComponent(shortLink)};end`;
}

/** The public page proves the sermon is live, not that its lists show it, so both are reported. */
function listStatus({ published, total, unconfirmed, checking }: ListPresence) {
  if (checking) return { tone: 'neutral', label: 'Checking lists…' } as const;
  if (!total) return { tone: 'neutral', label: 'Not in any list' } as const;
  const label = `In ${published} of ${total} ${total === 1 ? 'list' : 'lists'}`;
  if (published === total && !unconfirmed) return { tone: 'success', label } as const;
  return {
    tone: 'warning',
    label: unconfirmed && published < total ? `${label} · ${total - published} unconfirmed` : label,
  } as const;
}

function AppLink({ sermon, link, lists }: { sermon: Sermon; link: SermonLink; lists: ListPresence }) {
  const { status: mode, loading: modeLoading, error } = useProviderEnvironment();
  // Simulated publishing never reaches the app.
  if (!modeLoading && (error || !mode?.ready || mode.mode === 'sandbox')) return null;
  if (!link.loading && !link.href) return null;
  const loading = modeLoading || link.loading;
  const address = link.href && viewInAppAddress(link.href, navigator.userAgent);
  const status = listStatus(lists);
  const StatusIcon = { success: CheckCircleIcon, warning: WarningAmberIcon, neutral: undefined }[status.tone];
  return (
    <Box
      data-testid="view-in-app"
      sx={{
        // Equal halves on phones, in line with the Edit and Delete buttons below.
        display: 'grid',
        alignItems: 'center',
        gridTemplateColumns: { xs: 'repeat(2, minmax(0, 1fr))', sm: 'max-content minmax(0, 1fr)' },
        columnGap: { xs: 0.75, sm: 1.5 },
        // Hold the space so the page does not move when the link is ready.
        visibility: loading ? 'hidden' : undefined,
      }}
    >
      <Button
        component="a"
        data-track="view_in_app"
        href={loading ? undefined : address}
        // An app link in a new tab would leave an empty tab behind.
        target={address === link.href ? '_blank' : undefined}
        rel="noopener noreferrer"
        aria-label={`View in app: ${sermon.title}`}
        variant="outlined"
        size="small"
        endIcon={<OpenInNewIcon />}
        sx={{ fontSize: { xs: '0.75rem', sm: '0.8rem' }, minHeight: 40, px: 1.75, whiteSpace: 'nowrap' }}
      >
        View in app
      </Button>
      <Typography
        variant="body2"
        data-tone={status.tone}
        color={status.tone === 'neutral' ? 'text.secondary' : 'text.primary'}
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: { xs: 'center', sm: 'flex-start' },
          gap: 0.5,
          fontSize: { xs: '0.8rem', sm: '0.875rem' },
        }}
      >
        {StatusIcon && (
          <StatusIcon
            aria-hidden
            sx={(theme) => ({
              fontSize: 18,
              color: `${status.tone}.${theme.palette.mode === 'dark' ? 'main' : 'dark'}`,
            })}
          />
        )}
        {status.label}
      </Typography>
    </Box>
  );
}

export default function ViewInApp({ sermon, lists, seriesPublished, unconfirmed, checking }: ViewInAppProps) {
  const link = useSermonLink(sermon);
  const counted = { published: sermon.numberOfListsUploadedTo ?? 0, total: sermon.numberOfLists ?? 0 };
  const presence = lists && !checking ? lists : counted;
  // The Subsplash status covers every destination, so a partly published sermon can still be live.
  const confirmed =
    sermon.status.subsplash === uploadStatus.UPLOADED ||
    presence.published > 0 ||
    (seriesPublished ?? sermon.seriesPublishedToSubsplash === true);
  return confirmed ? <AppLink sermon={sermon} link={link} lists={{ ...presence, unconfirmed, checking }} /> : null;
}
