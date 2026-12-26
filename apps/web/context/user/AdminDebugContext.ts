import { createContext, useContext } from 'react';

export interface AdminDebugPreference {
  enabled: boolean;
  loading: boolean;
  saving: boolean;
  error?: string;
  save: (enabled: boolean) => void;
}

// Absent providers and unknown roles must never expose support tools.
export const AdminDebugContext = createContext<AdminDebugPreference>({
  enabled: false,
  loading: false,
  saving: false,
  save: () => {},
});

export const useAdminDebug = () => useContext(AdminDebugContext);
