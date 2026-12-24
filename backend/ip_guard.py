"""IP Guard: a user may use the CRM only from an IP address the Super Admin registered on their profile.

Checked on the server, so no browser can skip it:
  * at sign-in (POST /api/auth/login): a correct password from an unregistered address is refused, and
  * on every signed-in request (auth.get_current_user): a session carried to another address ends.

A user with at least one registered address is ALWAYS restricted to it, from the moment it is registered: the
Super Admin assigning an IP is what restricts that user (on 22 Dec 2026 an IP was registered while the switch
was off, and the user still signed in from another network, which is not what anyone expects).
The switch in System Settings > IP Guard Management ("Enforcement") decides only the users with NO registered
address: off, they may sign in from anywhere (and their last sign-in address is kept, so the Super Admin can
register it with one click); on, they are refused until an address is registered.
The Super Admin (and the vendor's dev owner) is never checked, so the people who manage the register can always
get in to fix it.

The address is the one nginx passes in X-Real-IP (set from the connection, so a browser cannot choose it).
An entry is one public IPv4 address or a range in CIDR form (e.g. an office's 203.0.113.0/28, at most a /16).
The address must be one the server can actually see: a computer's own LAN address (192.168.x.x, 10.x.x.x,
172.16-31.x.x, as `ipconfig` shows it) or a carrier's internal 100.64.x.x is refused, because every request arrives
from the office's public address instead and such an entry would never match anyone. (On a server that is itself
reached over a LAN, so callers arrive with LAN addresses, those addresses are accepted.)

Storage: collection "ipAllowlist", one record per user id:
  {"id", "ips": [{"ip", "label", "addedAt", "addedBy"}], "lastSeenIP", "lastSeenAt", "lastBlockedIP", "lastBlockedAt"}
and the switch in kv "ipGuardSettings": {"enforced", "updatedAt", "updatedBy"}.
"""
import ipaddress
import time
from datetime import datetime
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field

try:
    from backend import store, audit
    from backend.auth import require_roles, is_dev_owner
except ImportError:
    import store
    import audit
    from auth import require_roles, is_dev_owner

ALLOWLIST = "ipAllowlist"
SETTINGS = "ipGuardSettings"
EXEMPT_ROLES = ("Super Admin",)
MAX_IPS_PER_USER = 50
MIN_PREFIX = 16      # the widest range allowed (/16 = 65,536 addresses); wider would let almost anyone in
# Addresses no request from the internet ever carries, so registering one restricts nothing
UNSEEN_NETWORKS = [ipaddress.ip_network(n) for n in (
    "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
    "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4",
)]
CACHE_SECONDS = 5   # every signed-in request checks: keep the lookups in memory briefly (other workers catch up in 5 s)

router = APIRouter(prefix="/api/ip-guard", tags=["ip-guard"])
_cache: dict = {}


def _cached(key: str, load):
    hit = _cache.get(key)
    now = time.monotonic()
    if hit and now - hit[0] < CACHE_SECONDS:
        return hit[1]
    value = load()
    _cache[key] = (now, value)
    return value


def _forget(user_id: Optional[str] = None) -> None:
    if user_id is None:
        _cache.clear()
    else:
        _cache.pop(f"user:{user_id}", None)


def client_ip(request: Optional[Request]) -> str:
    if request is None:
        return ""
    return (request.headers.get("x-real-ip") or (request.client.host if request.client else "") or "").strip()


def enforced() -> bool:
    return bool(_cached("settings", lambda: (store.get_value(SETTINGS, {}) or {})).get("enforced"))


def exempt(user: dict) -> bool:
    return is_dev_owner(user) or user.get("role") in EXEMPT_ROLES


def _record(user_id: str) -> dict:
    return store.get(ALLOWLIST, user_id) or {"id": user_id, "ips": []}


def allowed_ips(user_id: str) -> list:
    return _cached(f"user:{user_id}", lambda: list(_record(user_id).get("ips") or []))


def _is_unseen(net) -> bool:
    return any(net.subnet_of(n) or n.subnet_of(net) for n in UNSEEN_NETWORKS)


def _normalize(entry: str, caller_ip: str = "") -> str:
    """One public IPv4 address or CIDR range, written the standard way; ValueError (with the reason to show the
    Super Admin) when it is not one. `caller_ip` is the Super Admin's own address as the server sees it: when that
    is itself a LAN address the server is reached over a LAN, and LAN entries are allowed."""
    raw = (entry or "").strip()
    try:
        net = ipaddress.ip_network(raw, strict=False)
    except ValueError:
        raise ValueError(f"'{raw}' is not a valid IPv4 address or range (e.g. 203.0.113.5 or 203.0.113.0/28).")
    if net.version != 4:
        raise ValueError(f"'{raw}' is not an IPv4 address. Register the user's public IPv4 address.")
    if net.prefixlen < MIN_PREFIX:
        raise ValueError(f"'{raw}' is too wide a range: the widest allowed is /{MIN_PREFIX}.")
    if _is_unseen(net):
        try:
            on_lan = _is_unseen(ipaddress.ip_network(caller_ip))
        except ValueError:
            on_lan = False
        if not on_lan:
            seen = f" Your own address as the server sees it is {caller_ip}." if caller_ip else ""
            raise ValueError(
                f"'{raw}' is a local network address (as shown by ipconfig on the computer). The CRM never sees it: "
                "every request arrives from the office's or home's public IPv4 address. Register that address "
                f"instead, e.g. the user's 'Last signed in from' address below.{seen}")
    return str(net.network_address) if net.num_addresses == 1 else str(net)


def _matches(ip: str, entry: str) -> bool:
    try:
        addr = ipaddress.ip_address(ip)
        if "/" in entry:
            return addr in ipaddress.ip_network(entry, strict=False)
        return addr == ipaddress.ip_address(entry)
    except ValueError:
        return False


def blocked_reason(user: dict, ip: str) -> Optional[str]:
    """Why this user may not use the CRM from `ip` right now, or None when they may."""
    if exempt(user):
        return None
    entries = allowed_ips(user["id"])
    if not entries and not enforced():
        return None   # no address registered and the switch is off: not restricted yet
    if ip and any(_matches(ip, e.get("ip", "")) for e in entries):
        return None
    return (f"Access denied: your IP address ({ip or 'unknown'}) is not registered for this account. "
            "Ask the Super Admin to register it in IP Guard Management.")


def check_login(user: dict, request: Request) -> None:
    """At sign-in, after the password is accepted: keep the address seen, and refuse it if not registered."""
    ip = client_ip(request)
    now = datetime.utcnow().isoformat()
    reason = blocked_reason(user, ip)
    try:
        with store.transaction():
            rec = _record(user["id"])
            if reason:
                rec["lastBlockedIP"], rec["lastBlockedAt"] = ip, now
            else:
                rec["lastSeenIP"], rec["lastSeenAt"] = ip, now
            store.put(ALLOWLIST, user["id"], rec)
    except Exception:
        pass   # keeping the last address is a convenience; it must never stop a sign-in
    if reason:
        audit.record("login_blocked", f"Sign-in refused by IP Guard: {ip or 'unknown address'} is not registered",
                     actor=audit._actor_of(user), status=403)
        raise HTTPException(status_code=403, detail=reason)


def check_request(user: dict, request: Optional[Request]) -> None:
    """On every signed-in request: a session used from an unregistered address ends (the browser signs out)."""
    reason = blocked_reason(user, client_ip(request))
    if reason:
        raise HTTPException(status_code=401, detail=reason)


# ── Super Admin management ────────────────────────────────────────────────────
super_admin = require_roles(list(EXEMPT_ROLES))


class SettingsUpdate(BaseModel):
    enforced: bool


class AddIP(BaseModel):
    ip: str = Field(..., max_length=64)
    label: str = Field("", max_length=120)


def _managed_users(current_user: dict) -> list:
    return [u for u in store.all("users") if is_dev_owner(current_user) or not is_dev_owner(u)]


def _user_or_404(user_id: str, current_user: dict) -> dict:
    user = store.get("users", user_id)
    if not user or (is_dev_owner(user) and not is_dev_owner(current_user)):
        raise HTTPException(status_code=404, detail="User not found")
    return user


def _state(current_user: dict, request: Request) -> dict:
    users = _managed_users(current_user)
    records = store.get_many(ALLOWLIST, [u["id"] for u in users])
    rows = []
    for u in users:
        rec = records.get(u["id"]) or {}
        rows.append({
            "userId": u["id"], "exempt": exempt(u), "status": u.get("status"),
            "ips": rec.get("ips") or [],
            "lastSeenIP": rec.get("lastSeenIP"), "lastSeenAt": rec.get("lastSeenAt"),
            "lastBlockedIP": rec.get("lastBlockedIP"), "lastBlockedAt": rec.get("lastBlockedAt"),
        })
    unregistered = [r["userId"] for r in rows if r["status"] == "Active" and not r["exempt"] and not r["ips"]]
    settings = store.get_value(SETTINGS, {}) or {}
    return {"enforced": bool(settings.get("enforced")), "updatedAt": settings.get("updatedAt"),
            "updatedBy": settings.get("updatedBy"), "yourIP": client_ip(request),
            "users": rows, "unregisteredActiveUsers": unregistered}


@router.get("")
def get_state(request: Request, current_user: dict = Depends(super_admin)):
    return _state(current_user, request)


@router.put("/settings")
def update_settings(req: SettingsUpdate, request: Request, current_user: dict = Depends(super_admin)):
    store.set_value(SETTINGS, {"enforced": req.enforced, "updatedAt": datetime.utcnow().isoformat(),
                               "updatedBy": current_user.get("name") or current_user["id"]})
    _forget()
    audit.record("ip_guard", f"IP Guard enforcement turned {'ON' if req.enforced else 'OFF'}", status=200)
    return _state(current_user, request)


@router.post("/users/{user_id}/ips")
def add_ip(user_id: str, req: AddIP, request: Request, current_user: dict = Depends(super_admin)):
    user = _user_or_404(user_id, current_user)
    try:
        ip = _normalize(req.ip, client_ip(request))
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    with store.transaction():
        rec = _record(user_id)
        ips = rec.setdefault("ips", [])
        if not any(e.get("ip") == ip for e in ips):
            if len(ips) >= MAX_IPS_PER_USER:
                raise HTTPException(status_code=400, detail=f"At most {MAX_IPS_PER_USER} addresses per user.")
            ips.append({"ip": ip, "label": req.label.strip() or "Added by Super Admin",
                        "addedAt": datetime.utcnow().isoformat(), "addedBy": current_user.get("name") or current_user["id"]})
            store.put(ALLOWLIST, user_id, rec)
    _forget(user_id)
    audit.record("ip_guard", f"IP {ip} registered for {user.get('name') or user_id}", collection="users",
                 record_id=user_id, status=200)
    return _state(current_user, request)


@router.delete("/users/{user_id}/ips")
def remove_ips(user_id: str, request: Request, ip: Optional[str] = Query(None, max_length=64),
               current_user: dict = Depends(super_admin)):
    """Remove one address (?ip=…), or every address of the user when no ip is given."""
    user = _user_or_404(user_id, current_user)
    with store.transaction():
        rec = _record(user_id)
        before = rec.get("ips") or []
        rec["ips"] = [e for e in before if ip is not None and e.get("ip") != ip.strip()]
        store.put(ALLOWLIST, user_id, rec)
    _forget(user_id)
    what = f"IP {ip.strip()} removed" if ip is not None else "All registered IPs removed"
    audit.record("ip_guard", f"{what} for {user.get('name') or user_id}", collection="users", record_id=user_id, status=200)
    return _state(current_user, request)


@router.post("/register-last-seen")
def register_last_seen(request: Request, current_user: dict = Depends(super_admin)):
    """Register each active user's last sign-in address, for users who have none registered yet."""
    added = 0
    now = datetime.utcnow().isoformat()
    by = current_user.get("name") or current_user["id"]
    with store.transaction():
        users = [u for u in _managed_users(current_user) if u.get("status") == "Active" and not exempt(u)]
        records = store.get_many(ALLOWLIST, [u["id"] for u in users])
        for u in users:
            rec = records.get(u["id"])
            if not rec or rec.get("ips") or not rec.get("lastSeenIP"):
                continue
            try:
                ip = _normalize(rec["lastSeenIP"], client_ip(request))
            except ValueError:
                continue
            rec["ips"] = [{"ip": ip, "label": "Last sign-in address", "addedAt": now, "addedBy": by}]
            store.put(ALLOWLIST, u["id"], rec)
            added += 1
    _forget()
    audit.record("ip_guard", f"Registered the last sign-in address of {added} user(s)", status=200)
    return {**_state(current_user, request), "added": added}
