import { useCRM } from '../context/CRMContext';

/**
 * Report downloads (Excel / CSV / PDF / Word / ZIP / print) are for Super Admin and Admin only. Every other
 * user keeps view-only access to the same blocks Feature Access grants them: the download controls are not
 * rendered at all, and the server refuses the file endpoints (backend/auth.py ensure_can_download).
 * Files a user uploaded themselves (grievances, NISM, employee documents) are not reports and stay downloadable.
 */
export const DOWNLOAD_ROLES = ['Super Admin', 'Admin'];

export const canDownloadReports = (currentUser, simulatedRole) =>
  DOWNLOAD_ROLES.includes(currentUser?.role) && (!simulatedRole || DOWNLOAD_ROLES.includes(simulatedRole));

export const useCanDownload = () => {
  const { currentUser, simulatedRole } = useCRM();
  return canDownloadReports(currentUser, simulatedRole);
};
