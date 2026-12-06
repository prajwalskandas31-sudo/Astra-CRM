"""CRM side of the SaaS kill switch.

Thin wrapper around the Control Plane client SDK (backend/control_plane.py). A single
client instance checks in with the vendor's Control Plane and tells the CRM whether it is
still entitled to run. Enforcement (the 503 + lock screen, and the dev-super-admin bypass)
lives in backend/main.py.

Enrolment is opt-in per deployment via environment variables:
  CONTROL_PLANE_URL, CONTROL_PLANE_APP_ID, CONTROL_PLANE_API_KEY  (+ optional CONTROL_PLANE_REFRESH, _CACHE)
When they are unset the CRM is "not enrolled" and always runs — so local dev and any
deployment the vendor has not enrolled behave exactly as before.
"""
try:
    from backend.control_plane import ControlPlaneClient
except ImportError:
    from control_plane import ControlPlaneClient

_client = ControlPlaneClient.from_env()


def enrolled() -> bool:
    return _client.configured


def decision():
    """Current entitlement decision (cached; refreshes on its own interval)."""
    return _client.decision()


def status_for_client() -> dict:
    """Minimal, safe status for the public /api/service-status endpoint and the lock screen."""
    d = decision()
    return {
        "suspended": d.locked,
        "status": d.status,
        "message": d.message or ("Service suspended. Please contact billing." if d.locked else ""),
        "enrolled": _client.configured,
    }
