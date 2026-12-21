import copy
import os
import re
import uuid
from datetime import datetime
from typing import List, Optional
from fastapi import FastAPI, Depends, HTTPException, Request, status, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, EmailStr, Field

try:
    from backend import store
    from backend.auth import (create_access_token, get_current_user, require_roles, require_feature, verify_password,
                              set_user_password, validate_password_strength, public_user, is_admin, role_rank,
                              check_not_locked, record_failure, clear_failures,
                              present_role, is_dev_owner, DEV_SUPER_ADMIN, SECRET_KEY, ALGORITHM, has_feature)
    from backend import entitlement
    from backend.leegality import router as leegality_router
    from backend.signatures import router as signatures_router
    from backend import broadcasts
    from backend import reports
    from backend import sync
    from backend import email_kit
    from backend import sale_review
    from backend import client_info_telegram
    from backend import old_client_review
    from backend import service_expiry
    from backend import email_failures
    from backend import broadcast_group
    from backend import kra
    from backend import client_master
    from backend import invoice_block
    from backend import salary
    from backend import running_account
    from backend import payslip
    from backend import audit_report
    from backend import ra_periodic_report
    from backend import annexure_a_saas
    from backend import ra_compliance
    from backend import surveillance_report
    from backend import ip_guard
    from backend import extended_service
    from backend import user_nism
    from backend import user_snapshot
    from backend import user_directory_log
    from backend import research_recommendations
    from backend import audit
    from backend import lead_pool
    from backend.db_init import init_database
except ImportError:
    import store
    from auth import (create_access_token, get_current_user, require_roles, require_feature, verify_password,
                      set_user_password, validate_password_strength, public_user, is_admin, role_rank,
                      check_not_locked, record_failure, clear_failures,
                      present_role, is_dev_owner, DEV_SUPER_ADMIN, SECRET_KEY, ALGORITHM, has_feature)
    import entitlement
    from leegality import router as leegality_router
    from signatures import router as signatures_router
    import broadcasts
    import reports
    import sync
    import email_kit
    import sale_review
    import client_info_telegram
    import old_client_review
    import service_expiry
    import email_failures
    import broadcast_group
    import kra
    import client_master
    import invoice_block
    import salary
    import running_account
    import payslip
    import audit_report
    import ra_periodic_report
    import annexure_a_saas
    import ra_compliance
    import surveillance_report
    import ip_guard
    import extended_service
    import user_nism
    import user_snapshot
    import user_directory_log
    import research_recommendations
    import audit
    import lead_pool
    from db_init import init_database


app = FastAPI(title="Srinivas CRM API", version="1.0.0", docs_url=None, redoc_url=None, openapi_url=None)

# Creates the tables and seeds a brand-new database; a no-op once data exists. In Docker this has
# already run once, before the workers started (deploy/start_backend.sh).
init_database()

# Enable CORS for Node.JS Vite Frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=[o for o in os.environ.get("CORS_ORIGINS", "http://localhost:3000,http://127.0.0.1:3000").split(",") if o],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


# ==========================================
# SaaS kill switch: entitlement gate
# ==========================================
# When the vendor suspends this deployment from the Control Plane, every request is refused with 503
# EXCEPT: health, the public service-status, the login route (so the owner can still sign in), and CORS
# preflight. The dev-super-admin (vendor) always passes, so there is always a way back in. Enrolment is
# opt-in: with no CONTROL_PLANE_* env vars the gate never locks (entitlement.decision() is 'not-enrolled').
ENTITLEMENT_OPEN_PATHS = ("/api/health", "/api/service-status", "/api/auth/login")


def _dev_owner_from_request(request: "Request") -> bool:
    """True when the request carries a valid token for the hidden dev-super-admin (kill-switch owner)."""
    auth_header = request.headers.get("authorization") or request.headers.get("Authorization") or ""
    if not auth_header.lower().startswith("bearer "):
        return False
    token = auth_header.split(" ", 1)[1].strip()
    try:
        import jwt
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM], options={"require": ["exp", "sub"]})
        user = store.get("users", payload.get("sub") or "")
        return bool(user) and user.get("tokenVersion", 0) == payload.get("ver") and is_dev_owner(user)
    except Exception:
        return False


@app.middleware("http")
async def entitlement_gate(request: Request, call_next):
    if request.method == "OPTIONS" or request.url.path in ENTITLEMENT_OPEN_PATHS \
            or not entitlement.decision().locked:
        return await call_next(request)
    # Suspended: the vendor (dev-super-admin) still gets through; everyone else is locked out.
    if _dev_owner_from_request(request):
        return await call_next(request)
    info = entitlement.status_for_client()
    # This gate runs outside the CORS middleware, so echo an allow-origin header or the browser can't read the 503.
    origin = request.headers.get("origin") or "*"
    return JSONResponse(status_code=503, content={
        "suspended": True,
        "detail": info["message"],
        "message": info["message"],
    }, headers={"Access-Control-Allow-Origin": origin})


app.include_router(leegality_router)
app.include_router(signatures_router)
app.include_router(broadcasts.router)
app.include_router(reports.router)
app.include_router(sync.router)
app.include_router(lead_pool.router)
app.include_router(email_kit.router)
app.include_router(sale_review.router)
app.include_router(client_info_telegram.router)
app.include_router(old_client_review.router)
app.include_router(service_expiry.router)
app.include_router(email_failures.router)
app.include_router(broadcast_group.router)
app.include_router(kra.router)
app.include_router(client_master.router)
app.include_router(invoice_block.router)
app.include_router(salary.router)
app.include_router(running_account.router)
app.include_router(payslip.router)
app.include_router(audit_report.router)
app.include_router(ra_periodic_report.router)
app.include_router(annexure_a_saas.router)
app.include_router(ra_compliance.router)
app.include_router(surveillance_report.router)
app.include_router(ip_guard.router)
app.include_router(extended_service.router)
app.include_router(user_nism.router)
app.include_router(user_snapshot.router)
app.include_router(user_directory_log.router)
app.include_router(research_recommendations.router)
app.include_router(audit.router)
# Audit Logs: outermost, so it sees every request (including ones the kill-switch gate refuses)
app.add_middleware(audit.AuditMiddleware)


# Warm the kill-switch entitlement cache once at boot (off the request path), so a freshly
# enrolled deployment serves with a real status instead of briefly failing closed. No-op when
# the deployment is not enrolled (no CONTROL_PLANE_* env).
@app.on_event("startup")
def start_audit_retention():
    audit.start_pruner()   # Audit Logs keep 1 year; the clean-up runs at start and daily


@app.on_event("startup")
def warm_entitlement():
    entitlement.warm()


# Build the leads' lookup index (PAN / phone / unassigned pool) at boot when its version changed, so the one-time
# rebuild happens during the deploy restart and not in the middle of someone's Assign click. Other workers wait for
# the first one and then find it built.
@app.on_event("startup")
def warm_lead_index():
    try:
        store.count_by_key("leads", "pool", "*")
        store.count_by_key("masterRecords", "phone", "")
    except Exception as exc:   # never stop the server from starting; the index is built on first use instead
        print(f"Lead index warm-up skipped: {exc}")


# Telegram pollers for Trade Call Broadcasts; off when no bots are configured in backend/.env
@app.on_event("startup")
def start_broadcast_pollers():
    # With several workers only one may poll Telegram, or every call would be sent once per worker
    if os.environ.get("BROADCAST_POLLERS_DISABLED") != "1" and broadcasts.claim_poller_role():
        broadcasts.start_pollers()
        # Client Information review group (Approve / Reject before the Sale Approval queue)
        sale_review.start()
        # Research reports are built one at a time in this same worker
        reports.start_worker()
        # Telegram calls not yet in Records for Research Recommendations
        research_recommendations.capture_in_background()
        # Expired services: disabled in the Telegram Control Block and sent the Service Expiry Email
        service_expiry.start_worker()
        # Broadcast_group messages -> a notification for every CRM user
        broadcast_group.start()


@app.on_event("shutdown")
def stop_broadcast_pollers():
    broadcasts.stop_pollers()
    sale_review.stop()
    service_expiry.stop_worker()
    broadcast_group.stop()

# Pydantic Schemas
class LoginRequest(BaseModel):
    email: str
    password: str

class UserCreate(BaseModel):
    name: str
    mobile: str
    password: str
    role: str = "Executive"
    email: Optional[str] = ""
    reportingTo: Optional[str] = "Sreenivasulu"
    employeeId: Optional[str] = None
    officeNumber: Optional[str] = ""
    officialEmail: Optional[str] = ""
    dateOfBirth: Optional[str] = ""
    dateOfJoining: Optional[str] = ""
    aadhaarNumber: Optional[str] = ""
    panNumber: Optional[str] = ""
    uanNumber: Optional[str] = ""
    currentAddress: Optional[str] = ""
    correspondenceAddress: Optional[str] = ""
    bankAccountNumber: Optional[str] = ""
    ifscCode: Optional[str] = ""
    bankNameAndBranch: Optional[str] = ""
    familyReferenceNumber: Optional[str] = ""
    referredBy: Optional[str] = ""
    branchId: Optional[str] = ""
    payType: Optional[str] = ""
    education: Optional[str] = ""
    nism: Optional[dict] = None
    payDetails: Optional[dict] = None
    companyAssets: Optional[List[str]] = []
    companyAssetDeviceIds: Optional[dict] = None   # asset id -> the device's ID / serial number (optional)
    documents: Optional[List[dict]] = []

class UserUpdate(BaseModel):
    name: Optional[str] = None
    mobile: Optional[str] = None
    role: Optional[str] = None
    email: Optional[str] = None
    reportingTo: Optional[str] = None
    officeNumber: Optional[str] = None
    officialEmail: Optional[str] = None
    dateOfBirth: Optional[str] = None
    dateOfJoining: Optional[str] = None
    aadhaarNumber: Optional[str] = None
    panNumber: Optional[str] = None
    uanNumber: Optional[str] = None
    currentAddress: Optional[str] = None
    correspondenceAddress: Optional[str] = None
    bankAccountNumber: Optional[str] = None
    ifscCode: Optional[str] = None
    bankNameAndBranch: Optional[str] = None
    familyReferenceNumber: Optional[str] = None
    referredBy: Optional[str] = None
    branchId: Optional[str] = None
    payType: Optional[str] = None
    education: Optional[str] = None
    nism: Optional[dict] = None
    payDetails: Optional[dict] = None
    companyAssets: Optional[List[str]] = None
    companyAssetDeviceIds: Optional[dict] = None
    documents: Optional[List[dict]] = None

class PasswordChange(BaseModel):
    newPassword: str

class PasswordVerify(BaseModel):
    password: str
    scope: str = "self"  # "self" (caller's own), "admin" (any active Admin/Super Admin), or "self_or_admin"

class LeadReassignDelete(BaseModel):
    targetUserId: str

class DispositionCreate(BaseModel):
    name: str
    description: Optional[str] = ""
    color: Optional[str] = "purple"
    # "Enable Date & Time Picker": choosing this outcome asks the agent for a follow-up date and time
    requiresDateTimePicker: Optional[bool] = False

class LeadDispositionUpdate(BaseModel):
    dispositionName: str
    callNotes: Optional[str] = ""

class LeadReassignRequest(BaseModel):
    fromUserId: str
    toUserId: str
    quantity: Optional[int] = None
    language: Optional[str] = None
    disposition: Optional[str] = None
    date: Optional[str] = None
    dateMode: Optional[str] = "single"
    startDate: Optional[str] = None
    endDate: Optional[str] = None

class LanguageLeadAssignRequest(BaseModel):
    language: str = Field(..., max_length=50)
    quantity: int
    targetUserId: str = Field(..., max_length=100)
    requestId: Optional[str] = Field(None, max_length=100)   # a lead request this allocation fulfils (removed with it)
    sourceFile: Optional[str] = Field(None, max_length=300)  # only leads of this uploaded file (Lead Summary's Source File)

class SaleRegister(BaseModel):
    clientName: str
    amount: str
    employeeName: Optional[str] = None
    mitcStatus: Optional[str] = "Verified"
    complianceStatus: Optional[str] = "Compliant"

class CustomRoleCreate(BaseModel):
    roleName: str
    level: str = "Level 2"
    accessScope: str = "Departmental"

class DocumentTypeCreate(BaseModel):
    name: str
    description: Optional[str] = ""
    required: Optional[bool] = False

class DocumentTypeUpdate(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    required: Optional[bool] = None

class UserDocumentUpload(BaseModel):
    documentTypeId: str
    documentName: str
    fileName: str
    fileType: str
    fileSize: str
    fileData: str

# Health Check
@app.get("/api/client-ip")
def client_ip(request: Request):
    """The caller's IP address as this server sees it (nginx passes it in X-Real-IP), so the browser's
    IP-restriction check needs no third-party lookup service."""
    return {"ip": request.headers.get("x-real-ip") or (request.client.host if request.client else None)}


@app.get("/api/health")
def health_check():
    store.cursor()  # fails (500) when the database is unreachable
    return {"status": "online", "system": "Srinivas CRM FastAPI Backend"}


@app.get("/api/service-status")
def service_status(request: Request):
    """Public: whether this deployment is suspended and the vendor's message. If the caller is the hidden
    dev-super-admin, 'bypass' is true so their screen is never locked. The lock screen polls this without a
    session, so a suspended client can still render the message."""
    info = entitlement.status_for_client()
    info["bypass"] = _dev_owner_from_request(request)
    return info

# Authentication Routes
def _digits(value: Optional[str]) -> str:
    return "".join(ch for ch in (value or "") if ch.isdigit())

def _normalize_identifier(identifier: str) -> str:
    """Canonical login identifier: a phone-shaped input becomes its digits, anything else is lowercased."""
    ident = (identifier or "").strip()
    if ident and all(ch.isdigit() or ch in "+- ()" for ch in ident):
        return _digits(ident)
    return ident.lower()

def _user(user_id: str) -> Optional[dict]:
    return store.get("users", user_id)

def _save_user(user: dict) -> dict:
    store.put("users", user["id"], user)
    return user

def _find_login_user(identifier: str):
    ident = _normalize_identifier(identifier)
    if not ident:
        return None
    users = store.all("users")
    # Email/employee ID are exact identities and take precedence, so nobody can shadow them via their mobile.
    exact = [u for u in users if ident in ((u.get("email") or "").lower(), (u.get("employeeId") or "").lower())]
    if exact:
        return exact[0] if len(exact) == 1 else None
    if not ident.isdigit():
        # Full user name, as typed on the Add User page (case and extra spaces ignored; names are unique).
        name = " ".join(ident.split())
        named = [u for u in users if " ".join((u.get("name") or "").lower().split()) == name]
        return named[0] if len(named) == 1 else None
    if len(ident) < 10:
        return None
    matches = [u for u in users if ident == _digits(u.get("mobile"))]
    # An identifier that matches more than one account is refused rather than guessed.
    return matches[0] if len(matches) == 1 else None

USER_NAME_MAX = 100


def _ensure_unique_identity(exclude: Optional[dict] = None, name=None, email=None, mobile=None, employee_id=None):
    """Names (used for lead ownership), emails, mobiles and employee IDs (used to sign in) must be unique."""
    # Names are printed into reports and documents: no HTML markup, and a sensible length
    if name is not None and (re.search(r"[<>]", name) or not name.strip() or len(name) > USER_NAME_MAX):
        raise HTTPException(status_code=400, detail=f"Name must be 1-{USER_NAME_MAX} characters, without < or >.")
    for u in store.all("users"):
        if exclude is not None and u["id"] == exclude["id"]:
            continue
        if name is not None and (u.get("name") or "").strip().lower() == name.strip().lower():
            raise HTTPException(status_code=400, detail="A user with this name already exists.")
        if email is not None and (u.get("email") or "").lower() == email:
            raise HTTPException(status_code=400, detail="A user with this email already exists.")
        if mobile is not None and _digits(mobile) and _digits(u.get("mobile")) == _digits(mobile):
            raise HTTPException(status_code=400, detail="A user with this mobile number already exists.")
        if employee_id is not None and (u.get("employeeId") or "").lower() == employee_id.strip().lower():
            raise HTTPException(status_code=400, detail="A user with this employee ID already exists.")

ACCOUNT_WIDE_FAILURES = 50                 # failed sign-ins on one account in 15 minutes, from any address
KNOWN_LOGIN_ADDRESSES = "login_known_addresses"   # "<userId>|ip:<address>" that signed in successfully


def auth_recent_failures(key: str) -> list:
    from time import time as _t
    try:
        from backend import auth as _auth
    except ImportError:
        import auth as _auth
    return _auth._recent(key, _t())


@app.post("/api/auth/login")
def login(req: LoginRequest, request: Request):
    ip_key = f"ip:{request.headers.get('x-real-ip') or (request.client.host if request.client else 'unknown')}"
    user = _find_login_user(req.email)
    # Lock by account, not by spelling: every identifier for the same user shares one counter. The counter is per
    # account AND address, so wrong passwords typed elsewhere can never lock the real user out of their own
    # sign-in (no password reset is needed or offered); guessing from many addresses still meets the per-IP limit.
    account = f"acct:{user['id']}" if user else f"acct:unknown:{_normalize_identifier(req.email)}"
    account_key = f"{account}|{ip_key}"
    typed = (req.email or "")[:120]
    try:
        check_not_locked(ip_key, account_key)
    except HTTPException:
        audit.record("login_blocked", f"Sign-in blocked (too many failed attempts) for '{typed}'",
                     actor=audit._actor_of(user), status=429)
        raise
    # Guessing spread over many addresses: after ACCOUNT_WIDE_FAILURES for one account, only addresses that have
    # signed in to it successfully before may keep trying (the real user's own office / home stays open)
    known_key = f"{user['id']}|{ip_key}" if user else ""
    if (len(auth_recent_failures(account)) >= ACCOUNT_WIDE_FAILURES
            and not (known_key and store.get(KNOWN_LOGIN_ADDRESSES, known_key))):
        audit.record("login_blocked", f"Sign-in blocked (account-wide limit) for '{typed}'",
                     actor=audit._actor_of(user), status=429)
        raise HTTPException(status_code=429, detail="Too many failed attempts. Try again in 15 minutes.")

    if not user or not verify_password(req.password, user.get("passwordHash")):
        record_failure(ip_key, account_key, account)
        audit.record("login_failed", f"Failed sign-in for '{typed}'" + ("" if user else " (no such user)"),
                     actor=audit._actor_of(user), status=401)
        raise HTTPException(status_code=401, detail="Invalid credentials. Check your username/email/mobile and password.")

    if user["status"] != "Active":
        audit.record("login_failed", f"Sign-in refused: account is {user['status']}", actor=audit._actor_of(user), status=403)
        raise HTTPException(status_code=403, detail="Account is disabled/inactive. Contact Super Admin.")

    ip_guard.check_login(user, request)   # IP Guard: only from an address registered on the user's profile

    audit.set_actor(user)
    audit.record("login", f"{user.get('name') or user['id']} signed in (as '{typed}')", actor=audit._actor_of(user), status=200)
    clear_failures(account_key)
    store.put(KNOWN_LOGIN_ADDRESSES, known_key, {"id": known_key, "at": datetime.utcnow().isoformat()})
    token = create_access_token(user)
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user["id"],
            "name": user["name"],
            "email": user["email"],
            # The hidden dev-super-admin is presented as Super Admin to the client (see auth.present_role).
            "role": present_role(user["role"]),
            "mobile": user["mobile"],
            "employeeId": user["employeeId"],
            "reportingTo": user["reportingTo"]
        }
    }

@app.get("/api/auth/me")
def get_me(current_user: dict = Depends(get_current_user)):
    return public_user(current_user)

@app.post("/api/auth/verify-password")
def verify_password_endpoint(req: PasswordVerify, current_user: dict = Depends(get_current_user)):
    """Re-authentication for sensitive in-app actions (signature vault, IP guard, admin overrides)."""
    key = f"verify:{current_user['id']}"
    check_not_locked(key)
    admins = [u for u in store.all("users") if is_admin(u) and u.get("status") == "Active"]
    if req.scope == "admin":
        candidates = admins
    elif req.scope == "self_or_admin":
        candidates = [current_user] + admins
    else:
        candidates = [current_user]
    if not any(verify_password(req.password, u.get("passwordHash")) for u in candidates):
        record_failure(key)
        raise HTTPException(status_code=401, detail="Incorrect password.")
    clear_failures(key)
    return {"verified": True}

# Users Directory Routes
def _guard_dev_owner(target: Optional[dict], current_user: dict) -> None:
    """Keep the hidden dev-super-admin untouchable by anyone but itself: a client's own Super Admin must
    not see, edit, disable, re-password or delete it. Answer 404 so its very existence stays hidden."""
    if target is not None and is_dev_owner(target) and not is_dev_owner(current_user):
        raise HTTPException(status_code=404, detail="User not found")


def _reject_dev_role(role: Optional[str], current_user: dict) -> None:
    """The dev-super-admin role can never be granted through the API; it exists only via seed_dev_owner.py."""
    if role == DEV_SUPER_ADMIN and not is_dev_owner(current_user):
        raise HTTPException(status_code=400, detail="Invalid role.")


@app.get("/api/users")
def get_users(status_filter: Optional[str] = None, current_user: dict = Depends(get_current_user)):
    users = store.all("users")
    if status_filter and status_filter != "All":
        users = [u for u in users if u["status"] == status_filter]
    # The hidden dev-super-admin (kill-switch owner) is never listed to anyone but itself.
    if not is_dev_owner(current_user):
        users = [u for u in users if not is_dev_owner(u)]
    return [public_user(u, current_user) for u in users]

def _next_employee_id() -> str:
    """EMP-<n>, never one already taken (a deleted user frees a count, not the ID)."""
    taken = {(u.get("employeeId") or "").strip().lower() for u in store.all("users")}
    n = store.count("users") + 100
    while f"emp-{n}" in taken:
        n += 1
    return f"EMP-{n}"


@app.post("/api/users")
def create_user(req: UserCreate, current_user: dict = Depends(require_roles(["Super Admin"]))):
    _reject_dev_role(req.role, current_user)
    # Rule check for Executive: must have reporting person selected
    if req.role == "Executive" and not req.reportingTo:
        raise HTTPException(status_code=400, detail="Executive Team Selection Rule: Reporting TL/Manager required.")
    if req.role in ["Team Leader", "Team Lead"] and not req.reportingTo:
        raise HTTPException(status_code=400, detail="Team Leader Selection Rule: Reporting Manager required.")
    validate_password_strength(req.password)
    email = (req.email or "").strip().lower()
    if not email:
        raise HTTPException(status_code=400, detail="Email is required.")
    _ensure_unique_identity(name=req.name, email=email, mobile=req.mobile, employee_id=req.employeeId)

    new_user = {
        "id": f"usr-{uuid.uuid4().hex[:12]}",
        "name": req.name,
        "mobile": req.mobile,
        "role": req.role,
        "email": email,
        "reportingTo": req.reportingTo or "Sreenivasulu",
        "employeeId": (req.employeeId or "").strip() or _next_employee_id(),
        "officeNumber": (req.officeNumber or "").strip(),
        "officialEmail": (req.officialEmail or "").strip().lower(),
        **_clean_personal_details(req),
        "status": "Active",
        "expiryDate": "27-07-2027",
        "bankAccountNumber": req.bankAccountNumber or "",
        "ifscCode": req.ifscCode or "",
        "bankNameAndBranch": req.bankNameAndBranch or "",
        "familyReferenceNumber": req.familyReferenceNumber or "",
        "referredBy": req.referredBy or "",
        "branchId": req.branchId or "",
        "payType": _clean_pay_type(req.payType),
        "education": _clean_education(req.education),
        "nism": user_nism.clean_details(req.nism),
        "payDetails": _clean_pay_details(req.payType, req.payDetails),
        "companyAssets": _clean_asset_ids(req.companyAssets),
        "companyAssetDeviceIds": _clean_asset_device_ids(req.companyAssetDeviceIds, _clean_asset_ids(req.companyAssets)),
        "documents": req.documents or []
    }
    set_user_password(new_user, req.password)
    _save_user(new_user)
    user_directory_log.log_created(new_user, current_user)
    return public_user(new_user)

# Personal details captured on the Add / Edit User form
PERSONAL_DETAIL_FIELDS = ("dateOfBirth", "dateOfJoining", "aadhaarNumber", "panNumber", "uanNumber", "currentAddress", "correspondenceAddress")
_PAN_RE = re.compile(r"[A-Z]{5}[0-9]{4}[A-Z]")

def _clean_personal_details(req, only_given: bool = False) -> dict:
    """Validated personal details from a create/update request. With only_given, fields left as None are skipped."""
    clean = {}
    for key in PERSONAL_DETAIL_FIELDS:
        raw = getattr(req, key, None)
        if raw is None and only_given:
            continue
        value = " ".join(str(raw or "").split()) if key.endswith("Address") else str(raw or "").strip()
        if not value:
            clean[key] = ""
            continue
        if key in ("dateOfBirth", "dateOfJoining"):
            label = "Date of Birth" if key == "dateOfBirth" else "Date of Joining"
            try:
                day = datetime.strptime(value, "%Y-%m-%d").date()
            except ValueError:
                raise HTTPException(status_code=400, detail=f"{label} must be a valid date (YYYY-MM-DD).")
            if key == "dateOfBirth" and day >= datetime.now().date():
                raise HTTPException(status_code=400, detail="Date of Birth must be in the past.")
        elif key == "aadhaarNumber":
            value = re.sub(r"[\s-]", "", value)
            if not re.fullmatch(r"[2-9][0-9]{11}", value):
                raise HTTPException(status_code=400, detail="Aadhaar Number must be 12 digits (cannot start with 0 or 1).")
        elif key == "panNumber":
            value = value.upper()
            if not _PAN_RE.fullmatch(value):
                raise HTTPException(status_code=400, detail="PAN Number must look like ABCDE1234F.")
        elif key == "uanNumber":
            value = re.sub(r"[\s-]", "", value)
            if not re.fullmatch(r"[0-9]{12}", value):
                raise HTTPException(status_code=400, detail="UAN Number must be 12 digits.")
        elif len(value) > 500:
            raise HTTPException(status_code=400, detail="Address must be 500 characters or fewer.")
        clean[key] = value
    return clean

PAY_TYPES = ("Commission", "Salary", "Salary plus Incentives")
EDUCATION_LEVELS = ("Graduate", "Non-Graduate")  # kept in step with EDUCATION_LEVELS in UserModal.jsx

def _clean_education(value: Optional[str]) -> str:
    """Education background: one of EDUCATION_LEVELS, or "" when not set."""
    value = (value or "").strip()
    if value and value not in EDUCATION_LEVELS:
        raise HTTPException(status_code=400, detail=f"Education must be one of: {', '.join(EDUCATION_LEVELS)}.")
    return value

def _clean_pay_type(pay_type: Optional[str]) -> str:
    """How the user is paid: one of PAY_TYPES, or "" when not set."""
    value = (pay_type or "").strip()
    if value and value not in PAY_TYPES:
        raise HTTPException(status_code=400, detail=f"Pay Type must be one of: {', '.join(PAY_TYPES)}.")
    return value

# Pay Type -> the numeric pay figures it carries: {key: (label, max allowed or None)}
PAY_DETAIL_FIELDS = {
    "Commission": {
        "commissionPercent": ("Commission %", 100),
    },
    "Salary": {
        "fixedSalary": ("Fixed Salary Value", None),
        "targetValue": ("Target Value", None),
    },
    "Salary plus Incentives": {
        "fixedSalary": ("Fixed Salary", None),
        "targetValue": ("Target", None),
        "incentivePercent": ("Incentive %", 100),
    },
}

def _clean_pay_details(pay_type: Optional[str], details: Optional[dict]) -> dict:
    """The pay figures for this Pay Type as non-negative numbers; blanks are dropped, other keys ignored."""
    fields = PAY_DETAIL_FIELDS.get((pay_type or "").strip(), {})
    clean = {}
    for key, (label, limit) in fields.items():
        raw = (details or {}).get(key)
        if raw is None or str(raw).strip() == "":
            continue
        try:
            value = float(str(raw).strip())
        except ValueError:
            raise HTTPException(status_code=400, detail=f"{label} must be a number.")
        if value != value or value < 0 or (limit is not None and value > limit):
            bound = f"between 0 and {limit}" if limit is not None else "0 or more"
            raise HTTPException(status_code=400, detail=f"{label} must be {bound}.")
        clean[key] = int(value) if value.is_integer() else value
    return clean

def _clean_asset_ids(asset_ids: Optional[List[str]]) -> List[str]:
    """Ids of the company assets handed to a user, without blanks or repeats."""
    return list(dict.fromkeys(str(a).strip() for a in (asset_ids or []) if str(a).strip()))[:10]

ASSET_DEVICE_ID_MAX = 100

def _clean_asset_device_ids(device_ids, asset_ids: List[str]) -> dict:
    """{asset id: device ID / serial number} for the user's assets; blanks and other assets are dropped."""
    if not isinstance(device_ids, dict):
        return {}
    allowed = set(asset_ids or [])
    out = {}
    for key, value in device_ids.items():
        key, value = str(key).strip(), str(value if value is not None else "").strip()[:ASSET_DEVICE_ID_MAX]
        if key in allowed and value:
            out[key] = value
    return out

# Name is excluded: lead ownership can fall back to name matching, so only admins may rename.
_SELF_EDITABLE_FIELDS = {"mobile", "bankAccountNumber", "ifscCode", "bankNameAndBranch", "familyReferenceNumber", "referredBy"}

@app.put("/api/users/{user_id}")
def update_user(user_id: str, req: UserUpdate, current_user: dict = Depends(get_current_user)):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    _reject_dev_role(req.role, current_user)

    # Only fields whose value actually changes count (the edit form resends unchanged role/email).
    # A blank sent for a field the user never had (e.g. new personal details on older users) is no change either.
    changed = {k for k, v in req.model_dump().items()
               if v is not None and v != user.get(k) and not (v in ("", {}) and user.get(k) is None)}
    is_self = user["id"] == current_user["id"]
    if current_user["role"] == "Super Admin":
        if is_self and req.role is not None and req.role != "Super Admin":
            raise HTTPException(status_code=400, detail="Super Admin cannot remove their own Super Admin role.")
    elif current_user["role"] == "Admin" and not is_self:
        # Admins manage lower-ranked staff, but cannot touch identity/role fields.
        if role_rank(user["role"]) >= role_rank("Admin"):
            raise HTTPException(status_code=403, detail="Access Denied: Admins cannot edit Admin or Super Admin accounts.")
        if changed - _SELF_EDITABLE_FIELDS - {"name", "reportingTo", "branchId", "payType", "payDetails", "education", "nism", "officeNumber", "officialEmail", "companyAssets", "companyAssetDeviceIds", *PERSONAL_DETAIL_FIELDS}:
            raise HTTPException(status_code=403, detail="Access Denied: Only Super Admin can change role, email or documents.")
    elif is_self:
        if changed - _SELF_EDITABLE_FIELDS:
            raise HTTPException(status_code=403, detail="Access Denied: You can only edit your own contact and bank details.")
    else:
        raise HTTPException(status_code=403, detail="Access Denied: You can only edit your own profile.")
    if req.email is not None:
        req.email = req.email.strip().lower()
    _ensure_unique_identity(
        exclude=user,
        name=req.name if "name" in changed else None,
        email=req.email if "email" in changed else None,
        mobile=req.mobile if "mobile" in changed else None,
    )

    before = copy.deepcopy(user)
    if req.name is not None: user["name"] = req.name
    if req.mobile is not None: user["mobile"] = req.mobile
    if req.role is not None: user["role"] = req.role
    if req.email is not None: user["email"] = req.email
    if req.reportingTo is not None: user["reportingTo"] = req.reportingTo
    if req.officeNumber is not None: user["officeNumber"] = req.officeNumber.strip()
    if req.officialEmail is not None: user["officialEmail"] = req.officialEmail.strip().lower()
    user.update(_clean_personal_details(req, only_given=True))
    if req.bankAccountNumber is not None: user["bankAccountNumber"] = req.bankAccountNumber
    if req.ifscCode is not None: user["ifscCode"] = req.ifscCode
    if req.bankNameAndBranch is not None: user["bankNameAndBranch"] = req.bankNameAndBranch
    if req.familyReferenceNumber is not None: user["familyReferenceNumber"] = req.familyReferenceNumber
    if req.referredBy is not None: user["referredBy"] = req.referredBy
    if req.branchId is not None: user["branchId"] = req.branchId
    if req.payType is not None: user["payType"] = _clean_pay_type(req.payType)
    if req.education is not None: user["education"] = _clean_education(req.education)
    if req.nism is not None: user["nism"] = user_nism.clean_details(req.nism)
    if req.payType is not None or req.payDetails is not None:
        # Figures that don't belong to the (new) Pay Type are dropped
        details = req.payDetails if req.payDetails is not None else user.get("payDetails")
        user["payDetails"] = _clean_pay_details(user.get("payType"), details)
    if req.companyAssets is not None: user["companyAssets"] = _clean_asset_ids(req.companyAssets)
    if req.companyAssets is not None or req.companyAssetDeviceIds is not None:
        # IDs are kept only for assets the user still has
        ids = req.companyAssetDeviceIds if req.companyAssetDeviceIds is not None else user.get("companyAssetDeviceIds")
        user["companyAssetDeviceIds"] = _clean_asset_device_ids(ids, user.get("companyAssets") or [])
    if req.documents is not None: user["documents"] = req.documents

    _save_user(user)
    user_directory_log.log_updated(before, user, current_user)
    return public_user(user)

@app.put("/api/users/{user_id}/toggle-status")
def toggle_user_status(user_id: str, current_user: dict = Depends(require_roles(["Super Admin", "Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    if user["id"] == current_user["id"]:
        raise HTTPException(status_code=400, detail="You cannot change your own account status.")
    if current_user["role"] != "Super Admin" and role_rank(user["role"]) >= role_rank("Admin"):
        raise HTTPException(status_code=403, detail="Access Denied: Admins cannot change Admin or Super Admin accounts.")

    before = copy.deepcopy(user)
    user["status"] = "Inactive" if user["status"] == "Active" else "Active"
    user["tokenVersion"] = user.get("tokenVersion", 0) + 1
    _save_user(user)
    user_directory_log.log_status(before, user, current_user)
    return public_user(user)

@app.put("/api/users/{user_id}/password")
def change_user_password(user_id: str, req: PasswordChange, current_user: dict = Depends(require_roles(["Super Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)

    validate_password_strength(req.newPassword)
    set_user_password(user, req.newPassword)
    _save_user(user)
    user_directory_log.log_password(user, current_user)
    return {"message": f"Password updated for user {user['name']}"}

@app.post("/api/users/{user_id}/reassign-and-delete")
def delete_user_with_reassignment(user_id: str, req: LeadReassignDelete, current_user: dict = Depends(require_roles(["Super Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)

    if user["id"] == current_user["id"]:
        raise HTTPException(status_code=400, detail="You cannot delete your own account.")
    target_user = _user(req.targetUserId)
    if not target_user or target_user["id"] == user["id"]:
        raise HTTPException(status_code=400, detail="Target user for lead reassignment not found")

    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")

    # Reassign all active leads
    reassigned_count = 0
    with store.transaction():
        for lead in store.all("leads", [user_id]):
            _assign(lead, target_user, f"Pre-deletion lead reassigned to {target_user['name']} by Super Admin", now_str)
            reassigned_count += 1
        store.delete("users", user_id)
    user_directory_log.log_deleted(user, current_user, f"{reassigned_count} reassigned to {target_user['name']}")
    return {"message": f"Reassigned {reassigned_count} leads to {target_user['name']} and deleted user {user['name']}."}

@app.delete("/api/users/{user_id}")
def delete_user(user_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    if user["id"] == current_user["id"]:
        raise HTTPException(status_code=400, detail="You cannot delete your own account.")
    if store.all("leads", [user_id]):
        raise HTTPException(status_code=400, detail="User still holds leads. Reassign them before deleting.")
    store.delete("users", user_id)
    user_directory_log.log_deleted(user, current_user)
    for doc in user_nism._docs_of(user_id):  # the user's NISM documents go with them
        store.delete(user_nism.DOC_FILES, doc["id"])
        store.delete(user_nism.DOCS, doc["id"])
    return {"message": f"Deleted user {user['name']}."}

# Dispositions & Pipeline Routes (Block 2)
@app.get("/api/dispositions")
def get_dispositions(current_user: dict = Depends(get_current_user)):
    return store.all("dispositions")

@app.post("/api/dispositions")
def create_disposition(req: DispositionCreate, current_user: dict = Depends(require_feature("dispositions", ("Super Admin",)))):
    new_disp = {
        "id": f"disp-{int(datetime.utcnow().timestamp())}",
        "name": req.name,
        "description": req.description,
        "color": req.color,
        "requiresDateTimePicker": bool(req.requiresDateTimePicker),
        "isDefault": False
    }
    store.put("dispositions", new_disp["id"], new_disp)
    return new_disp

@app.put("/api/dispositions/{disp_id}")
def update_disposition(disp_id: str, req: DispositionCreate, current_user: dict = Depends(require_feature("dispositions", ("Super Admin",)))):
    disp = store.get("dispositions", disp_id)
    if not disp:
        raise HTTPException(status_code=404, detail="Disposition not found")

    disp["name"] = req.name
    if "description" in req.model_fields_set:   # the Dispositions form does not send one: keep what is saved
        disp["description"] = req.description
    disp["color"] = req.color
    disp["requiresDateTimePicker"] = bool(req.requiresDateTimePicker)
    store.put("dispositions", disp_id, disp)
    return disp

@app.delete("/api/dispositions/{disp_id}")
def delete_disposition(disp_id: str, current_user: dict = Depends(require_feature("dispositions", ("Super Admin",)))):
    disp = store.get("dispositions", disp_id)
    if not disp:
        raise HTTPException(status_code=404, detail="Disposition not found")

    store.delete("dispositions", disp_id)
    return {"message": "Disposition deleted successfully"}

# Leads & Post-Call Workflow Routes
def _lead_owner_id(lead: dict):
    for key in ("assignedToId", "assigned_user_id"):
        value = lead.get(key)
        if value not in (None, "", "unassigned"):
            return value
    return None

def _lead_visible_to(lead: dict, user: dict) -> bool:
    if user["role"] == "Super Admin":
        return True
    # The current owner is assignedToId (as in sync._lead_owner); assigned_user_id is only a
    # fallback, so a stale copy left by an older re-assignment can't keep the lead with its previous owner.
    owner_id = _lead_owner_id(lead)
    # Name matching is only a fallback for legacy leads that carry no owner ID.
    owned = user["id"] == owner_id if owner_id else (lead.get("assignedToName") or "").strip().lower() == user["name"].strip().lower()
    return (
        owned
        and not lead.get("isUnassigned") and lead.get("assignedToId") != "unassigned" and lead.get("assignedToName") != "Unassigned"
    )

def _assign(lead: dict, target_user: dict, history_text: str, now_str: str) -> None:
    """Give a lead to target_user, record why, and save it."""
    lead["assignedToId"] = target_user["id"]
    lead["assigned_user_id"] = target_user["id"]
    lead["assignedToName"] = target_user["name"]
    # Overwrite every owner field, so nothing left from the previous owner keeps the lead in their list
    lead["assignedToEmail"] = target_user.get("email") or ""
    lead["assignedToRole"] = target_user.get("role") or "Executive"
    lead["isUnassigned"] = False
    lead.setdefault("history", []).append({"date": now_str, "text": history_text})
    store.put("leads", lead["id"], lead)

@app.get("/api/leads")
def get_leads(current_user: dict = Depends(get_current_user)):
    # Scoped lead visibility based on role (browsers use /api/sync; this also matches legacy leads by name)
    return [l for l in store.all("leads") if _lead_visible_to(l, current_user)]

@app.post("/api/leads/{lead_id}/disposition")
def update_lead_disposition(lead_id: str, req: LeadDispositionUpdate, current_user: dict = Depends(get_current_user)):
    lead = store.get("leads", lead_id)
    if not lead or not _lead_visible_to(lead, current_user):
        raise HTTPException(status_code=404, detail="Lead not found")
    # Same rules as a change saved through /api/sync: sizes, and the Under Review lock
    if not req.dispositionName.strip() or len(req.dispositionName) > 100 or len(req.callNotes or "") > 5000:
        raise HTTPException(status_code=400, detail="Disposition must be 1-100 characters and notes at most 5,000.")
    locked = sync.client_lock.lead_disposition_error(current_user, lead, {**lead, "disposition": req.dispositionName})
    if locked:
        raise HTTPException(status_code=403, detail=locked)

    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")
    notes_str = f" (Notes: '{req.callNotes}')" if req.callNotes else ""
    lead["disposition"] = req.dispositionName
    lead.setdefault("history", []).append({
        "date": now_str,
        "text": f"Post-Call Disposition updated to [{req.dispositionName}] by {current_user['role']} {current_user['name']}{notes_str}"
    })
    store.put("leads", lead_id, lead)
    return lead

@app.post("/api/leads/reassign")
def reassign_leads(req: LeadReassignRequest, current_user: dict = Depends(require_feature("lead-reassignment"))):
    target_user = _user(req.toUserId)
    if not target_user:
        raise HTTPException(status_code=404, detail="Target user not found")

    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")
    reassigned_count = 0
    max_count = req.quantity if (req.quantity and req.quantity > 0) else float('inf')

    candidates = store.all("leads", None if req.fromUserId == "ALL" else [req.fromUserId])
    for lead in candidates:
        if reassigned_count >= max_count:
            break
        if req.fromUserId != "ALL" and lead.get("assignedToId") != req.fromUserId:
            continue
        if req.language and req.language != "ALL" and lead.get("language", "").lower() != req.language.lower():
            continue
        if req.disposition and req.disposition != "ALL" and lead.get("disposition", "New Lead").lower() != req.disposition.lower():
            continue

        # Date filter: single or range
        if req.dateMode == "range" or (req.startDate or req.endDate):
            if req.startDate or req.endDate:
                dates = [lead.get("assignedDate"), lead.get("date")]
                dates.extend([h.get("date") for h in lead.get("history", []) if isinstance(h, dict) and h.get("date")])
                dates = [str(d)[:10] for d in dates if d]
                if not dates:
                    continue
                matches = any((not req.startDate or d >= req.startDate) and (not req.endDate or d <= req.endDate) for d in dates)
                if not matches:
                    continue
        elif req.date:
            dates = [lead.get("assignedDate"), lead.get("date")]
            dates.extend([h.get("date") for h in lead.get("history", []) if isinstance(h, dict) and h.get("date")])
            dates = [str(d) for d in dates if d]
            if not any(req.date in d for d in dates):
                continue

        date_desc = "Any"
        if req.dateMode == "range" and (req.startDate or req.endDate):
            if req.startDate and req.endDate:
                date_desc = f"{req.startDate} to {req.endDate}"
            elif req.startDate:
                date_desc = f"From {req.startDate}"
            elif req.endDate:
                date_desc = f"Until {req.endDate}"
        elif req.date:
            date_desc = req.date

        _assign(lead, target_user,
                f"Lead reassigned to {target_user['name']} by {current_user['name']} via Protocol [Qty: {req.quantity or 'All'}, Lang: {req.language or 'All'}, Disp: {req.disposition or 'All'}, Date: {date_desc}]",
                now_str)
        reassigned_count += 1

    return {"message": f"Reassigned {reassigned_count} leads to {target_user['name']}."}

_ALLOCATE_LOCK_KEY = 7_340_004   # one lead allocation at a time across every worker (7_340_001-003 are taken)
ALLOCATE_MAX = 20_000


def _is_unassigned_lead(lead: dict) -> bool:
    """Same rule as the browser's isUnassignedLead (src/lib/teamScope.js)."""
    return (bool(lead.get("isUnassigned")) or not lead.get("assignedToId")
            or lead.get("assignedToId") == "unassigned" or lead.get("assignedToName") == "Unassigned")


def _allocate_guard(current_user: dict = Depends(get_current_user)):
    # Lead Summary and Lead Upload both have the Allocate button
    if not (has_feature(current_user, "lead-summary", ("Super Admin",))
            or has_feature(current_user, "lead-upload-bulk", ("Super Admin",))):
        raise HTTPException(status_code=403, detail="This block is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
    return current_user


@app.post("/api/leads/assign-by-language")
def assign_leads_by_language_endpoint(req: LanguageLeadAssignRequest, current_user: dict = Depends(_allocate_guard)):
    """Give N unassigned leads of a language to one user, on the server, in one step.

    The browser waits for this answer, so a click either assigns exactly N leads or shows why not: nothing is
    left half-done in one browser. Allocations run one at a time (named lock) and the pool is read inside that
    lock, so two admins clicking together never get the same leads."""
    qty = req.quantity
    if not isinstance(qty, int) or qty <= 0:
        raise HTTPException(status_code=400, detail="Assign Quantity must be a whole number greater than zero.")
    if qty > ALLOCATE_MAX:
        raise HTTPException(status_code=400, detail=f"At most {ALLOCATE_MAX:,} leads can be assigned in one go.")
    target_user = _user(req.targetUserId)
    if not target_user or is_dev_owner(target_user):
        raise HTTPException(status_code=404, detail="That user was not found. Refresh the page and pick the user again.")
    if (target_user.get("status") or "Active") != "Active":
        raise HTTPException(status_code=400, detail=f"{target_user['name']} is not active, so leads cannot be assigned to them.")

    language = (req.language or "").strip()
    lang_key = language.lower()
    today_str = datetime.utcnow().strftime("%Y-%m-%d")
    with store.named_lock(_ALLOCATE_LOCK_KEY):
        # The pool comes from the "unassigned by language" index (oldest lead ids first), not a read of every lead
        pool_key = "*" if lang_key == "all" else lang_key
        source_file = (req.sourceFile or "").strip()
        if source_file:
            # Only the chosen uploaded file's leads: its ("pool-upload", "day|file") keys, every upload day
            file_values = [v for v in store.key_counts("leads", "pool-upload") if v.partition("|")[2] == source_file]
            ids_all, available = (store.page_by_keys("leads", "pool-upload", file_values, also=("pool", pool_key),
                                                     limit=qty, ids_only=True) if file_values else ([], 0))
            of_file = f" from '{source_file}'"
        else:
            available = store.count_by_key("leads", "pool", pool_key)
            of_file = ""
        if not available:
            raise HTTPException(status_code=400, detail=f"There are no unassigned {language} leads{of_file} left to assign.")
        if qty > available:
            raise HTTPException(status_code=400, detail=f"Only {available:,} unassigned {language} lead(s){of_file} are left; {qty:,} were asked for.")
        ids = ids_all if source_file else store.ids_by_key("leads", "pool", pool_key, limit=qty)
        found = store.get_many("leads", ids)
        chosen = [found[i] for i in ids if i in found and _is_unassigned_lead(found[i])]
        if len(chosen) != qty:   # the index and the records disagree: never assign a different number than asked
            raise HTTPException(status_code=409, detail="The lead list changed while assigning. Nothing was assigned; please try again.")
        note = (f"Allocated to {target_user['name']} ({target_user['role']}) via Language-Based Lead Assignment Engine "
                f"[{language}{', file ' + source_file if source_file else ''}]. Batch size: exactly {qty} leads.")
        for lead in chosen:
            lead["assignedToId"] = target_user["id"]
            lead["assigned_user_id"] = target_user["id"]
            lead["assignedToName"] = target_user["name"]
            lead["assignedToEmail"] = target_user.get("email") or ""
            lead["assignedToRole"] = target_user.get("role") or "Executive"
            lead["isUnassigned"] = False
            lead["disposition"] = lead.get("disposition") or "New Lead"
            lead.setdefault("history", []).append({"date": today_str, "text": note})
        sources = sorted({s for s in (l.get("sourceFileName") or l.get("sourceFile") or l.get("batchName") for l in chosen) if s})
        source_file_name = ", ".join(sources) if sources else "Sample_Bulk_Leads.csv"
        inst = {
            "id": f"inst-{uuid.uuid4().hex[:12]}",
            "sourceFileName": source_file_name, "sourceFile": source_file_name,
            "batchName": source_file_name, "fileName": source_file_name,
            "language": language, "quantity": qty,
            "assignedToId": target_user["id"], "assigned_user_id": target_user["id"],
            "assignedToName": target_user["name"], "role": target_user["role"],
            "date": today_str, "leadIds": [l["id"] for l in chosen],
            "createdByUserId": current_user["id"],
        }
        with store.transaction():   # the leads, the batch record and the request change together or not at all
            store.put_many("leads", chosen)
            store.put("assignmentInstances", inst["id"], inst)
            if req.requestId:
                store.delete("leadRequests", req.requestId)

    return {
        "success": True,
        "assigned": qty,
        "remainingUnassigned": available - qty,
        "targetUser": target_user["name"],
        "instanceId": inst["id"],
        "leadIds": inst["leadIds"],
    }

class UnassignedAssignRequest(BaseModel):
    leadIds: List[str] = Field(..., min_length=1, max_length=5000)
    targetUserId: str = Field(..., min_length=1, max_length=100)


@app.post("/api/leads/unassigned/assign")
def assign_unassigned_leads(req: UnassignedAssignRequest,
                            current_user: dict = Depends(require_feature("unassigned-leads", ("Super Admin",)))):
    """Give the picked unassigned leads (Leads > Unassigned Leads) to one user.

    Runs under the same lock as Assign Leads by Language, and each lead is checked to still be unassigned inside
    it, so a lead another admin assigned a moment ago is skipped, never taken from its new owner. One assignment
    file is recorded per source file, so Lead Summary keeps tracking each upload."""
    target_user = _user(req.targetUserId)
    if not target_user or is_dev_owner(target_user):
        raise HTTPException(status_code=404, detail="That user was not found. Refresh the page and pick the user again.")
    if (target_user.get("status") or "Active") != "Active":
        raise HTTPException(status_code=400, detail=f"{target_user['name']} is not active, so leads cannot be assigned to them.")
    ids = list(dict.fromkeys(i for i in req.leadIds if i))
    today_str = datetime.utcnow().strftime("%Y-%m-%d")
    note = f"Assigned to {target_user['name']} ({target_user['role']}) by {current_user['name']} from Unassigned Leads."
    with store.named_lock(_ALLOCATE_LOCK_KEY):
        found = store.get_many("leads", ids)
        chosen = [found[i] for i in ids if i in found and _is_unassigned_lead(found[i])]
        by_file: dict = {}
        for lead in chosen:
            lead["assignedToId"] = lead["assigned_user_id"] = target_user["id"]
            lead["assignedToName"] = target_user["name"]
            lead["assignedToEmail"] = target_user.get("email") or ""
            lead["assignedToRole"] = target_user.get("role") or "Executive"
            lead["isUnassigned"] = False
            lead["assignedDate"] = today_str
            lead["disposition"] = lead.get("disposition") or "New Lead"
            lead.setdefault("history", []).append({"date": today_str, "text": note})
            name = lead.get("sourceFileName") or lead.get("sourceFile") or lead.get("batchName") or "Unknown file"
            by_file.setdefault(name, []).append(lead)
        instances = []
        for name, group in by_file.items():
            langs = sorted({(l.get("language") or "").strip() for l in group if (l.get("language") or "").strip()})
            instances.append({
                "id": f"inst-{uuid.uuid4().hex[:12]}",
                "sourceFileName": name, "sourceFile": name, "batchName": name, "fileName": name,
                "language": langs[0] if len(langs) == 1 else ("Mixed" if langs else ""), "quantity": len(group),
                "assignedToId": target_user["id"], "assigned_user_id": target_user["id"],
                "assignedToName": target_user["name"], "role": target_user["role"],
                "date": today_str, "leadIds": [l["id"] for l in group],
                "createdByUserId": current_user["id"], "via": "unassigned-leads",
            })
        if chosen:
            with store.transaction():   # the leads and their assignment files change together or not at all
                store.put_many("leads", chosen)
                for inst in instances:
                    store.put("assignmentInstances", inst["id"], inst)
    skipped = len(ids) - len(chosen)
    return {"assigned": len(chosen), "skipped": skipped, "targetUser": target_user["name"],
            "files": len(instances), "leadIds": [l["id"] for l in chosen]}

# Sale Approval Workflow Routes
@app.get("/api/sales")
def get_sales(current_user: dict = Depends(get_current_user)):
    if is_admin(current_user):
        return store.all("sales")
    return store.all("sales", [current_user["id"]])

@app.post("/api/sales")
def submit_sale(req: SaleRegister, current_user: dict = Depends(get_current_user)):
    new_sale = {
        "id": f"sale-{uuid.uuid4().hex[:12]}",
        "leadId": "ld-custom",
        "clientName": req.clientName,
        "amount": req.amount,
        "employeeId": current_user["id"],
        "submittedByUserId": current_user["id"],
        "employeeName": current_user["name"],
        "date": datetime.utcnow().strftime("%Y-%m-%d"),
        "status": "Pending Super Admin Approval",
        "mitcStatus": req.mitcStatus or "Verified",
        "complianceStatus": req.complianceStatus or "Compliant"
    }
    store.put("sales", new_sale["id"], new_sale)
    return new_sale

@app.post("/api/sales/{sale_id}/approve")
def approve_sale(sale_id: str, current_user: dict = Depends(require_feature("sale-approvals", ("Super Admin",)))):
    sale = store.get("sales", sale_id)
    if not sale:
        raise HTTPException(status_code=404, detail="Sale not found")

    sale["status"] = "Approved (Moved to eKYC)"
    sale["stage"] = "eKYC Verification"
    store.put("sales", sale_id, sale)
    return sale

@app.post("/api/sales/{sale_id}/reject")
def reject_sale(sale_id: str, current_user: dict = Depends(require_feature("sale-approvals", ("Super Admin",)))):
    sale = store.get("sales", sale_id)
    if not sale:
        raise HTTPException(status_code=404, detail="Sale not found")

    sale["status"] = "Rejected"
    store.put("sales", sale_id, sale)
    return sale

# Custom Roles Routes
@app.get("/api/custom-roles")
def get_custom_roles(current_user: dict = Depends(get_current_user)):
    return store.all("customRoles")

@app.post("/api/custom-roles")
def create_custom_role(req: CustomRoleCreate, current_user: dict = Depends(require_roles(["Super Admin"]))):
    new_role = {
        "id": f"crole-{uuid.uuid4().hex[:12]}",
        "roleName": req.roleName,
        "level": req.level,
        "accessScope": req.accessScope
    }
    store.put("customRoles", new_role["id"], new_role)
    return new_role

@app.delete("/api/custom-roles/{role_id}")
def delete_custom_role(role_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    store.delete("customRoles", role_id)
    return {"success": True, "message": "Role deleted"}

# Block 4: Lead Summary & Super Admin Operations Schemas & Routes
class LeadRequestCreate(BaseModel):
    language: str = Field(..., min_length=1, max_length=50)
    quantity: int = Field(..., ge=1, le=10000)
    note: Optional[str] = Field("", max_length=1000)

class BatchFileDeleteRequest(BaseModel):
    instanceIds: List[str]

class BatchFileReassignRequest(BaseModel):
    instanceId: str
    targetUserId: str

class GranularLeadReassignRequest(BaseModel):
    leadIds: List[str]
    targetUserId: str

class GranularLeadDeleteRequest(BaseModel):
    leadIds: List[str]

@app.get("/api/lead-requests")
def get_lead_requests(current_user: dict = Depends(get_current_user)):
    # Auto-disappear rule: Return active pending requests
    owners = None if is_admin(current_user) else [current_user["id"]]
    return [r for r in store.all("leadRequests", owners) if r.get("status") == "Pending"]

@app.post("/api/lead-requests")
def create_lead_request(req: LeadRequestCreate, current_user: dict = Depends(get_current_user)):
    new_req = {
        "id": f"req-{uuid.uuid4().hex[:12]}",
        "requestedByUserId": current_user["id"],
        "requestedByName": current_user["name"],
        "role": current_user["role"],
        "team": "Sales Team",
        "language": req.language,
        "quantity": req.quantity,
        "date": datetime.utcnow().strftime("%Y-%m-%d"),
        "status": "Pending",
        "note": req.note
    }
    store.put("leadRequests", new_req["id"], new_req)
    return new_req

@app.post("/api/lead-requests/{req_id}/fulfill")
def fulfill_lead_request(req_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    if not store.get("leadRequests", req_id):
        raise HTTPException(status_code=404, detail="Lead request not found")
    # Remove from active list for auto-disappear rule
    store.delete("leadRequests", req_id)
    return {"message": "Lead request fulfilled and removed from active dashboard."}

@app.get("/api/assignment-instances")
def get_assignment_instances(current_user: dict = Depends(require_feature("lead-reassignment"))):
    return store.all("assignmentInstances")

@app.delete("/api/assignment-instances/batch")
def delete_assignment_files(req: BatchFileDeleteRequest, current_user: dict = Depends(require_feature("lead-reassignment", ("Super Admin",)))):
    deleted_count = 0
    with store.transaction():
        for inst_id in req.instanceIds:
            inst = store.get("assignmentInstances", inst_id)
            if inst:
                # Delete associated leads
                for lid in inst.get("leadIds", []):
                    store.delete("leads", lid)
                store.delete("assignmentInstances", inst_id)
                deleted_count += 1
    return {"message": f"Successfully deleted {deleted_count} assignment file instance(s)."}

@app.post("/api/assignment-instances/reassign")
def reassign_assignment_file(req: BatchFileReassignRequest, current_user: dict = Depends(require_feature("lead-reassignment", ("Super Admin",)))):
    inst = store.get("assignmentInstances", req.instanceId)
    if not inst:
        raise HTTPException(status_code=404, detail="Assignment instance file not found")

    target_user = _user(req.targetUserId)
    if not target_user:
        raise HTTPException(status_code=404, detail="Target user not found")

    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")
    inst["assignedToId"] = target_user["id"]
    inst["assigned_user_id"] = target_user["id"]
    inst["assignedToName"] = target_user["name"]

    # Reassign all leads in this instance
    count = 0
    with store.transaction():
        store.put("assignmentInstances", inst["id"], inst)
        for lid in inst.get("leadIds", []):
            lead = store.get("leads", lid)
            if lead:
                _assign(lead, target_user, f"Batch file reassigned to {target_user['name']} by Super Admin", now_str)
                count += 1

    return {"message": f"Reassigned assignment file '{inst['batchName']}' ({count} leads) to {target_user['name']}."}

def _drop_from_instances(lead_ids: List[str]) -> None:
    """Assignment files no longer list leads that were moved or deleted individually."""
    gone = set(lead_ids)
    for inst in store.all("assignmentInstances"):
        if gone.intersection(inst.get("leadIds") or []):
            inst["leadIds"] = [lid for lid in inst["leadIds"] if lid not in gone]
            inst["quantity"] = len(inst["leadIds"])
            store.put("assignmentInstances", inst["id"], inst)

@app.post("/api/leads/granular-reassign")
def granular_reassign_leads(req: GranularLeadReassignRequest, current_user: dict = Depends(require_feature("lead-reassignment", ("Super Admin",)))):
    target_user = _user(req.targetUserId)
    if not target_user:
        raise HTTPException(status_code=404, detail="Target user not found")

    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")
    note = f"Granular reassignment to {target_user['name']} by Super Admin"
    with store.transaction():
        # One read and one batched write (Select all on an uploaded file can be thousands of leads)
        found = store.get_many("leads", req.leadIds)
        for lead in found.values():
            lead["assignedToId"] = lead["assigned_user_id"] = target_user["id"]
            lead["assignedToName"] = target_user["name"]
            lead["assignedToEmail"] = target_user.get("email") or ""
            lead["assignedToRole"] = target_user.get("role") or "Executive"
            lead["isUnassigned"] = False
            lead.setdefault("history", []).append({"date": now_str, "text": note})
        store.put_many("leads", list(found.values()))
        count = len(found)
        _drop_from_instances(req.leadIds)

    return {"message": f"Reassigned {count} selected lead(s) to {target_user['name']}."}

@app.delete("/api/leads/granular-delete")
def granular_delete_leads(req: GranularLeadDeleteRequest, current_user: dict = Depends(require_feature("lead-reassignment", ("Super Admin",)))):
    count = 0
    with store.transaction():
        count = len(store.delete_many("leads", req.leadIds))
        _drop_from_instances(req.leadIds)

    return {"message": f"Deleted {count} selected lead(s) permanently."}

# ==========================================
# Document Types Endpoints (Super Admin configured, max 10 slots)
# ==========================================
@app.get("/api/document-types")
def get_document_types(current_user: dict = Depends(get_current_user)):
    return store.all("documentTypes")

@app.post("/api/document-types")
def create_document_type(req: DocumentTypeCreate, current_user: dict = Depends(require_roles(["Super Admin"]))):
    if store.count("documentTypes") >= 10:
        raise HTTPException(status_code=400, detail="Maximum limit of 10 document types reached.")

    new_doc_type = {
        "id": f"doctype-{uuid.uuid4().hex[:12]}",
        "name": req.name,
        "description": req.description or "",
        "required": req.required or False
    }
    store.put("documentTypes", new_doc_type["id"], new_doc_type)
    return new_doc_type

@app.put("/api/document-types/{doctype_id}")
def update_document_type(doctype_id: str, req: DocumentTypeUpdate, current_user: dict = Depends(require_roles(["Super Admin"]))):
    dt = store.get("documentTypes", doctype_id)
    if not dt:
        raise HTTPException(status_code=404, detail="Document type not found")
    if req.name is not None:
        dt["name"] = req.name
    if req.description is not None:
        dt["description"] = req.description
    if req.required is not None:
        dt["required"] = req.required
    store.put("documentTypes", doctype_id, dt)
    return dt

@app.delete("/api/document-types/{doctype_id}")
def delete_document_type(doctype_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    dt = store.get("documentTypes", doctype_id)
    if not dt:
        raise HTTPException(status_code=404, detail="Document type not found")
    store.delete("documentTypes", doctype_id)
    return {"message": "Document type deleted successfully."}

# ==========================================
# Employee Documents Management Endpoints (Stored directly in Owner's Database)
# ==========================================
@app.get("/api/users/{user_id}/documents")
def get_user_documents(user_id: str, current_user: dict = Depends(get_current_user)):
    user = _user(user_id)
    if not user or (user["id"] != current_user["id"] and not is_admin(current_user)):
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    return user.get("documents", [])

@app.post("/api/users/{user_id}/documents")
def upload_user_document(user_id: str, req: UserDocumentUpload, current_user: dict = Depends(require_roles(["Super Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    before = copy.deepcopy(user)
    if "documents" not in user:
        user["documents"] = []

    # If a document for this documentTypeId exists, replace it, else append
    existing_doc = next((d for d in user["documents"] if d.get("documentTypeId") == req.documentTypeId), None)
    now_str = datetime.utcnow().strftime("%Y-%m-%d %H:%M")

    doc_entry = {
        "id": existing_doc["id"] if existing_doc else f"doc-{uuid.uuid4().hex[:8]}",
        "documentTypeId": req.documentTypeId,
        "documentName": req.documentName,
        "fileName": req.fileName,
        "fileType": req.fileType,
        "fileSize": req.fileSize,
        "fileData": req.fileData,
        "uploadedAt": now_str
    }

    if existing_doc:
        idx = user["documents"].index(existing_doc)
        user["documents"][idx] = doc_entry
    else:
        user["documents"].append(doc_entry)
    _save_user(user)
    user_directory_log.log_documents(before, user, current_user, "Document uploaded")
    return doc_entry

@app.delete("/api/users/{user_id}/documents/{doc_id}")
def delete_user_document(user_id: str, doc_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    user = _user(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="User not found")
    _guard_dev_owner(user, current_user)
    docs = user.get("documents", [])
    doc = next((d for d in docs if d["id"] == doc_id), None)
    if not doc:
        raise HTTPException(status_code=404, detail="Document not found")
    before = copy.deepcopy(user)
    docs.remove(doc)
    user["documents"] = docs
    _save_user(user)
    user_directory_log.log_documents(before, user, current_user, "Document deleted")
    return {"message": "Document deleted successfully."}

