/**
 * SaaS kill switch — client side.
 *
 * Asks the backend whether this deployment has been suspended by the vendor from the Control Plane.
 * The backend is the real enforcement (it returns 503 on every protected call when suspended); this
 * is only so the UI can show a clear "service suspended" screen instead of a wall of errors.
 *
 * /api/service-status is public (open even while suspended). With the signed-in token it also tells
 * us whether this account is the vendor's dev-super-admin ("bypass"), who is never locked out.
 */
import { API_BASE_URL } from './backendConfig';

export const fetchServiceStatus = async (token) => {
  const res = await fetch(`${API_BASE_URL}/service-status`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) throw new Error(`service-status ${res.status}`);
  const d = await res.json();
  return {
    suspended: !!d.suspended,
    bypass: !!d.bypass,
    message: d.message || '',
    enrolled: !!d.enrolled,
  };
};
