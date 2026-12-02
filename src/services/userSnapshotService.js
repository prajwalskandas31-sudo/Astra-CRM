/** CRM Dashboard User Snapshot (backend/user_snapshot.py): one user's month, for Super Admin and Admin. */
import { backendFetch } from './leegalityService';

export const fetchUserSnapshot = async (userId, month) =>
  (await backendFetch(`/dashboard/user-snapshot?${new URLSearchParams({ userId, month })}`)).json();
