"""Drop-in entitlement client for a Python/FastAPI app (e.g. the CRM).

What it does
------------
- Signs and sends a check-in to the Control Plane, verifies the signed reply.
- Caches the last good reply to disk, with the moment it was issued.
- Applies the grace window: if the Control Plane is unreachable, the last known
  status stands until it goes stale, then the app is treated as locked.

How the host app uses it
------------------------
    cp = ControlPlaneClient.from_env()          # reads CONTROL_PLANE_* env vars
    decision = cp.decision()                    # cheap; uses cache, refreshes when due
    if decision.locked:
        ...return a 'service suspended' lock screen (decision.reason, decision.message)...

Fail-safe design
----------------
- Not configured (no URL/app id/key)  -> ALLOWED. The switch is opt-in per deployment,
  so local/dev and un-enrolled installs are never locked out.
- Configured and reachable            -> follows the live status (active/suspended).
- Configured but unreachable          -> last known status until issued_at + grace,
  then LOCKED (fail-closed after grace).
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import secrets
import threading
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Optional

CHECKIN_PATH = "/api/v1/entitlement"


# ----------------------------------------------------------------- signing (mirror of the server)

def _sign(api_key: str, message: str) -> str:
    try:
        key = bytes.fromhex(api_key)
    except ValueError:
        key = api_key.encode("utf-8")
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).hexdigest()


def _checkin_message(app_id: str, ts: int, nonce: str) -> str:
    return f"checkin.v1|{app_id}|{int(ts)}|{nonce}"


def _status_message(app_id: str, status: str, grace: int, issued_at: int) -> str:
    return f"status.v1|{app_id}|{status}|{int(grace)}|{int(issued_at)}"


# ----------------------------------------------------------------- the grace decision (pure, testable)

@dataclass
class Decision:
    locked: bool
    status: str          # active | suspended | unknown
    reason: str          # why we decided (for logs / lock screen)
    message: str = ""    # optional owner-set note to show the client
    stale: bool = False  # True when we fell back to cache past a refresh but within grace


def decide(cached: Optional[dict], *, now: int, configured: bool,
           reachable_status: Optional[dict] = None) -> Decision:
    """Pure decision from inputs, so it can be unit-tested without a network.

    reachable_status: the just-fetched, verified reply (dict) when the Control Plane answered
                      this call; None when it could not be reached this time.
    cached:           the last verified reply we stored, or None.
    """
    if not configured:
        return Decision(locked=False, status="active", reason="not-enrolled")

    live = reachable_status or cached
    if live is None:
        # Configured, never reached, no cache -> cannot verify entitlement. Fail closed.
        return Decision(locked=True, status="unknown", reason="no-status-yet")

    status = live.get("status", "unknown")
    message = live.get("message", "") or ""

    if reachable_status is not None:
        # Fresh, trusted answer
        return Decision(locked=(status == "suspended"), status=status,
                        reason=("suspended" if status == "suspended" else "active"),
                        message=message)

    # Unreachable this time: lean on the cache, within its grace window
    issued_at = int(live.get("issuedAt", 0))
    grace = int(live.get("graceSeconds", 0))
    if status == "suspended":
        return Decision(locked=True, status="suspended", reason="cached-suspended", message=message)
    if now <= issued_at + grace:
        return Decision(locked=False, status=status, reason="grace", message=message, stale=True)
    return Decision(locked=True, status="unknown", reason="grace-expired", message=message)


# ----------------------------------------------------------------- the client

class ControlPlaneClient:
    def __init__(self, base_url: str, app_id: str, api_key: str, *,
                 cache_path: str = ".entitlement_cache.json",
                 refresh_seconds: int = 300, timeout: float = 5.0):
        self.base_url = (base_url or "").rstrip("/")
        self.app_id = app_id or ""
        self.api_key = api_key or ""
        self.cache_path = cache_path
        self.refresh_seconds = refresh_seconds
        # On failure, retry sooner than the full interval but still at most once per window,
        # so a down Control Plane can never make every request attempt its own blocking check-in.
        self.retry_seconds = max(5, min(refresh_seconds, 30))
        self.timeout = timeout
        self._lock = threading.Lock()
        self._last_refresh = 0     # last SUCCESSFUL check-in
        self._last_attempt = 0     # last attempt, success or failure (drives the back-off)
        self._last_ok = False
        self._refreshing = False
        self._cache = self._load_cache()

    @classmethod
    def from_env(cls) -> "ControlPlaneClient":
        return cls(
            base_url=os.environ.get("CONTROL_PLANE_URL", ""),
            app_id=os.environ.get("CONTROL_PLANE_APP_ID", ""),
            api_key=os.environ.get("CONTROL_PLANE_API_KEY", ""),
            cache_path=os.environ.get("CONTROL_PLANE_CACHE", ".entitlement_cache.json"),
            refresh_seconds=int(os.environ.get("CONTROL_PLANE_REFRESH", "300")),
        )

    @property
    def configured(self) -> bool:
        return bool(self.base_url and self.app_id and self.api_key)

    # --- disk cache

    def _load_cache(self) -> Optional[dict]:
        try:
            with open(self.cache_path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except (OSError, ValueError):
            return None

    def _store_cache(self, reply: dict) -> None:
        try:
            tmp = f"{self.cache_path}.tmp"
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(reply, fh)
            os.replace(tmp, self.cache_path)
        except OSError:
            pass  # a read-only disk must not crash the host app

    # --- network

    def _fetch(self) -> Optional[dict]:
        """One signed check-in. Returns the verified reply, or None on any failure."""
        ts = int(time.time())
        nonce = secrets.token_hex(8)
        payload = json.dumps({
            "appId": self.app_id, "timestamp": ts, "nonce": nonce,
            "signature": _sign(self.api_key, _checkin_message(self.app_id, ts, nonce)),
        }).encode("utf-8")
        req = urllib.request.Request(self.base_url + CHECKIN_PATH, data=payload,
                                     headers={"Content-Type": "application/json"}, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                reply = json.loads(resp.read().decode("utf-8"))
        except (urllib.error.URLError, ValueError, TimeoutError, OSError):
            return None
        # Only trust a reply whose signature verifies under our own key
        expected = _status_message(self.app_id, reply.get("status", ""),
                                   int(reply.get("graceSeconds", 0)), int(reply.get("issuedAt", 0)))
        if reply.get("appId") != self.app_id or not _verify(self.api_key, expected, reply.get("signature", "")):
            return None
        return reply

    # --- refresh scheduling

    def _due(self, now: int) -> bool:
        """Whether a check-in is due. Every attempt (success OR failure) advances _last_attempt,
        so during an outage we attempt at most once per window instead of on every request."""
        if self._last_attempt == 0:
            return True
        interval = self.refresh_seconds if self._last_ok else self.retry_seconds
        return (now - self._last_attempt) >= interval

    def _refresh_once(self) -> Optional[dict]:
        """One blocking check-in. The network call runs WITHOUT holding the lock (so it never
        serialises other callers); only the short state update is locked. Safe in a worker thread."""
        fresh = self._fetch()
        now = int(time.time())
        with self._lock:
            self._last_attempt = now
            self._last_ok = fresh is not None
            if fresh is not None:
                self._cache = fresh
                self._last_refresh = now
        if fresh is not None:
            self._store_cache(fresh)
        return fresh

    def _kick_background_refresh(self) -> None:
        """Start a check-in on a daemon thread, at most one at a time. Returns immediately."""
        with self._lock:
            if self._refreshing:
                return
            self._refreshing = True

        def run():
            try:
                self._refresh_once()
            finally:
                with self._lock:
                    self._refreshing = False

        threading.Thread(target=run, name="entitlement-refresh", daemon=True).start()

    # --- public

    def refresh(self, *, force: bool = False) -> Decision:
        """Synchronous (blocking) check-in when due or forced. Use this to warm the cache at
        startup and from standalone callers; request handlers should use decision(), which never
        blocks the caller."""
        now = int(time.time())
        if not self.configured:
            return decide(None, now=now, configured=False)
        fresh = self._refresh_once() if (force or self._due(now)) else None
        with self._lock:
            cache = self._cache
        return decide(cache, now=now, configured=True, reachable_status=fresh)

    def decision(self) -> Decision:
        """Non-blocking: return the current cached decision and trigger a background refresh when
        one is due. Performs no network I/O on the caller's thread, so it is safe to call from an
        async middleware without blocking the event loop."""
        now = int(time.time())
        if not self.configured:
            return decide(None, now=now, configured=False)
        if self._due(now):
            self._kick_background_refresh()
        with self._lock:
            cache = self._cache
        return decide(cache, now=now, configured=True, reachable_status=None)


def _verify(api_key: str, message: str, signature: str) -> bool:
    return hmac.compare_digest(_sign(api_key, message), str(signature or ""))
