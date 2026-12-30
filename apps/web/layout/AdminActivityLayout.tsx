import { useAdminDebug } from '../context/user/AdminDebugContext';
import type { ReactNode } from 'react';
import Alert from '@mui/material/Alert';
import AppLayout from './AppLayout';
import useAuth from '../context/user/UserContext';

/** Keep operational pages unmounted unless an administrator has opted in. */
export default function AdminActivityLayout({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  const { enabled, loading } = useAdminDebug();
  return (
    <AppLayout>
      {!user?.isAdmin() ? (
        <Alert severity="warning">Only administrators can view Activity.</Alert>
      ) : loading ? null : enabled ? (
        children
      ) : (
        <Alert severity="info">To view this page, turn on debug mode in Advanced settings.</Alert>
      )}
    </AppLayout>
  );
}
