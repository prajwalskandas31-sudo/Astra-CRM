import hashlib
import hmac
import json
import os
import secrets
import time
import jwt
from datetime import datetime, timedelta
from typing import Optional
from fastapi import HTTPException, Request, Security, status, Depends
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
try:
    from backend import store
except ImportError:
    import store


# Without a configured secret, a random one is generated per process (tokens then reset on restart).
SECRET_KEY = os.environ.get("JWT_SECRET_KEY") or secrets.token_urlsafe(48)
ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_MINUTES = 600

# The vendor's own superseding role (kill-switch owner). It outranks Super Admin, has every power,
# is created only by backend/seed_dev_owner.py (never through the UI/API), and is hidden from clients:
# it is filtered out of user listings and PRESENTED to the frontend as "Super Admin" (see present_role),
# so a client's own Super Admin never learns it exists. Authority is always keyed off the REAL stored
# role, never the presented one.
DEV_SUPER_ADMIN = "Dev Super Admin"

# Higher rank = more authority. Unknown/custom roles get the lowest rank.
ROLE_RANK = {DEV_SUPER_ADMIN: 6, "Super Admin": 5, "Admin": 4, "Manager": 3, "Team Leader": 2, "Team Lead": 2, "Executive": 1}
ADMIN_ROLES = ["Super Admin", "Admin"]


def is_dev_owner(user: Optional[dict]) -> bool:
    """The vendor's superseding kill-switch owner. Keyed off the real stored role only."""
    return bool(user) and user.get("role") == DEV_SUPER_ADMIN


def present_role(role: Optional[str]) -> str:
    """What the client is told a role is. The hidden dev-super-admin always appears as Super Admin."""
    return "Super Admin" if role == DEV_SUPER_ADMIN else (role or "")

# Fields never sent to non-admin users; password hashes are never sent to anyone.
SENSITIVE_USER_FIELDS = {"bankAccountNumber", "ifscCode", "bankNameAndBranch", "familyReferenceNumber", "documents", "payDetails",
                         "dateOfBirth", "aadhaarNumber", "panNumber", "uanNumber", "currentAddress", "correspondenceAddress"}
SECRET_USER_FIELDS = {"password", "passwordHash", "tokenVersion"}

security = HTTPBearer()


def role_rank(role: Optional[str]) -> int:
    return ROLE_RANK.get(role or "", 0)


def is_admin(user: dict) -> bool:
    # The dev-super-admin outranks everyone, so it counts as admin everywhere is_admin gates.
    return user.get("role") in ADMIN_ROLES or is_dev_owner(user)


DOWNLOAD_DENIED = "Only Admin and Super Admin users can download reports."


def ensure_can_download(user: dict) -> None:
    """Report and document downloads are for Admin / Super Admin only. Everyone else may view the same data
    on screen (when Feature Access grants the block) but never take a file away."""
    if not is_admin(user):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=DOWNLOAD_DENIED)


# ==========================================
# Password hashing (PBKDF2-SHA256)
# ==========================================
_PBKDF2_ITERATIONS = 240_000
_COMMON_PASSWORDS = {"123456", "12345678", "password", "password123", "admin123", "superadmin123",
                     "manager123", "tl123", "executive123", "qwerty123", "letmein123"}


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, _PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${_PBKDF2_ITERATIONS}${salt.hex()}${digest.hex()}"


def verify_password(password: str, stored: Optional[str]) -> bool:
    if not stored or not password:
        # Burn comparable time so unknown accounts are not distinguishable by timing.
        hashlib.pbkdf2_hmac("sha256", (password or "x").encode(), b"0" * 16, _PBKDF2_ITERATIONS)
        return False
    try:
        _, iterations, salt_hex, digest_hex = stored.split("$")
        digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt_hex), int(iterations))
        return hmac.compare_digest(digest.hex(), digest_hex)
    except ValueError:
        return False


def validate_password_strength(password: Optional[str]) -> str:
    if not password or len(password) < 10:
        raise HTTPException(status_code=400, detail="Password must be at least 10 characters long.")
    if password.lower() in _COMMON_PASSWORDS:
        raise HTTPException(status_code=400, detail="Password is too common. Choose a stronger password.")
    return password


def set_user_password(user: dict, password: str) -> None:
    user["passwordHash"] = hash_password(password)
    user.pop("password", None)
    # Invalidates every token issued before the change.
    user["tokenVersion"] = user.get("tokenVersion", 0) + 1


def read_credentials_file() -> Optional[dict]:
    """email -> password from CRM_CREDENTIALS_FILE, or None when no file is configured."""
    path = os.environ.get("CRM_CREDENTIALS_FILE", "")
    if not path:
        return None
    creds = {}
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            for entry in json.load(f):
                creds[entry["email"].strip().lower()] = entry["password"]
    return creds


def seed_password(user: dict, creds: Optional[dict]) -> None:
    """Hash a seed account's password from the credentials file; accounts not listed there cannot log in."""
    plain = (creds or {}).get((user.get("email") or "").lower())
    if plain is None and creds is None:
        plain = user.get("password")  # Local development without a credentials file keeps seed passwords.
    user.pop("password", None)
    user["passwordHash"] = hash_password(plain) if plain else None
    user.setdefault("tokenVersion", 0)


# ==========================================
# Brute-force protection
# ==========================================
_MAX_FAILURES = 5
# An office shares one public IP, so the per-IP limit is looser than the per-account one.
_MAX_FAILURES_PER_IP = 30
_LOCKOUT_SECONDS = 15 * 60
# Counters live in the shared store so every backend worker enforces the same limit.
_FAILURES = "login_failures"


def _recent(key: str, now: float) -> list:
    doc = store.get(_FAILURES, key)
    return [t for t in (doc or {}).get("times", []) if now - t < _LOCKOUT_SECONDS]


def check_not_locked(*keys: str) -> None:
    now = time.time()
    for key in keys:
        limit = _MAX_FAILURES_PER_IP if key.startswith("ip:") else _MAX_FAILURES
        if len(_recent(key, now)) >= limit:
            raise HTTPException(status_code=429, detail="Too many failed attempts. Try again in 15 minutes.")


def record_failure(*keys: str) -> None:
    now = time.time()
    with store.transaction():
        for key in keys:
            store.put(_FAILURES, key, {"id": key, "times": [*_recent(key, now), now][-100:]})


def clear_failures(*keys: str) -> None:
    for key in keys:
        store.delete(_FAILURES, key)


# ==========================================
# Tokens & user views
# ==========================================
def create_access_token(user: dict, expires_delta: Optional[timedelta] = None):
    expire = datetime.utcnow() + (expires_delta or timedelta(minutes=ACCESS_TOKEN_EXPIRE_MINUTES))
    to_encode = {"sub": user["id"], "ver": user.get("tokenVersion", 0), "exp": expire}
    return jwt.encode(to_encode, SECRET_KEY, algorithm=ALGORITHM)


def public_user(user: dict, viewer: Optional[dict] = None) -> dict:
    """Strip secrets always, and personal/financial fields unless the viewer is an admin or the user themself.
    The hidden dev-super-admin role is presented as Super Admin so clients never see it exists."""
    hidden = set(SECRET_USER_FIELDS)
    if viewer is not None and not is_admin(viewer) and viewer.get("id") != user.get("id"):
        hidden |= SENSITIVE_USER_FIELDS
    out = {k: v for k, v in user.items() if k not in hidden}
    if out.get("role") == DEV_SUPER_ADMIN:
        out["role"] = present_role(DEV_SUPER_ADMIN)
    return out


def get_current_user(request: Request, credentials: HTTPAuthorizationCredentials = Security(security)):
    token = credentials.credentials
    try:
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM], options={"require": ["exp", "sub"]})
    except Exception:
        raise HTTPException(status_code=401, detail="Invalid or expired authentication token")

    user = store.get("users", payload.get("sub") or "")
    if user is None or payload.get("ver") != user.get("tokenVersion", 0):
        raise HTTPException(status_code=401, detail="Session is no longer valid. Please sign in again.")
    if user.get("status") != "Active":
        raise HTTPException(status_code=403, detail="Account is disabled/inactive. Contact Super Admin.")
    # IP Guard: only from an address registered on the user's profile (backend/ip_guard.py)
    try:
        from backend import ip_guard
    except ImportError:
        import ip_guard
    ip_guard.check_request(user, request)
    return user


def require_roles(allowed_roles: list[str]):
    def role_checker(current_user: dict = Depends(get_current_user)):
        # The dev-super-admin is the top authority and passes every role gate.
        if current_user["role"] not in allowed_roles and not is_dev_owner(current_user):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Access Denied: Action restricted to roles: {', '.join(allowed_roles)}"
            )
        return current_user
    return role_checker


# ==========================================
# Feature Access (Feature Access Block, collection "rolePermissions")
# ==========================================
# Permissions are set per role: one record per role name {"id": role, "value": {featureId: True/False}}.
# A switch applies to every user of that role; features without a switch keep the role's default.
ROLE_PERMISSIONS = "rolePermissions"
ROLE_ALIASES = {"Team Lead": "Team Leader"}


def permission_role(role: Optional[str]) -> str:
    role = (role or "").strip()
    return ROLE_ALIASES.get(role, role)


def granted_features(user: dict) -> dict:
    """The Super Admin's switches for this user's role: {featureId: True/False}."""
    role = permission_role(user.get("role"))
    perms = (store.get(ROLE_PERMISSIONS, role) or {}).get("value") if role else None
    return perms if isinstance(perms, dict) else {}


def has_feature(user: dict, feature_id: str, default_roles=ADMIN_ROLES) -> bool:
    """An explicit switch in Feature Access wins; otherwise the role's default. The Super Admin always has it."""
    if user.get("role") == "Super Admin" or is_dev_owner(user):
        return True
    explicit = granted_features(user).get(feature_id)
    if isinstance(explicit, bool):
        return explicit
    return user.get("role") in default_roles


def explicitly_granted(user: dict, *feature_ids: str) -> bool:
    """Whether the Super Admin has switched ON one of these blocks for this user's role in Feature Access."""
    perms = granted_features(user)
    return any(perms.get(f) is True for f in feature_ids)


def require_feature(feature_id: str, default_roles=ADMIN_ROLES):
    """Endpoint guard for a block: its default roles, or anyone the Super Admin granted the block to."""
    def feature_checker(current_user: dict = Depends(get_current_user)):
        if not has_feature(current_user, feature_id, default_roles):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                                detail="This block is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
        return current_user
    return feature_checker
