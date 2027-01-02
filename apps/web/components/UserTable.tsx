import { pageWithin, urlPage, urlRows, urlSort, useUrlState } from '../hooks/useUrlState';
import { useResultsStart } from '../hooks/useResultsStart';
import {
  DirectoryRows,
  DirectoryRow,
  DirectorySort,
  DirectoryToolbar,
  paginationStyles,
  useCompactDirectory,
} from './Directory';
import { ChangeEvent, ReactNode, useMemo, useState } from 'react';
import Image from './Image';
import LinearProgress from '@mui/material/LinearProgress';
import { useAdminDebug } from '../context/user/AdminDebugContext';
import Box from '@mui/material/Box';
import Card from '@mui/material/Card';
import CircularProgress from '@mui/material/CircularProgress';
import FormControl from '@mui/material/FormControl';
import MenuItem from '@mui/material/MenuItem';
import Select from '@mui/material/Select';
import Table from '@mui/material/Table';
import TableBody from '@mui/material/TableBody';
import TableCell from '@mui/material/TableCell';
import TableContainer from '@mui/material/TableContainer';
import TableHead from '@mui/material/TableHead';
import TablePagination from '@mui/material/TablePagination';
import TableRow from '@mui/material/TableRow';
import TableSortLabel from '@mui/material/TableSortLabel';
import Typography from '@mui/material/Typography';
import { visuallyHidden } from '@mui/utils';
import { Order, ROLES } from '../context/types';
import useAuth from '../context/user/UserContext';
import { DirectoryUserWithLoading } from '../types/User';

type SortKey = 'name' | 'username' | 'email' | 'provider' | 'joined' | 'lastSignIn' | 'role';

interface HeadCell {
  id: SortKey;
  label: string;
}

const headCells: readonly HeadCell[] = [
  { id: 'name', label: 'Name' },
  { id: 'username', label: 'Username' },
  { id: 'email', label: 'Email' },
  { id: 'provider', label: 'Provider' },
  { id: 'joined', label: 'Joined' },
  { id: 'lastSignIn', label: 'Last Sign In' },
  { id: 'role', label: 'Role' },
];
const urlSpec = {
  sort: urlSort<SortKey>(
    headCells.map(({ id }) => id),
    { field: 'email', order: 'asc' }
  ),
  page: urlPage,
  rows: urlRows,
};

const getDisplayName = (user: DirectoryUserWithLoading): string => {
  const mergedName = `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
  if (user.displayName?.trim()) {
    return user.displayName.trim();
  }
  if (mergedName.length > 0) {
    return mergedName;
  }
  return '--';
};

const getUsername = (user: DirectoryUserWithLoading): string => {
  if (!user.email) {
    return '--';
  }
  const [username] = user.email.split('@');
  return username?.trim().length ? username : '--';
};

const getPrimaryProviderId = (user: DirectoryUserWithLoading): string => {
  const providerId = user.providerData?.[0]?.providerId ?? '';
  return providerId.trim().length ? providerId : '--';
};

const formatProviderLabel = (providerId: string): string => {
  switch (providerId) {
    case 'google.com':
      return 'Google';
    case 'password':
      return 'Email/Password';
    case 'apple.com':
      return 'Apple';
    case 'microsoft.com':
      return 'Microsoft';
    case '--':
      return '--';
    default:
      return providerId;
  }
};

const parseMetadataDate = (value: string | undefined | null): number => {
  if (!value) {
    return 0;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

const formatMetadataDate = (value: string | undefined | null): string => {
  const parsed = parseMetadataDate(value);
  return parsed > 0 ? new Date(parsed).toLocaleString() : '--';
};

const getSortValue = (user: DirectoryUserWithLoading, key: SortKey): string | number => {
  switch (key) {
    case 'name':
      return getDisplayName(user).toLowerCase();
    case 'username':
      return getUsername(user).toLowerCase();
    case 'email':
      return (user.email ?? '--').toLowerCase();
    case 'provider':
      return formatProviderLabel(getPrimaryProviderId(user)).toLowerCase();
    case 'joined':
      return parseMetadataDate(user.metadata?.creationTime);
    case 'lastSignIn':
      return parseMetadataDate(user.metadata?.lastSignInTime);
    case 'role':
      return (user.role ?? 'unassigned').toLowerCase();
    default:
      return '';
  }
};

const compareValues = (a: string | number, b: string | number): number => {
  if (typeof a === 'number' && typeof b === 'number') {
    return a - b;
  }
  return String(a).localeCompare(String(b));
};

const stableSort = (array: DirectoryUserWithLoading[], order: Order, orderBy: SortKey): DirectoryUserWithLoading[] =>
  [...array].sort((a, b) => {
    const comparison = compareValues(getSortValue(a, orderBy), getSortValue(b, orderBy));
    return order === 'asc' ? comparison : -comparison;
  });

interface UserTableHeadProps {
  onRequestSort: (_event: React.MouseEvent<unknown>, property: SortKey) => void;
  order: Order;
  orderBy: SortKey;
}

const UserTableHead = ({ order, orderBy, onRequestSort }: UserTableHeadProps) => {
  const createSortHandler = (property: SortKey) => (event: React.MouseEvent<unknown>) => {
    onRequestSort(event, property);
  };

  return (
    <TableHead>
      <TableRow>
        <TableCell align="center">Image</TableCell>
        {headCells.map((headCell) => (
          <TableCell key={headCell.id} align="center" sortDirection={orderBy === headCell.id ? order : false}>
            <TableSortLabel
              onClick={createSortHandler(headCell.id)}
              active={orderBy === headCell.id}
              direction={orderBy === headCell.id ? order : 'asc'}
            >
              {headCell.label}
              {orderBy === headCell.id ? (
                <Box component="span" sx={visuallyHidden}>
                  {order === 'desc' ? 'sorted descending' : 'sorted ascending'}
                </Box>
              ) : null}
            </TableSortLabel>
          </TableCell>
        ))}
      </TableRow>
    </TableHead>
  );
};

const COLUMN_COUNT = headCells.length + 1;

const UserTable = (props: {
  usersWithLoading: DirectoryUserWithLoading[];
  handleRoleChange: (uid: string, role: string) => Promise<void>;
  loading: boolean;
  toolbarActions?: ReactNode;
}) => {
  const { user: currentUser } = useAuth();
  const [searchQuery, setSearchQuery] = useState('');
  // The search is a name or an email address, so it stays out of the address bar.
  const [view, setView] = useUrlState(urlSpec);
  const { page, rows: rowsPerPage } = view;
  const { field: orderBy, order } = view.sort;

  const { enabled: debug } = useAdminDebug();
  const { anchor, returnToStart } = useResultsStart();
  const compact = useCompactDirectory(true);
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const sortedUsers = useMemo(() => {
    const matches = normalizedSearch
      ? props.usersWithLoading.filter((user) =>
          [
            getDisplayName(user),
            user.email ?? '',
            formatProviderLabel(getPrimaryProviderId(user)),
            ...(debug ? [user.uid] : []),
          ].some((field) => field.toLowerCase().includes(normalizedSearch))
        )
      : props.usersWithLoading;
    return stableSort(matches, order, orderBy);
  }, [debug, normalizedSearch, order, orderBy, props.usersWithLoading]);

  const sort = (key: SortKey, direction: Order) => {
    setView({ sort: { field: key, order: direction }, page: 0 });
  };
  const handleRequestSort = (_: React.MouseEvent<unknown>, property: SortKey) => {
    sort(property, orderBy === property && order === 'asc' ? 'desc' : 'asc');
  };

  const handleChangePage = (_event: unknown, newPage: number) => {
    setView({ page: newPage });
    returnToStart();
  };

  const handleChangeRowsPerPage = (event: ChangeEvent<HTMLInputElement>) => {
    setView({ rows: parseInt(event.target.value, 10), page: 0 });
  };

  const currentPage = pageWithin(page, rowsPerPage, sortedUsers.length);
  const paginatedUsers = sortedUsers.slice(currentPage * rowsPerPage, (currentPage + 1) * rowsPerPage);
  const initialLoading = props.loading && !props.usersWithLoading.length;
  const empty = searchQuery ? 'No users found matching “' + searchQuery + '”' : 'No users found';
  const avatar = (user: DirectoryUserWithLoading) => (
    <Image
      src={user.photoURL || '/user.png'}
      alt=""
      width={40}
      height={40}
      style={{ borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
    />
  );
  const roleControl = (user: DirectoryUserWithLoading) => {
    if (currentUser?.uid === user.uid)
      return <Typography variant="body2">{user.role ?? 'unassigned'} (you)</Typography>;
    return (
      <FormControl disabled={user.loading} size="small" sx={{ minWidth: 128, maxWidth: '100%' }}>
        <Select
          value={user.role ?? ''}
          displayEmpty
          inputProps={{ 'aria-label': 'Role for ' + (user.email || getDisplayName(user)) }}
          onChange={(event) => {
            const role = event.target.value;
            if (role) void props.handleRoleChange(user.uid, role);
          }}
          startAdornment={user.loading ? <CircularProgress size={14} sx={{ mr: 1 }} /> : null}
        >
          <MenuItem value="" disabled>
            unassigned
          </MenuItem>
          {ROLES.map((role) => (
            <MenuItem key={role} value={role}>
              {role}
            </MenuItem>
          ))}
        </Select>
      </FormControl>
    );
  };

  return (
    <Card {...anchor} aria-labelledby="tableTitle" aria-busy={props.loading} sx={{ width: 1 }}>
      <DirectoryToolbar
        title="Users"
        search={searchQuery}
        onSearch={(value) => {
          setSearchQuery(value);
          setView({ page: 0 });
        }}
        actions={props.toolbarActions}
      />
      {props.loading && !initialLoading && <LinearProgress aria-label="Refreshing users" />}
      {compact ? (
        <>
          <DirectorySort options={headCells} field={orderBy} order={order} onChange={sort} />
          <DirectoryRows loading={initialLoading} empty={empty}>
            {paginatedUsers.map((user) => (
              <DirectoryRow
                key={user.uid}
                title={getDisplayName(user) === '--' ? getUsername(user) : getDisplayName(user)}
                subtitle={user.email ?? 'No email'}
                avatar={avatar(user)}
                actions={roleControl(user)}
                details={
                  <>
                    <div>Username · {getUsername(user)}</div>
                    <div>Provider · {formatProviderLabel(getPrimaryProviderId(user))}</div>
                    <div>Joined · {formatMetadataDate(user.metadata?.creationTime)}</div>
                    <div>Last sign in · {formatMetadataDate(user.metadata?.lastSignInTime)}</div>
                    {debug && <div>UID · {user.uid}</div>}
                  </>
                }
              />
            ))}
          </DirectoryRows>
        </>
      ) : (
        <TableContainer>
          <Table
            aria-labelledby="tableTitle"
            size="small"
            sx={{
              width: '100%',
              tableLayout: 'fixed',
              overflowWrap: 'anywhere',
              '& th, & td': { px: 1, py: 1.25 },
              '& tr > :first-of-type': { width: 68 },
              '& tr > :nth-of-type(4)': { width: '20%' },
              '& tr > :last-child': { width: 162 },
            }}
          >
            <UserTableHead order={order} orderBy={orderBy} onRequestSort={handleRequestSort} />
            <TableBody>
              {initialLoading || sortedUsers.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={COLUMN_COUNT} align="center">
                    <Box py={4}>{initialLoading ? <CircularProgress size={28} /> : empty}</Box>
                  </TableCell>
                </TableRow>
              ) : (
                paginatedUsers.map((user) => (
                  <TableRow hover key={user.uid}>
                    <TableCell align="center">{avatar(user)}</TableCell>
                    <TableCell align="center">
                      <Typography variant="body2" fontWeight={600}>
                        {getDisplayName(user)}
                      </Typography>
                      {debug && (
                        <Typography variant="caption" color="text.secondary">
                          UID · {user.uid}
                        </Typography>
                      )}
                    </TableCell>
                    <TableCell align="center">{getUsername(user)}</TableCell>
                    <TableCell align="center">{user.email ?? '--'}</TableCell>
                    <TableCell align="center">{formatProviderLabel(getPrimaryProviderId(user))}</TableCell>
                    <TableCell align="center">{formatMetadataDate(user.metadata?.creationTime)}</TableCell>
                    <TableCell align="center">{formatMetadataDate(user.metadata?.lastSignInTime)}</TableCell>
                    <TableCell align="center">{roleControl(user)}</TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </TableContainer>
      )}
      <TablePagination
        labelRowsPerPage="Rows"
        sx={paginationStyles}
        rowsPerPageOptions={[25, 50, 100]}
        component="div"
        count={sortedUsers.length}
        rowsPerPage={rowsPerPage}
        page={currentPage}
        onPageChange={handleChangePage}
        onRowsPerPageChange={(event: ChangeEvent<HTMLInputElement>) => {
          void handleChangeRowsPerPage(event);
          returnToStart();
        }}
      />
    </Card>
  );
};

export default UserTable;
