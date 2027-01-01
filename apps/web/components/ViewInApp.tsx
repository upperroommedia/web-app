import Button from '@mui/material/Button';
import Stack from '@mui/material/Stack';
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
  const status = listStatus(lists);
  const StatusIcon = { success: CheckCircleIcon, warning: WarningAmberIcon, neutral: undefined }[status.tone];
  return (
    <Stack
      direction="row"
      alignItems="center"
      flexWrap="wrap"
      useFlexGap
      columnGap={1.5}
      rowGap={0.5}
      data-testid="view-in-app"
      // Hold the space so the page does not move when the link is ready.
      sx={{ visibility: loading ? 'hidden' : undefined }}
    >
      <Button
        component="a"
        href={loading ? undefined : link.href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={`View in app: ${sermon.title}`}
        variant="outlined"
        size="small"
        endIcon={<OpenInNewIcon />}
        sx={{ minHeight: 40, px: 1.75 }}
      >
        View in app
      </Button>
      <Typography
        variant="body2"
        data-tone={status.tone}
        color={status.tone === 'neutral' ? 'text.secondary' : 'text.primary'}
        sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}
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
    </Stack>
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
