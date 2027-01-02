import { usePullRefresh } from '../../components/PullToRefresh';
import { isDurableJobTerminal } from '@upperroom/contracts/temporal';
import { directorySource, useDirectoryData } from '../../hooks/useDirectoryData';
import RefreshIcon from '@mui/icons-material/Refresh';
import LinearProgress from '@mui/material/LinearProgress';
import { useEffect, useMemo, useRef, useState } from 'react';
import Alert from '@mui/material/Alert';
import Avatar from '@mui/material/Avatar';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import FormControl from '@mui/material/FormControl';
import InputLabel from '@mui/material/InputLabel';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Stack from '@mui/material/Stack';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TableRow from '@mui/material/TableRow';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import IconButton from '@mui/material/IconButton';
import CloseIcon from '@mui/icons-material/Close';
import UserTable from '../../components/UserTable';
import useAuth from '../../context/user/UserContext';
import { useAdminDebug } from '../../context/user/AdminDebugContext';
import {
  CreateInviteResultData,
  INVITE_ROLES,
  InviteLifecycleStatusType,
  InviteRoleType,
  InviteSummary,
  ListInvitesInputType,
  ListInvitesResultData,
  RevokeInviteInputType,
  RevokeInviteResultData,
} from '@upperroom/contracts/invites/inviteTypes';
import { ListUsersInputType, ListUsersOutputType } from '@upperroom/contracts/listUsers';
import {
  ListRoleRequestsInputType,
  ListRoleRequestsOutputType,
  RoleRequestSummary,
} from '@upperroom/contracts/roleRequests/roleRequestTypes';
import AppLayout from '../../layout/AppLayout';
import { User, DirectoryUserWithLoading } from '../../types/User';
import { createFunctionV2 } from '../../utils/createFunction';
import { submitDurableIntent } from '../../utils/durableJobs';
import { useVisibleJobs } from '../../hooks/useDurableJobs';
import JobStatusPanel from '../../components/jobs/JobStatusPanel';

type ListInvitesOutputType = { status: 'success'; data: ListInvitesResultData } | { status: 'error'; error: string };
type RevokeInviteOutputType = { status: 'success'; data: RevokeInviteResultData } | { status: 'error'; error: string };
type NoticeSeverity = 'success' | 'error' | 'warning' | 'info';

const formatInviteStatus = (status: InviteLifecycleStatusType): string =>
  status
    .split('_')
    .map((part) => `${part.charAt(0)}${part.slice(1).toLowerCase()}`)
    .join(' ');

const formatRequestStatus = (value: string): string =>
  value
    .split('_')
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`)
    .join(' ');

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const usersSource = directorySource<DirectoryUserWithLoading>(async () => {
  const result = await createFunctionV2<ListUsersInputType, ListUsersOutputType>('listusers')({});
  if (result.status === 'error') throw new Error(result.error);
  return result.data.map((item) => ({ ...item, loading: false }));
});
const invitesSource = directorySource<InviteSummary>(async () => {
  const result = await createFunctionV2<ListInvitesInputType, ListInvitesOutputType>('listinvites')({ limit: 100 });
  if (result.status === 'error') throw new Error(result.error);
  return result.data.invites;
});
const requestsSource = directorySource<RoleRequestSummary>(async () => {
  const result = await createFunctionV2<ListRoleRequestsInputType, ListRoleRequestsOutputType>('listrolerequests')({
    limit: 100,
  });
  if (result.status === 'error') throw new Error(result.error);
  return result.data.roleRequests.filter((item) => item.status === 'pending');
});

const AdminUsers = ({ user }: { user: User }) => {
  const { enabled: debugMode } = useAdminDebug();
  const [section, setSection] = useState<'Users' | 'Requests' | 'Invites' | 'Activity'>('Users');
  const { jobs, stale: jobsStale } = useVisibleJobs();
  const accountJobs = useMemo(
    () =>
      jobs.filter((job) =>
        ['invite.create', 'invite.resend', 'invite.claim', 'role.resolve', 'role.assign'].includes(job.kind)
      ),
    [jobs]
  );
  const activeJobs = accountJobs.filter((job) => !isDurableJobTerminal(job.state));
  const users = useDirectoryData(usersSource, user, section === 'Users');
  const { data: usersWithLoading, loading: loadingUsers, refresh: fetchUsers } = users;
  const history = useDirectoryData(invitesSource, user, section === 'Invites');
  const { data: invites, loading: loadingInvites, refresh: fetchInvites } = history;
  const requests = useDirectoryData(requestsSource, user, section === 'Requests');
  const { data: roleRequests, loading: loadingRoleRequests, refresh: fetchRoleRequests } = requests;
  const current =
    section === 'Users' ? users : section === 'Requests' ? requests : section === 'Invites' ? history : undefined;
  usePullRefresh(() => current?.refresh());
  const [pendingRoles, setPendingRoles] = useState<Record<string, boolean>>({});
  const directory = useMemo(() => {
    const busy = new Set(
      accountJobs
        .filter((job) => job.kind.startsWith('role.') && !isDurableJobTerminal(job.state))
        .map((job) => job.entity.id)
    );
    return usersWithLoading.map((item) =>
      pendingRoles[item.uid] || busy.has(item.uid) ? { ...item, loading: true } : item
    );
  }, [usersWithLoading, accountJobs, pendingRoles]);
  const [pageNotice, setPageNotice] = useState<{ severity: NoticeSeverity; text: string; detail?: string } | null>(
    null
  );
  const [inviteDialogOpen, setInviteDialogOpen] = useState(false);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<InviteRoleType>('uploader');
  const [inviteEmailError, setInviteEmailError] = useState<string | null>(null);
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteNotice, setInviteNotice] = useState<{ severity: NoticeSeverity; text: string } | null>(null);
  const [inviteDeliveryStatus, setInviteDeliveryStatus] = useState<CreateInviteResultData['emailStatus'] | null>(null);
  const [generatedInviteUrl, setGeneratedInviteUrl] = useState('');
  const [inviteExpiresAtMs, setInviteExpiresAtMs] = useState<number | null>(null);
  const [inviteActionLoadingById, setInviteActionLoadingById] = useState<Record<string, boolean>>({});
  const [roleRequestFilter, setRoleRequestFilter] = useState('');
  const [selectedRoleRequest, setSelectedRoleRequest] = useState<RoleRequestSummary | null>(null);
  const [resolveRoleRequestLoadingAction, setResolveRoleRequestLoadingAction] = useState<'accept' | 'deny' | null>(
    null
  );

  const setInviteActionLoading = (inviteId: string, loading: boolean) => {
    setInviteActionLoadingById((previous) => ({ ...previous, [inviteId]: loading }));
  };

  const resetInviteResult = () => {
    setGeneratedInviteUrl('');
    setInviteExpiresAtMs(null);
    setInviteDeliveryStatus(null);
  };

  const openInviteDialog = () => {
    setInviteDialogOpen(true);
    setInviteEmail('');
    setInviteRole('uploader');
    setInviteEmailError(null);
    setInviteNotice(null);
    resetInviteResult();
  };

  const closeInviteDialog = () => {
    if (inviteLoading) {
      return;
    }
    setInviteDialogOpen(false);
  };

  const handleCreateInvite = async () => {
    resetInviteResult();
    const normalizedEmail = inviteEmail.trim().toLowerCase();
    if (!EMAIL_REGEX.test(normalizedEmail)) {
      setInviteEmailError('Enter a valid email address.');
      setInviteNotice({
        severity: 'error',
        text: 'Invite not sent. Please fix the email and try again.',
      });
      return;
    }

    setInviteLoading(true);
    setInviteEmailError(null);
    setInviteNotice({
      severity: 'info',
      text: 'Submitting invite request...',
    });

    try {
      const receipt = await submitDurableIntent({
        kind: 'invite.create',
        entity: { type: 'user', id: 'new-invite' },
        payload: { email: normalizedEmail, role: inviteRole },
      });
      const result = (receipt as typeof receipt & { clientResult?: Record<string, unknown> }).clientResult;
      if (typeof result?.inviteUrl === 'string') setGeneratedInviteUrl(result.inviteUrl);
      if (typeof result?.expiresAtMs === 'number') setInviteExpiresAtMs(result.expiresAtMs);
      setInviteNotice({
        severity: 'info',
        text: 'Invite created. You can close this dialog while the email is being sent.',
      });
      fetchInvites();
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Failed to create invite.';
      setInviteNotice({
        severity: 'error',
        text,
      });
    } finally {
      setInviteLoading(false);
    }
  };

  const handleCopyInviteLink = async () => {
    if (!generatedInviteUrl) {
      return;
    }

    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard) {
        throw new Error('Clipboard is unavailable in this browser.');
      }

      await navigator.clipboard.writeText(generatedInviteUrl);
      setInviteNotice({
        severity: 'success',
        text: 'Invite link copied to clipboard.',
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : 'Unable to copy invite link.';
      setInviteNotice({
        severity: 'error',
        text,
      });
    }
  };

  const handleRevokeInvite = async (inviteId: string) => {
    setInviteActionLoading(inviteId, true);
    try {
      const revokeInvite = createFunctionV2<RevokeInviteInputType, RevokeInviteOutputType>('revokeinvite');
      const response = await revokeInvite({ inviteId });
      if (response.status === 'error') {
        throw new Error(response.error);
      }
      setPageNotice({ severity: 'success', text: `Invite ${inviteId} revoked.` });
      fetchInvites();
    } catch (error) {
      setPageNotice({
        severity: 'error',
        text: error instanceof Error ? error.message : 'Failed to revoke invite.',
      });
    } finally {
      setInviteActionLoading(inviteId, false);
    }
  };

  const handleResendInvite = async (inviteId: string) => {
    setInviteActionLoading(inviteId, true);
    try {
      const receipt = await submitDurableIntent({
        kind: 'invite.resend',
        entity: { type: 'user', id: inviteId },
        payload: { inviteId },
      });
      const result = (receipt as typeof receipt & { clientResult?: Record<string, unknown> }).clientResult;
      setInviteDialogOpen(true);
      if (typeof result?.inviteUrl === 'string') setGeneratedInviteUrl(result.inviteUrl);
      if (typeof result?.expiresAtMs === 'number') setInviteExpiresAtMs(result.expiresAtMs);
      if (typeof result?.invitedEmail === 'string') setInviteEmail(result.invitedEmail);
      if (INVITE_ROLES.includes(result?.invitedRole as InviteRoleType))
        setInviteRole(result!.invitedRole as InviteRoleType);
      setInviteDeliveryStatus(null);
      setInviteEmailError(null);
      setInviteNotice({ severity: 'info', text: 'Replacement invite created. Email delivery is pending.' });
      fetchInvites();
    } catch (error) {
      setPageNotice({
        severity: 'error',
        text: error instanceof Error ? error.message : 'Failed to resend invite.',
      });
    } finally {
      setInviteActionLoading(inviteId, false);
    }
  };

  const handleRoleChange = async (uid: string, role: string) => {
    setPendingRoles((previous) => ({ ...previous, [uid]: true }));
    try {
      await submitDurableIntent({ kind: 'role.assign', entity: { type: 'user', id: uid }, payload: { uid, role } });
      usersSource.invalidate(user);
      setPageNotice({
        severity: 'info',
        text: 'Role update accepted. Access changes may take a moment.',
      });
    } catch (error) {
      let message = '';
      if (error instanceof Error) {
        message = error.message;
      } else if (error instanceof Object && 'message' in error && typeof error.message === 'string') {
        message = error.message;
      } else {
        message = 'An unexpected error has occured';
      }
      setPageNotice({
        severity: 'error',
        text: message,
      });
    } finally {
      setPendingRoles((previous) => ({ ...previous, [uid]: false }));
    }
  };

  const openResolveRoleRequestDialog = (roleRequest: RoleRequestSummary) => {
    setSelectedRoleRequest(roleRequest);
  };

  const closeResolveRoleRequestDialog = () => {
    if (resolveRoleRequestLoadingAction) {
      return;
    }
    setSelectedRoleRequest(null);
  };

  const handleResolveRoleRequest = async (action: 'accept' | 'deny') => {
    if (!selectedRoleRequest) {
      return;
    }

    setResolveRoleRequestLoadingAction(action);
    try {
      await submitDurableIntent({
        kind: 'role.resolve',
        entity: { type: 'user', id: selectedRoleRequest.requesterUid },
        payload: { requestId: selectedRoleRequest.roleRequestId, decision: action },
      });
      usersSource.invalidate(user);
      requestsSource.invalidate(user);
      setPageNotice({
        severity: 'info',
        text: 'Request received. Role changes and email delivery may take a moment.',
      });
      setSelectedRoleRequest(null);
    } catch (error) {
      setPageNotice({
        severity: 'error',
        text:
          error instanceof Error
            ? error.message
            : action === 'accept'
            ? 'Failed to accept role request.'
            : 'Failed to deny role request.',
      });
    } finally {
      setResolveRoleRequestLoadingAction(null);
    }
  };

  const seenJobs = useRef(new Map<string, string>());
  const [openedAt] = useState(Date.now);
  useEffect(() => {
    const changed = new Set<string>();
    for (const job of accountJobs) {
      const previous = seenJobs.current.get(job.jobId);
      seenJobs.current.set(job.jobId, job.state);
      if (job.state !== 'succeeded' || previous === 'succeeded') continue;
      // Historical completions on initial subscription must not replay all reads.
      if (!previous && (job.finishedAt ?? job.updatedAt) < openedAt) continue;
      changed.add(job.kind);
    }
    if (changed.has('role.assign') || changed.has('role.resolve') || changed.has('invite.claim')) fetchUsers();
    if (changed.has('role.resolve')) fetchRoleRequests();
    if ([...changed].some((kind) => kind.startsWith('invite.'))) fetchInvites();
  }, [accountJobs, openedAt, fetchUsers, fetchInvites, fetchRoleRequests]);
  const normalizedRoleRequestFilter = roleRequestFilter.trim().toLowerCase();
  const filteredRoleRequests =
    normalizedRoleRequestFilter.length === 0
      ? roleRequests
      : roleRequests.filter((roleRequest) =>
          [roleRequest.requesterEmail, roleRequest.requesterUid, roleRequest.requesterDisplayName ?? '']
            .join(' ')
            .toLowerCase()
            .includes(normalizedRoleRequestFilter)
        );
  const selectedRequesterUser = selectedRoleRequest
    ? usersWithLoading.find((userWithLoading) => userWithLoading.uid === selectedRoleRequest.requesterUid)
    : null;
  const selectedRequesterName =
    selectedRequesterUser?.displayName ?? selectedRoleRequest?.requesterDisplayName ?? 'Not available';
  const selectedRequesterEmail = selectedRequesterUser?.email ?? selectedRoleRequest?.requesterEmail ?? 'Not available';
  const selectedRequesterPhoto = selectedRequesterUser?.photoURL ?? null;
  const selectedRequesterInitial = selectedRequesterName.trim().charAt(0).toUpperCase() || '?';

  return (
    <Box sx={{ width: '100%', maxWidth: 'none', overflowWrap: 'anywhere', boxSizing: 'border-box' }}>
      {pageNotice && (
        <Alert sx={{ mb: 2 }} severity={pageNotice.severity} onClose={() => setPageNotice(null)}>
          {pageNotice.text}
          {debugMode && pageNotice.detail && <div>{pageNotice.detail}</div>}
        </Alert>
      )}

      <Box
        role="group"
        aria-label="Manage accounts"
        sx={{
          display: 'grid',
          gridTemplateColumns: 'repeat(4,minmax(0,1fr))',
          maxWidth: 480,
          mb: 2,
          borderBottom: 1,
          borderColor: 'divider',
        }}
      >
        {(['Users', 'Requests', 'Invites', 'Activity'] as const).map((name) => (
          <Button
            key={name}
            data-guide={name === 'Requests' ? 'requests-tab' : undefined}
            aria-pressed={name === section}
            onClick={() => setSection(name)}
            sx={{
              minWidth: 0,
              px: 0,
              minHeight: 44,
              textTransform: 'none',
              fontSize: { xs: '0.8125rem', sm: '0.9rem' },
              color: section === name ? 'text.primary' : 'text.secondary',
              fontWeight: section === name ? 700 : 500,
              borderRadius: 0,
              borderBottom: 2,
              borderColor: section === name ? 'primary.main' : 'transparent',
            }}
          >
            {name}
            {name === 'Activity' && activeJobs.length > 0 && (
              <Box
                component="span"
                aria-label="In progress"
                sx={{ ml: 0.5, width: 7, height: 7, borderRadius: '50%', bgcolor: 'primary.main' }}
              />
            )}
          </Button>
        ))}
      </Box>
      {current?.error && (
        <Alert severity="error" action={<Button onClick={current.refresh}>Retry</Button>}>
          Could not load {section.toLowerCase()}. {debugMode && current.error.message}
        </Alert>
      )}
      {section === 'Activity' && (
        <Stack spacing={1} component="section" aria-label="Account activity">
          <Typography variant="h6">Account activity</Typography>
          {accountJobs.length === 0 && <Typography color="text.secondary">No recent account activity.</Typography>}
          {accountJobs.map((job) => (
            <JobStatusPanel key={job.jobId} job={job} compact stale={jobsStale} />
          ))}
        </Stack>
      )}
      <Box hidden={section !== 'Users'}>
        <UserTable
          usersWithLoading={directory}
          handleRoleChange={handleRoleChange}
          loading={loadingUsers}
          toolbarActions={
            <Stack direction="row" alignItems="center" gap={0.5}>
              <IconButton aria-label="Refresh users" onClick={fetchUsers} disabled={loadingUsers}>
                <RefreshIcon fontSize="small" />
              </IconButton>
              <Button variant="contained" onClick={openInviteDialog}>
                Issue Invite
              </Button>
            </Stack>
          }
        />
      </Box>
      {section === 'Invites' && (
        <Box sx={{ p: { xs: 1.25, sm: 2 }, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
          <Stack direction="row" alignItems="center" justifyContent="space-between" sx={{ mb: 2 }}>
            <Typography variant="h6">Invite History</Typography>
            <Button size="small" onClick={fetchInvites} disabled={loadingInvites}>
              Refresh
            </Button>
          </Stack>
          {loadingInvites && invites.length > 0 && <LinearProgress />}
          {loadingInvites && !invites.length ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
              <CircularProgress size={24} />
            </Box>
          ) : invites.length === 0 ? (
            <Typography color="text.secondary">No invites yet.</Typography>
          ) : (
            <Stack spacing={1}>
              {invites.map((invite) => {
                const busy =
                  inviteActionLoadingById[invite.inviteId] === true ||
                  accountJobs.some(
                    (job) =>
                      job.entity.id === invite.inviteId &&
                      !['succeeded', 'failed', 'cancelled', 'superseded'].includes(job.state)
                  );
                return (
                  <Box
                    key={invite.inviteId}
                    sx={{
                      border: '1px solid',
                      borderColor: 'divider',
                      borderRadius: 1,
                      p: 1.5,
                      display: 'grid',
                      gridTemplateColumns: { xs: 'minmax(0,1fr)', lg: 'minmax(0,2fr) 1fr 1fr auto' },
                      gap: 1.5,
                      alignItems: 'center',
                    }}
                  >
                    <Box>
                      <Typography variant="body2" sx={{ fontWeight: 600 }}>
                        {invite.invitedEmail}
                      </Typography>
                      <Typography variant="caption" color="text.secondary">
                        Created {new Date(invite.createdAtMs).toLocaleString()} • Expires{' '}
                        {new Date(invite.expiresAtMs).toLocaleString()}
                      </Typography>
                    </Box>
                    <Typography variant="body2">Role: {invite.invitedRole}</Typography>
                    <Typography variant="body2">Status: {formatInviteStatus(invite.lifecycleStatus)}</Typography>
                    <Stack direction="row" spacing={1} justifyContent={{ xs: 'flex-start', md: 'flex-end' }}>
                      <Button
                        size="small"
                        variant="outlined"
                        disabled={busy || !invite.canRevoke}
                        onClick={() => handleRevokeInvite(invite.inviteId)}
                      >
                        Revoke
                      </Button>
                      <Button
                        size="small"
                        variant="contained"
                        disabled={busy || !invite.canResend}
                        onClick={() => handleResendInvite(invite.inviteId)}
                      >
                        Resend
                      </Button>
                    </Stack>
                  </Box>
                );
              })}
            </Stack>
          )}
        </Box>
      )}
      {section === 'Requests' && (
        <Box sx={{ p: { xs: 1.25, sm: 2 }, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
          <Stack
            direction={{ xs: 'column', sm: 'row' }}
            alignItems={{ sm: 'center' }}
            justifyContent="space-between"
            sx={{ mb: 2 }}
            gap={1.5}
          >
            <Typography variant="h6">Open Role Requests</Typography>
            <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
              <TextField
                size="small"
                placeholder="Filter by user"
                value={roleRequestFilter}
                onChange={(event) => setRoleRequestFilter(event.target.value)}
              />
              <Button size="small" onClick={fetchRoleRequests} disabled={loadingRoleRequests}>
                Refresh
              </Button>
            </Stack>
          </Stack>
          {loadingRoleRequests && roleRequests.length > 0 && <LinearProgress />}
          {loadingRoleRequests && !roleRequests.length ? (
            <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
              <CircularProgress size={24} />
            </Box>
          ) : filteredRoleRequests.length === 0 ? (
            <Typography color="text.secondary">No role requests found.</Typography>
          ) : (
            <TableContainer sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
              <Table
                size="small"
                aria-label="open role requests"
                sx={{
                  tableLayout: 'fixed',
                  '& th:first-of-type': { width: '23%' },
                  '@media (max-width:1199px)': {
                    '&, & tbody, & tr, & td': { display: 'block', width: '100%' },
                    '& thead': { display: 'none' },
                    '& tr': { borderBottom: 1, borderColor: 'divider', py: 1 },
                    '& td': { px: 1.5, py: 0.5, border: 0 },
                    '& td[data-label]::before': {
                      content: 'attr(data-label)',
                      display: 'block',
                      typography: 'caption',
                      color: 'text.secondary',
                    },
                  },
                }}
              >
                <TableHead>
                  <TableRow>
                    <TableCell>Requester</TableCell>
                    <TableCell>Requested Role</TableCell>
                    <TableCell>Status</TableCell>
                    <TableCell>Submitted</TableCell>
                    <TableCell>Reason</TableCell>
                    <TableCell align="right">Actions</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {filteredRoleRequests.map((roleRequest) => (
                    <TableRow key={roleRequest.roleRequestId} hover>
                      <TableCell>
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>
                          {roleRequest.requesterDisplayName || roleRequest.requesterEmail}
                        </Typography>
                        <Typography variant="caption" color="text.secondary">
                          {roleRequest.requesterEmail}
                        </Typography>
                      </TableCell>
                      <TableCell data-label="Requested role">{roleRequest.requestedRole}</TableCell>
                      <TableCell data-label="Status">{formatRequestStatus(roleRequest.status)}</TableCell>
                      <TableCell data-label="Submitted">{new Date(roleRequest.createdAtMs).toLocaleString()}</TableCell>
                      <TableCell data-label="Reason" sx={{ whiteSpace: 'pre-wrap' }}>
                        {roleRequest.reason}
                      </TableCell>
                      <TableCell align="right">
                        <Button
                          size="small"
                          variant="contained"
                          onClick={() => openResolveRoleRequestDialog(roleRequest)}
                          disabled={
                            resolveRoleRequestLoadingAction !== null ||
                            accountJobs.some(
                              (job) =>
                                job.entity.id === roleRequest.requesterUid &&
                                job.kind === 'role.resolve' &&
                                !['succeeded', 'failed', 'cancelled', 'superseded'].includes(job.state)
                            )
                          }
                        >
                          Review
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </TableContainer>
          )}
        </Box>
      )}
      <Dialog open={Boolean(selectedRoleRequest)} onClose={closeResolveRoleRequestDialog} fullWidth maxWidth="sm">
        <DialogTitle sx={{ pr: 6 }}>
          Review Request
          <IconButton
            aria-label="Close dialog"
            onClick={closeResolveRoleRequestDialog}
            disabled={resolveRoleRequestLoadingAction !== null}
            sx={{ position: 'absolute', right: 8, top: 8 }}
          >
            <CloseIcon />
          </IconButton>
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            <Typography variant="body2" color="text.secondary">
              Choose whether to accept or deny this role request.
            </Typography>
            <Stack direction="row" spacing={2} alignItems="center">
              <Avatar src={selectedRequesterPhoto ?? undefined} sx={{ width: 56, height: 56 }}>
                {selectedRequesterPhoto ? undefined : selectedRequesterInitial}
              </Avatar>
              <Stack spacing={0.5} sx={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                <Typography variant="body1" sx={{ fontWeight: 600 }}>
                  {selectedRequesterName}
                </Typography>
                <Typography variant="body2" color="text.secondary">
                  {selectedRequesterEmail}
                </Typography>
              </Stack>
            </Stack>
            <Typography variant="body2">
              Requested Role: <strong>{selectedRoleRequest?.requestedRole ?? 'Not available'}</strong>
            </Typography>
            <Typography variant="body2" color="text.secondary">
              An outcome email will be sent to this requester after confirmation.
            </Typography>
          </Stack>
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', rowGap: 1 }}>
          <Button onClick={closeResolveRoleRequestDialog} disabled={resolveRoleRequestLoadingAction !== null}>
            Cancel
          </Button>
          <Button
            onClick={() => handleResolveRoleRequest('deny')}
            variant="outlined"
            color="error"
            disabled={resolveRoleRequestLoadingAction !== null}
          >
            {resolveRoleRequestLoadingAction === 'deny' ? 'Denying...' : 'Deny'}
          </Button>
          <Button
            onClick={() => handleResolveRoleRequest('accept')}
            variant="contained"
            color="primary"
            disabled={resolveRoleRequestLoadingAction !== null}
          >
            {resolveRoleRequestLoadingAction === 'accept' ? 'Applying...' : 'Accept'}
          </Button>
        </DialogActions>
      </Dialog>
      <Dialog open={inviteDialogOpen} onClose={closeInviteDialog} fullWidth maxWidth="sm">
        <DialogTitle>Create Invite</DialogTitle>
        <DialogContent>
          {inviteNotice && (
            <Alert sx={{ mt: 1, mb: 1 }} severity={inviteNotice.severity}>
              {inviteNotice.text}
            </Alert>
          )}
          <TextField
            autoFocus
            margin="dense"
            label="Invitee Email"
            type="email"
            fullWidth
            value={inviteEmail}
            disabled={inviteLoading}
            error={Boolean(inviteEmailError)}
            helperText={inviteEmailError ?? ' '}
            onChange={(event) => {
              setInviteEmail(event.target.value);
              if (inviteEmailError) {
                setInviteEmailError(null);
              }
              setInviteNotice(null);
              resetInviteResult();
            }}
          />
          <FormControl fullWidth margin="dense" disabled={inviteLoading}>
            <InputLabel id="invite-role-label">Role</InputLabel>
            <Select
              labelId="invite-role-label"
              value={inviteRole}
              label="Role"
              onChange={(event) => {
                setInviteRole(event.target.value as InviteRoleType);
                setInviteNotice(null);
                resetInviteResult();
              }}
            >
              {INVITE_ROLES.map((role) => (
                <MenuItem key={role} value={role}>
                  {role}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
          {generatedInviteUrl && (
            <Stack spacing={1} sx={{ mt: 2 }}>
              <Alert severity={inviteDeliveryStatus === 'QUEUED' ? 'success' : 'info'}>
                {inviteDeliveryStatus === 'QUEUED'
                  ? 'Email queued for delivery.'
                  : 'Invite link is available. Email delivery has not been confirmed.'}
                {inviteExpiresAtMs ? ` Expires ${new Date(inviteExpiresAtMs).toLocaleString()}.` : ''}
              </Alert>
              <TextField fullWidth value={generatedInviteUrl} InputProps={{ readOnly: true }} />
              <Stack direction="row" spacing={2} alignItems="center">
                <Button size="small" onClick={handleCopyInviteLink}>
                  Copy Link
                </Button>
              </Stack>
            </Stack>
          )}
        </DialogContent>
        <DialogActions sx={{ flexWrap: 'wrap', rowGap: 1 }}>
          <Button onClick={closeInviteDialog} disabled={inviteLoading}>
            Close
          </Button>
          {!generatedInviteUrl && (
            <Button
              onClick={handleCreateInvite}
              disabled={inviteLoading || inviteEmail.trim().length === 0}
              variant="contained"
            >
              {inviteLoading ? 'Submitting...' : 'Generate Invite'}
            </Button>
          )}
        </DialogActions>
      </Dialog>
    </Box>
  );
};

const ProtectedAdminUsers = () => {
  const { user } = useAuth();
  if (!user?.isAdmin()) {
    return null;
  } else {
    return <AdminUsers key={user.uid} user={user} />;
  }
};

ProtectedAdminUsers.PageLayout = AppLayout;

export default ProtectedAdminUsers;
