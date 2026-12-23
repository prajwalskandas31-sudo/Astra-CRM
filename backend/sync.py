"""Shared CRM data for every browser: leads, sales, assignments, settings, ...

The CRM screens keep their working copy in the browser; this module is what makes that copy the
same for everyone. Browsers pull what changed since their last cursor (GET /api/sync) and push
the records they changed (POST /api/sync). Each collection has a policy that decides who may
read and write which records, enforced here on every pull and push, so a browser only ever
receives the records its user may see.
"""
import json
import logging
import re
import time
from dataclasses import dataclass
from typing import Callable, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel

try:
    from backend import store
    from backend.auth import get_current_user, is_admin, role_rank, explicitly_granted, permission_role
    from backend.broadcasts import DELETED_PAID, forget_paid_client
    from backend import sale_review, client_lock
except ImportError:
    import store
    from auth import get_current_user, is_admin, role_rank, explicitly_granted, permission_role
    from broadcasts import DELETED_PAID, forget_paid_client
    import sale_review
    import client_lock


router = APIRouter(prefix="/api/sync", tags=["sync"])
MAX_PUSH_RECORDS = 5000
MAX_RECORD_CHARS = 2_000_000
UNASSIGNED = {"", "unassigned", None}


# ==========================================
# Who owns what
# ==========================================
def _lead_owner(lead: dict) -> Optional[str]:
    if lead.get("isUnassigned") or lead.get("assignedToName") == "Unassigned":
        return None
    owner = lead.get("assignedToId") or lead.get("assigned_user_id")
    return None if owner in UNASSIGNED else owner


# Every request of a scoped user needs their team. Loading and parsing every user for it (as this once did,
# per user every 30 s) dominated the CPU with hundreds of users and, inside a save, held the write lock.
# Now each worker keeps one reporting map, rebuilt only when the users collection changes (one indexed
# MAX(seq) query tells), and each team is cached against that same version, so changes apply at once.
_directory: tuple = (None, {})  # (users seq, manager name -> users reporting to them)
_team_cache: Dict[str, tuple] = {}  # user id -> ((users seq, name, role), ids)


def _reports_by_manager() -> tuple:
    global _directory
    seq = store.latest_seq("users")
    if _directory[0] != seq:
        by_manager: Dict[str, list] = {}
        for u in store.all("users"):
            by_manager.setdefault((u.get("reportingTo") or "").strip().lower(), []).append(u)
        _directory = (seq, by_manager)
    return _directory


def team_ids(user: dict) -> set:
    """The user plus everyone who reports to them, directly or indirectly (reportingTo holds a name)."""
    seq, by_manager = _reports_by_manager()
    key = (seq, user.get("name"), user.get("role"))
    cached = _team_cache.get(user["id"])
    if cached and cached[0] == key:
        return cached[1]
    ids = _compute_team(user, by_manager)
    _team_cache[user["id"]] = (key, ids)
    return ids


def _compute_team(user: dict, by_manager: Dict[str, list]) -> set:
    ids, queue = {user["id"]}, [user]
    while queue:
        for report in by_manager.get((queue.pop().get("name") or "").strip().lower(), []):
            if report["id"] not in ids:
                ids.add(report["id"])
                queue.append(report)
    return ids


# ==========================================
# Collection policies
# ==========================================
ADMIN, SUPER_ADMIN, SCOPED, EVERYONE = "admin", "super_admin", "scoped", "everyone"


@dataclass
class Policy:
    read: str                     # ADMIN, SCOPED (owner in the user's team) or EVERYONE
    write: str                    # ADMIN, SUPER_ADMIN, SCOPED or EVERYONE
    owner: Optional[Callable[[dict], Optional[str]]] = None
    delete_min_rank: int = 0      # SCOPED deletes also need at least this role rank
    visible: Optional[Callable[[dict, dict], bool]] = None   # extra read filter (user, record)
    redact: Optional[Callable[[dict, dict], dict]] = None    # strip fields for this user
    check: Optional[Callable[[dict, Optional[dict], Optional[dict]], Optional[str]]] = None  # (user, old, new|None) -> error
    on_delete: Optional[Callable[[str], None]] = None  # replaces the plain delete
    on_write: Optional[Callable[[Optional[dict], dict], None]] = None  # (old, new) after a saved change, same transaction
    # Feature Access blocks whose explicit grant gives a non-admin the whole collection (read, and ADMIN / SCOPED
    # writes) exactly as an Admin has it: a granted block shows all of its records, not an empty or team-only list
    features: tuple = ()


# Exact values the CRM screens use when a sale is submitted, and when one is sent back.
# Old Client sales skip the Super Admin queue: they wait for the Telegram review link (old_client_review.py).
OLD_CLIENT_AWAITING = "Old Client - Awaiting Approval"
NEW_SALE_STATUSES = {"Pending Super Admin Review", "Pending Super Admin Approval", sale_review.AWAITING_STATUS,
                     OLD_CLIENT_AWAITING}
NEW_SALE_STAGES = {None, "", "Under Review by Super Admin", "Sale Submitted", sale_review.AWAITING_STAGE,
                   "Awaiting Telegram Approval (Old Client)"}
OPEN_SALE_STATUSES = NEW_SALE_STATUSES | {"Rejected by Super Admin", "Rejected", sale_review.REJECTED_STATUS,
                                          "Old Client - Declined"}


def _open_sale(sale: Optional[dict]) -> bool:
    """Still in the hands of the person who submitted it: awaiting review, or sent back."""
    return (sale or {}).get("status") in OPEN_SALE_STATUSES


# Server-only collection written by the Telegram approval flow (old_client_review.py); it is not in
# POLICIES, so a browser can neither create nor edit one. An approved review is a final approval that
# salary.closed_sales() credits to payroll, so the sale it names must be locked to all but the Super
# Admin even when the sale's own status still reads "Old Client - Awaiting Approval" (the best-effort
# status update can lag). Without this lock, the submitter could keep editing an approved-but-awaiting
# sale and inflate the net sale value credited to their own pay.
OLD_CLIENT_REVIEWS = "oldClientReviews"


def _has_approved_old_client_review(sale_id: Optional[str]) -> bool:
    if not sale_id:
        return False
    return any(r.get("status") == "approved" and r.get("saleId") == sale_id
               for r in store.all(OLD_CLIENT_REVIEWS))


# ==========================================
# Abuse limits for non-admin users (all only look at NEW or CHANGED values, never at what is already stored)
# ==========================================
DAILY_QUOTAS = "dailyCreateCounts"   # kv: {"<kind>:<userId>": {"day": YYYY-MM-DD, "n": count}}
DAILY_LIMITS = {"leads": 500, "notifications": 300, "panChecks": 1000}
NOTIFICATION_TEXT_MAX = {"title": 300, "message": 3000}
NOTIFICATION_MAX_CHARS = 20_000
SALE_AMOUNT_MAX = 100_000_000   # 10 crore
SALE_AMOUNT_FIELDS = ("grossSales", "netSales")
CALL_COUNT_MAX = 5000           # calls a person can log in one day


def lead_pool_keys(lead: dict) -> list:
    """Index keys of an unassigned lead: its language and "*" (any language). Same unassigned rule as the browser's
    isUnassignedLead (src/lib/teamScope.js)."""
    unassigned = (bool(lead.get("isUnassigned")) or not lead.get("assignedToId")
                  or lead.get("assignedToId") == "unassigned" or lead.get("assignedToName") == "Unassigned")
    if not unassigned:
        return []
    keys = [("pool", "*"), ("pool", str(lead.get("language") or "").strip().lower())]
    if lead.get("disposition") == "New Lead":
        keys.append(("pool-new", "*"))   # the Lead Upload "New Lead" total, without reading the pool
    source = lead_source_file(lead)
    if source:
        # Lead Summary's Uploaded File filter: the pool's leads per file and upload day ("day|file")
        keys.append(("pool-upload", f"{lead_upload_day(lead)}|{source}"))
    return keys


def lead_source_file(lead: dict) -> str:
    """The bulk-upload file a lead came from; same rule as the browser's leadSourceFile."""
    return str(lead.get("sourceFileName") or lead.get("sourceFile") or lead.get("batchName") or "")[:300]


_LD_ID = re.compile(r"^LD-(\d{12,14})-")


def lead_upload_day(lead: dict) -> str:
    """YYYY-MM-DD a lead was uploaded: its stamp, the time in its id (India time), or its first history entry;
    same rule as the browser's leadUploadDay."""
    if lead.get("uploadedAt"):
        return str(lead["uploadedAt"])[:10]
    m = _LD_ID.match(str(lead.get("id") or ""))
    if m:
        try:
            return time.strftime("%Y-%m-%d", time.gmtime(int(m.group(1)) / 1000 + 5.5 * 3600))
        except (OverflowError, OSError, ValueError):
            pass
    for h in lead.get("history") or []:
        if isinstance(h, dict) and h.get("date"):
            return str(h["date"])[:10]
    return ""


def _today_ist() -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(time.time() + 5.5 * 3600))


def take_daily_quota(kind: str, user_id: str) -> bool:
    """Count one more `kind` for this user today; False (nothing counted) once the day's limit is reached."""
    today, key = _today_ist(), f"{kind}:{user_id}"
    with store.update_value(DAILY_QUOTAS, {}) as box:
        counts = {k: v for k, v in (box[0] or {}).items() if isinstance(v, dict) and v.get("day") == today}
        n = counts.get(key, {}).get("n", 0)
        if n >= DAILY_LIMITS[kind]:
            box[0] = counts
            return False
        counts[key] = {"day": today, "n": n + 1}
        box[0] = counts
    return True


def _digits10(value) -> str:
    digits = re.sub(r"\D", "", str(value or ""))
    return digits[-10:] if len(digits) >= 10 else ""


def _sale_amount_error(old: Optional[dict], new: dict) -> Optional[str]:
    """Gross / Net Sales must be a number from 0 to 10 crore. Only a figure that changes is checked."""
    for holder in (None, "clientInfo", "fullClientInfo"):
        new_src = new.get(holder) if holder else new
        old_src = ((old or {}).get(holder) if holder else old) or {}
        if not isinstance(new_src, dict):
            continue
        for field in SALE_AMOUNT_FIELDS:
            value = new_src.get(field)
            if value in (None, "") or (isinstance(old_src, dict) and old_src.get(field) == value):
                continue
            try:
                number = float(str(value).replace(",", "").replace("₹", "").strip())
            except ValueError:
                return f"{field} must be a number."
            if isinstance(value, bool) or number != number or not (0 <= number <= SALE_AMOUNT_MAX):
                return f"{field} must be between 0 and 10,00,00,000."
    return None


def _sale_lead_error(user: dict, sale: dict) -> Optional[str]:
    """A new sale must be on a lead of the submitter's own team (not on another Executive's client)."""
    lead_id = sale.get("leadId")
    lead = store.get("leads", lead_id) if isinstance(lead_id, str) and lead_id else None
    if lead is None or is_admin(user) or explicitly_granted(user, "sale-approvals"):
        return None
    if _lead_owner(lead) not in team_ids(user):
        return "This lead belongs to someone outside your team; a sale can only be submitted on your own lead."
    return None


def _sale_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    # Review, approval and e-sign are Super Admin actions (the Leegality endpoints are Super Admin only)
    if user["role"] == "Super Admin":
        return None
    if new is not None:
        moved = old is None or new.get("leadId") != old.get("leadId")
        error = _sale_amount_error(old, new) or (_sale_lead_error(user, new) if moved else None)
        if error:
            return error
    if _has_approved_old_client_review((old or new or {}).get("id")):
        return "This sale's Old Client approval is final; only a Super Admin can change it."
    if new is None:
        # One-time submission: a New Client sale waiting for its review cannot be withdrawn or replaced
        if old.get("status") in client_lock.REVIEW_PENDING and client_lock.is_new_client(old):
            return client_lock.LOCKED_REVIEW
        return None if _open_sale(old) else "Only a Super Admin can delete a sale that is under way."
    if old is None:
        if new.get("status") not in NEW_SALE_STATUSES or new.get("stage") not in NEW_SALE_STAGES:
            return "New sales must start as pending Super Admin review."
        # While the Telegram review group is on, it decides what reaches the Super Admin queue. An Old Client
        # sale has its own Telegram review (old_client_review.py) and never enters that queue, so it starts as
        # "Old Client - Awaiting Approval"; rejecting it here left its approval with no sale to update.
        if sale_review.enabled() and new.get("status") not in (sale_review.AWAITING_STATUS, OLD_CLIENT_AWAITING):
            return "New sales must first be approved in the Telegram review group."
        return client_lock.submission_error(new)
    if not _open_sale(old):
        return "This sale is under review or approved; only a Super Admin can change it."
    if new.get("status") != old.get("status") or new.get("stage") != old.get("stage"):
        return "Only a Super Admin can move a sale through review and approval."
    return None


# Company Logo: an image stored as a data URL (the browser shrinks it first). It syncs to every user,
# so it is capped; SVG is accepted because the logo is only ever shown through <img>, where scripts never run.
LOGO_TYPES = ("png", "jpeg", "jpg", "webp", "gif", "svg+xml", "bmp", "x-icon", "vnd.microsoft.icon", "avif")
LOGO_DATA_URL = re.compile(r"^data:image/(" + "|".join(re.escape(t) for t in LOGO_TYPES) + r");base64,[A-Za-z0-9+/]+=*$")
MAX_LOGO_CHARS = 1_400_000   # about 1 MB of image
NATURE_OF_BUSINESS_MAX = 150
BRAND_NAME_MAX = 100   # printed on payslips as "<Brand> by <Company Name>"
# Must match INDIAN_STATES in src/components/ClientInformationModal.jsx (the company State is printed on invoices)
INDIAN_STATES = {
    "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana",
    "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya",
    "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura",
    "Uttar Pradesh", "Uttarakhand", "West Bengal", "Andaman and Nicobar Islands", "Chandigarh",
    "Dadra and Nagar Haveli and Daman and Diu", "Delhi (NCT)", "Jammu and Kashmir", "Ladakh", "Lakshadweep", "Puducherry",
}


def _company_profile_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    if new is not None and new.get("id") == "companyLogo":
        value = new.get("value") or ""
        if not isinstance(value, str) or (value and not LOGO_DATA_URL.match(value)):
            return "Company Logo must be a JPG, PNG, WEBP, SVG, GIF, BMP, ICO or AVIF image."
        if len(value) > MAX_LOGO_CHARS:
            return "Company Logo is too large (1 MB at most)."
        return None
    if new is not None and new.get("id") == "state":
        if new.get("value") not in INDIAN_STATES and new.get("value") != "":
            return "State must be one of the Indian States or Union Territories in the list."
        return None
    if new is not None and new.get("id") == "brandName":
        if not isinstance(new.get("value"), str) or len(new["value"]) > BRAND_NAME_MAX:
            return f"Brand Name must be text of at most {BRAND_NAME_MAX} characters."
        return None
    if new is not None and new.get("id") == "natureOfBusiness":
        if not isinstance(new.get("value"), str) or len(new["value"]) > NATURE_OF_BUSINESS_MAX:
            return f"Nature of Business must be text of at most {NATURE_OF_BUSINESS_MAX} characters."
        return None
    # Bank account links are rendered as clickable links for every user, so only web links are accepted
    if new is None or new.get("id") != "bankAccounts":
        return None
    accounts = new.get("value")
    if not isinstance(accounts, list) or not all(isinstance(a, dict) for a in accounts):
        return "Bank accounts must be a list of accounts."
    for account in accounts:
        link = str(account.get("paymentGatewayLink") or "").strip().lower()
        if link and not link.startswith(("https://", "http://")):
            return "Payment Gateway Link must start with https://"
    return None


# Branch ID (branchCode): letters, digits, "-" or "_", unique across branches (ignoring case)
BRANCH_CODE = re.compile(r"^[A-Z0-9][A-Z0-9_-]{0,19}$")


def _branch_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    if new is None:
        return None
    pincode = str(new.get("pincode") or "").strip()
    if pincode and not re.fullmatch(r"\d{6}", pincode):
        return "Branch Pincode must be 6 digits."
    state = str(new.get("state") or "").strip()
    if state and state not in INDIAN_STATES:
        return f'"{state}" is not an Indian State / UT.'
    code = str(new.get("branchCode") or "").strip().upper()
    if not code:
        return None   # branches saved before Branch ID existed
    if not BRANCH_CODE.match(code):
        return "Branch ID must be 1-20 letters, digits, - or _ (e.g. BR-001)."
    for other in store.all("branches"):
        if other.get("id") != new.get("id") and str(other.get("branchCode") or "").strip().upper() == code:
            return f'Branch ID "{code}" is already used by {other.get("name") or "another branch"}.'
    new["branchCode"] = code
    return None


SERVICE_NAME_MAX = 60
SERVICE_VALUE_MAX = 100_000_000


def _service_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Service Master: the only Service Names on the Client Information Page, each with a Value (price)."""
    if new is None:
        return None
    name = str(new.get("name") or "").strip()
    if not name or len(name) > SERVICE_NAME_MAX:
        return f"Service Name is required (at most {SERVICE_NAME_MAX} characters)."
    for other in store.all("services"):
        if other.get("id") != new.get("id") and str(other.get("name") or "").strip().lower() == name.lower():
            return f'A service named "{name}" already exists.'
    value = new.get("value")
    if value not in (None, ""):
        if isinstance(value, bool):
            return "Value must be a number."
        try:
            number = float(value)
        except (TypeError, ValueError):
            return "Value must be a number."
        if not (0 <= number <= SERVICE_VALUE_MAX):
            return "Value must be between 0 and 10,00,00,000."
    new["name"] = name
    return None


# Records for Research Recommendations: one row per recommendation, the columns of the regulator's sheet
RR_TEXT_FIELDS = {"nature": 200, "product": 200, "strikePrice": 60, "period": 100, "sl": 60}
# Set only by the server when it captures a Telegram call (backend/research_recommendations.py)
RR_SERVER_FIELDS = ("source", "broadcastId", "segment", "callText", "sentBy", "reportId", "autoFilled", "capturedAt")
RR_COLUMNS = ("srNo", "date", "nature", "product", "strikePrice", "period", "callPutHold", "buyRate", "sellRate", "sl",
              "rationaleMaintained")
RR_CALL_PUT_HOLD = {"Call", "Put", "Hold"}
RR_YES_NO = {"Yes", "No"}
RR_RATE_MAX = 100_000_000


def _research_recommendation_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Records for Research Recommendations: checks every column before it is stored."""
    if new is None:
        return None
    # Where a line came from is the server's to say: kept from the stored line, never taken from the browser
    for field in RR_SERVER_FIELDS:
        if old is not None and field in old:
            new[field] = old[field]
        else:
            new.pop(field, None)
    if old is not None and old.get("autoFilled") and any(str(new.get(k) if new.get(k) is not None else "") != str(old.get(k) if old.get(k) is not None else "") for k in RR_COLUMNS):
        new["autoFilled"] = False  # edited by hand: a report becoming Ready no longer overwrites it
    sr_no = new.get("srNo")
    if sr_no in (None, ""):
        new["srNo"] = ""
    else:
        text = str(sr_no).strip()
        if isinstance(sr_no, bool) or not text.isdigit() or not (1 <= int(text) <= 999_999):
            return "Sr. No must be a whole number from 1."
        new["srNo"] = int(text)
    if not _is_date_key(new.get("date")):
        return "Date is required (YYYY-MM-DD)."
    for field, limit in RR_TEXT_FIELDS.items():
        value = str(new.get(field) or "").strip()
        if len(value) > limit:
            return f"{field} can be at most {limit} characters."
        new[field] = value
    if not new["product"]:
        return "Products/ Securities is required."
    if str(new.get("callPutHold") or "") not in RR_CALL_PUT_HOLD | {""}:
        return "Call/Put/ Hold must be Call, Put or Hold."
    if str(new.get("rationaleMaintained") or "") not in RR_YES_NO | {""}:
        return "Rationale maintained must be Yes or No."
    for field, label in (("buyRate", "Buy Rate"), ("sellRate", "Sell Rate")):
        value = new.get(field)
        if value in (None, ""):
            new[field] = ""
            continue
        if isinstance(value, bool):
            return f"{label} must be a number."
        try:
            number = float(value)
        except (TypeError, ValueError):
            return f"{label} must be a number."
        if not (0 <= number <= RR_RATE_MAX):
            return f"{label} must be between 0 and 10,00,00,000."
    return None


MAX_COMPANY_ASSETS = 10


def _company_asset_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    # The Add User form offers at most 10 asset items (laptop, SIM card, ID card, ...)
    if new is None:
        return None
    if not str(new.get("name") or "").strip():
        return "Asset name is required."
    if old is None and store.count("companyAssets") >= MAX_COMPANY_ASSETS:
        return f"Only {MAX_COMPANY_ASSETS} company asset items can be set up."
    return None


def _paid_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    # Telegram trade calls go to every stored Paid client, so a deleted one must stay deleted
    if new is not None and new.get("id") in store.get_value(DELETED_PAID, []):
        return "This Paid client was deleted."
    return None


def _notification_visible(user: dict, note: dict) -> bool:
    target_user, target_role = note.get("targetUserId"), note.get("targetRole")
    if not target_user and not target_role:
        return True
    return user["id"] == target_user or user["role"] == target_role or is_admin(user)


def _notification_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Anyone may post a notification (as themselves) and mark ones they can see as read; only the
    author, the person it is addressed to, or an admin may delete it, and only admins edit others' text."""
    if is_admin(user):
        return None
    if old is None:
        if new.get("createdByUserId") not in (None, user["id"]):
            return "Notifications are posted as yourself."
        for field, limit in NOTIFICATION_TEXT_MAX.items():
            if len(str(new.get(field) or "")) > limit:
                return f"A notification {field} can be at most {limit} characters."
        if len(json.dumps(new)) > NOTIFICATION_MAX_CHARS:
            return "This notification is too large."
        if not take_daily_quota("notifications", user["id"]):
            return f"At most {DAILY_LIMITS['notifications']} notifications a day can be posted."
        new["createdByUserId"] = user["id"]
        return None
    mine = old.get("createdByUserId") == user["id"] or old.get("targetUserId") == user["id"]
    if not mine and not _notification_visible(user, old):
        return "This notification is not addressed to you."
    if new is None:
        return None if mine else "Only its author or addressee can delete this notification."
    if not mine and {k: v for k, v in new.items() if k != "read"} != {k: v for k, v in old.items() if k != "read"}:
        return "You can only mark this notification as read."
    return None


def _redact_passwords(user: dict, doc: dict) -> dict:
    # Settings may carry override passwords; only admins receive them
    if is_admin(user) or "password" not in doc["id"].lower():
        return doc
    return {**doc, "value": None}


def _own_entry(user: dict, doc: dict) -> bool:
    return is_admin(user) or doc.get("id") == user["id"]


def _own_role_entry(user: dict, doc: dict) -> bool:
    return is_admin(user) or doc.get("id") == permission_role(user.get("role"))


def _role_permissions_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Feature Access switches: {featureId: true/false} for one role (never the Super Admin's, who has everything)."""
    if new is None:
        return None
    if new.get("id") == "Super Admin":
        return "The Super Admin always has every feature."
    value = new.get("value")
    if not isinstance(value, dict) or len(value) > 500 or not all(
            isinstance(k, str) and len(k) <= 80 and isinstance(v, bool) for k, v in value.items()):
        return "Feature Access switches must be on/off values per feature."
    return None


def _is_date_key(value) -> bool:
    try:
        return isinstance(value, str) and len(value) == 10 and bool(time.strptime(value, "%Y-%m-%d"))
    except ValueError:
        return False


def _call_stats_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Team Performance Tracking: one call counter per user per day ({userId}:{YYYY-MM-DD}), kept by
    that user's own browser each time they save a call outcome. Only admins change or remove another's."""
    if not is_admin(user):
        if new is None:
            return "Call counts cannot be deleted."
        if any(doc is not None and doc.get("userId") != user["id"] for doc in (old, new)):
            return "Calls are counted only for yourself."
    if new is None:
        return None
    if not _is_date_key(new.get("date")) or new.get("id") != f"{new.get('userId')}:{new.get('date')}":
        return "A call count needs a user, a YYYY-MM-DD date and the id {userId}:{date}."
    counts = new.get("byDisposition") or {}
    values = [new.get("total"), *counts.values()] if isinstance(counts, dict) else [None]
    if not all(isinstance(v, int) and not isinstance(v, bool) and v >= 0 for v in values):
        return "Call counts must be whole numbers."
    if not is_admin(user) and new != old and any(v > CALL_COUNT_MAX for v in values):
        return f"A day's call count cannot be more than {CALL_COUNT_MAX}."
    return None


ATTENDANCE_STATUSES = {"Present", "Absent", "Half Day", "Leave"}
ATTENDANCE_LOCKED = "Contact Super Admin."


def _attendance_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Attendance is marked by someone the person reports to (directly or higher up): the scoped
    write already limits it to the marker's team, and only a Super Admin may mark their own.
    Once marked, an entry is locked: only a Super Admin may change or clear it."""
    super_admin = user["role"] == "Super Admin"
    for doc in (old, new):
        if doc is not None and doc.get("userId") == user["id"] and not super_admin:
            return "Your attendance is marked by the person you report to."
    if old is not None and not super_admin:
        if new is None or new.get("status") != old.get("status"):
            return ATTENDANCE_LOCKED
        # The same mark sent again (e.g. a re-sync) changes nothing and keeps who marked it
        new.update({k: old.get(k) for k in ("markedById", "markedByName", "markedAt") if k in old})
        return None
    if new is None:
        return None
    if not _is_date_key(new.get("date")) or new.get("id") != f"{new.get('userId')}:{new.get('date')}":
        return "Attendance needs a user, a YYYY-MM-DD date and the id {userId}:{date}."
    if new.get("status") not in ATTENDANCE_STATUSES:
        return f"Attendance must be one of: {', '.join(sorted(ATTENDANCE_STATUSES))}."
    # Recorded as whoever saved it, whatever the browser sent
    new["markedById"], new["markedByName"] = user["id"], user.get("name") or ""
    return None


# Login Disclaimer pop-up (System Settings): shown to every user right after they sign in
LOGIN_DISCLAIMER_FIELDS = {"enabled": bool, "title": str, "message": str}
LOGIN_DISCLAIMER_MAX_CHARS = {"title": 150, "message": 10000}


def _login_disclaimer_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    if new is None:
        return None
    key, value = new.get("id"), new.get("value")
    if key not in LOGIN_DISCLAIMER_FIELDS:
        return f"Unknown Login Disclaimer setting '{key}'."
    if not isinstance(value, LOGIN_DISCLAIMER_FIELDS[key]):
        return f"Login Disclaimer '{key}' has the wrong type."
    limit = LOGIN_DISCLAIMER_MAX_CHARS.get(key)
    if limit and len(value) > limit:
        return f"Login Disclaimer {key} can be at most {limit} characters."
    if key == "message" and not value.strip():
        return "The Login Disclaimer message cannot be empty."
    return None


LEAD_FEATURES = ("lead-reassignment", "lead-summary")


def _lead_request_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """A request for more leads: a sensible quantity and note (checked when they change)."""
    if new is None or is_admin(user):
        return None
    if new.get("quantity") != (old or {}).get("quantity"):
        try:
            quantity = float(str(new.get("quantity")).strip())
        except ValueError:
            return "Quantity must be a number."
        if not (1 <= quantity <= 10000):
            return "Quantity must be between 1 and 10,000."
    for field, limit in (("note", 1000), ("language", 50)):
        if new.get(field) != (old or {}).get(field) and len(str(new.get(field) or "")) > limit:
            return f"{field} can be at most {limit} characters."
    return None


def _lead_check(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """The Post-Call Action lock, and for a lead a non-admin CREATES: no phone number already on another lead,
    and at most DAILY_LIMITS["leads"] a day (bulk uploads are the Super Admin's)."""
    error = client_lock.lead_disposition_error(user, old, new)
    if error or new is None or is_admin(user):
        return error
    if old is not None:
        # Phone Number 1 comes from the upload and "cannot be edited" (the Client Information page); the Old Client
        # PAN lookup relies on it, so it is held here too
        if _digits10(old.get("phone")) and _digits10(new.get("phone")) != _digits10(old.get("phone")):
            return "The lead's phone number cannot be changed; ask the Super Admin."
        phone = _digits10(new.get("phone"))
        if phone and not _digits10(old.get("phone")) and any(
                doc.get("id") != new.get("id") for doc in store.find_by_key("leads", "phone", phone)):
            return "A lead with this phone number already exists."
        return None
    phone = _digits10(new.get("phone"))
    if phone and any(doc.get("id") != new.get("id") for doc in store.find_by_key("leads", "phone", phone)):
        return "A lead with this phone number already exists."
    if not explicitly_granted(user, *LEAD_FEATURES) and not take_daily_quota("leads", user["id"]):
        return f"At most {DAILY_LIMITS['leads']} leads a day can be added; ask the Super Admin for a bulk upload."
    return None


# Collections whose unowned records a browser can leave on the server (?skipPool=): the unassigned lead pool,
# which grows with every bulk upload (100,000+ leads)
POOL_COLLECTIONS = {"leads"}

POLICIES: Dict[str, Policy] = {
    "leads": Policy(read=SCOPED, write=SCOPED, owner=_lead_owner, delete_min_rank=role_rank("Team Leader"),
                    check=_lead_check,
                    features=("lead-reassignment", "lead-summary")),
    "sales": Policy(read=SCOPED, write=SCOPED, check=_sale_check, on_write=sale_review.on_sale_write,
                    owner=lambda s: s.get("submittedByUserId") or s.get("employeeId"), features=("sale-approvals",)),
    "assignmentInstances": Policy(read=SCOPED, write=SCOPED, delete_min_rank=role_rank("Team Leader"),
                                  owner=lambda i: i.get("assignedToId") or i.get("assigned_user_id"),
                                  features=("lead-reassignment", "lead-upload-bulk", "lead-upload-reports")),
    "leadRequests": Policy(read=SCOPED, write=SCOPED, owner=lambda r: r.get("requestedByUserId"), check=_lead_request_check),
    "notifications": Policy(read=EVERYONE, write=EVERYONE, visible=_notification_visible, check=_notification_check),
    "userShortcutSettings": Policy(read=SCOPED, write=SCOPED, owner=lambda s: s.get("userId")),
    "masterRecords": Policy(read=ADMIN, write=ADMIN, features=("lead-upload-bulk", "lead-upload-reports")),
    "eSignRecords": Policy(read=ADMIN, write=ADMIN, features=("esign-block", "sale-approvals")),
    # Executives, Team Leaders and Managers read the Paid clients of their own team's sales
    "paidClients": Policy(read=SCOPED, write=ADMIN, check=_paid_check, on_delete=forget_paid_client,
                          owner=lambda p: p.get("submittedByUserId"),
                          features=("paid-block", "telegram-control", "send-welcome-kit")),
    # Team Performance Tracking block
    "callStats": Policy(read=SCOPED, write=SCOPED, owner=lambda c: c.get("userId"), check=_call_stats_check,
                        features=("team-monitoring",)),
    "attendance": Policy(read=SCOPED, write=SCOPED, owner=lambda a: a.get("userId"), check=_attendance_check,
                         features=("team-monitoring",)),
    "services": Policy(read=EVERYONE, write=SUPER_ADMIN, check=_service_check),
    "userCustomFields": Policy(read=EVERYONE, write=SUPER_ADMIN),
    # Key/value collections: one record {"id": key, "value": ...} per top-level key
    # Feature Access: one record per role; a user reads their own role's switches (admins read all)
    "rolePermissions": Policy(read=EVERYONE, write=SUPER_ADMIN, visible=_own_role_entry, check=_role_permissions_check),
    "financialSettings": Policy(read=EVERYONE, write=SUPER_ADMIN, redact=_redact_passwords),
    "voiceAgentSettings": Policy(read=EVERYONE, write=SUPER_ADMIN),
    "companyProfile": Policy(read=EVERYONE, write=SUPER_ADMIN, check=_company_profile_check),
    "loginDisclaimer": Policy(read=EVERYONE, write=SUPER_ADMIN, check=_login_disclaimer_check),
    # Branch Profiles block; every user creator picks from these names
    "branches": Policy(read=EVERYONE, write=SUPER_ADMIN, check=_branch_check),
    # "Company Assets Provided" items offered in Add User (max 10)
    "companyAssets": Policy(read=EVERYONE, write=SUPER_ADMIN, check=_company_asset_check),
    # Records for Research Recommendations block (Admins and the Super Admin keep it)
    "researchRecommendations": Policy(read=ADMIN, write=ADMIN, check=_research_recommendation_check,
                                      features=("research-recommendations",)),
}

for _collection, _rules in POLICIES.items():
    if _rules.owner:
        store.register_owner(_collection, _rules.owner)


def _policy(name: str) -> Policy:
    if name not in POLICIES:
        raise HTTPException(status_code=404, detail=f"Unknown collection '{name}'.")
    return POLICIES[name]


class _Viewer:
    """What one request's user may see; the team is computed once, on first use."""

    def __init__(self, user: dict):
        self.user = user
        self.admin = is_admin(user)
        self._team = None
        self._full = {}

    def full(self, policy: Policy) -> bool:
        """Admin-level access to this collection: an Admin, or granted one of its blocks in Feature Access."""
        if self.admin or not policy.features:
            return self.admin
        if policy.features not in self._full:
            self._full[policy.features] = explicitly_granted(self.user, *policy.features)
        return self._full[policy.features]

    @property
    def team(self) -> set:
        if self._team is None:
            self._team = team_ids(self.user)
        return self._team

    def can_read(self, policy: Policy, owner: Optional[str], doc: Optional[dict]) -> bool:
        if policy.read == ADMIN and not self.full(policy):
            return False
        if policy.read == SCOPED and not self.full(policy) and owner not in self.team:
            return False
        return not (policy.visible and doc is not None and not policy.visible(self.user, doc))

    def present(self, policy: Policy, doc: dict) -> dict:
        return policy.redact(self.user, doc) if policy.redact else doc

    def write_error(self, policy: Policy, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
        """Why this user may not replace `old` with `new` (None = delete), or None when allowed."""
        role = self.user["role"]
        if policy.write == SUPER_ADMIN and role != "Super Admin":
            return "Only a Super Admin can change this."
        if policy.write == ADMIN and not self.full(policy):
            return "Only an Admin or Super Admin can change this."
        if policy.write == SCOPED and not self.full(policy):
            for doc in (old, new):
                if doc is not None and policy.owner(doc) not in self.team:
                    return "This record belongs to someone outside your team."
            if new is None and role_rank(role) < policy.delete_min_rank:
                return "Your role cannot delete this record."
        if new is None and policy.delete_min_rank >= role_rank("Admin") and not self.admin:
            return "Only an Admin or Super Admin can delete this record."
        if policy.check:
            return policy.check(self.user, old, new)
        return None


def _epoch() -> str:
    """JSON of the data epoch, set when the data is reset (backend/reset_data.py); null before any reset.
    A browser that sees a new epoch drops its cached copy instead of uploading it to the emptied server."""
    return json.dumps(store.get_value("dataEpoch"))


# ==========================================
# API
# ==========================================
@router.get("")
def pull(collections: str = Query(..., description="Comma-separated collection names"),
         since: int = Query(0, ge=0),
         skipPool: str = Query("", max_length=200,
                               description="Comma-separated collections whose unowned records (the unassigned "
                                           "lead pool) stay on the server; their counts come from /api/leads/pool"),
         current_user: dict = Depends(get_current_user)):
    """since=0 returns each collection in full; otherwise only what changed after the cursor."""
    names = [n for n in dict.fromkeys(c.strip() for c in collections.split(",")) if n]
    policies = {n: _policy(n) for n in names}
    viewer = _Viewer(current_user)
    # Only collections with an owner can leave their unowned records out (today: leads)
    skip = {n.strip() for n in skipPool.split(",") if n.strip() in POOL_COLLECTIONS} & set(names)

    if since == 0:
        # Anything written while we read is newer than `cursor` and arrives on the next pull
        cursor = store.cursor()
        parts = []
        for name, policy in policies.items():
            items = []
            if policy.read != ADMIN or viewer.full(policy):
                owners = None if (policy.read != SCOPED or viewer.full(policy)) else viewer.team
                if policy.visible or policy.redact:
                    items = [json.dumps(viewer.present(policy, doc)) for doc in store.all(name, owners)
                             if viewer.can_read(policy, None, doc)]
                else:
                    # The owner filter already ran in SQL: send the stored JSON as-is, unparsed
                    # (a full lead list is the largest response in the app)
                    items = store.all_json(name, owners, owned_only=name in skip)
            # How many records stayed on the server: a browser must not take "no records" for an empty
            # collection (and upload its own old copy) when only the unassigned pool exists
            hidden = store.count_unowned(name) if name in skip and owners is None else 0
            parts.append(f'{json.dumps(name)}: {{"items": [{",".join(items)}], "deleted": [], "hidden": {int(hidden)}}}')
        body = f'{{"full": true, "cursor": {int(cursor)}, "epoch": {_epoch()}, "collections": {{{", ".join(parts)}}}}}'
        return Response(body, media_type="application/json")

    scopes = {}
    for name, policy in policies.items():
        if policy.read == ADMIN and not viewer.full(policy):
            continue
        scopes[name] = viewer.team if (policy.read == SCOPED and not viewer.full(policy)) else None
    feed = store.changes(scopes, since, owned_only=skip)
    items = {n: [] for n in names}
    deleted = {n: [] for n in names}
    for name, rid, owner, text, is_deleted in feed["rows"]:
        policy = policies[name]
        if is_deleted:
            deleted[name].append(rid)
        elif policy.visible or policy.redact:
            doc = json.loads(text)
            if viewer.can_read(policy, owner, doc):
                items[name].append(json.dumps(viewer.present(policy, doc)))
        else:
            items[name].append(text)  # already filtered by owner in SQL; sent as stored
    # A record reassigned away from this user's team: tell their browser to drop it
    moved = [(n, rid) for n, rid, _ in feed["moves"]]
    if moved:
        for name, rid in moved:
            current = store.get(name, rid)
            owner = None if current is None else policies[name].owner(current)
            if scopes.get(name) is None:
                # A full view only loses records that went back to the server-side pool
                if name in skip and owner is None:
                    deleted[name].append(rid)
            elif owner not in viewer.team:
                deleted[name].append(rid)
    parts = [f'{json.dumps(n)}: {{"items": [{",".join(items[n])}], "deleted": {json.dumps(list(dict.fromkeys(deleted[n])))}}}'
             for n in names]
    body = f'{{"full": false, "cursor": {int(feed["cursor"])}, "epoch": {_epoch()}, "collections": {{{", ".join(parts)}}}}}'
    return Response(body, media_type="application/json")


class CollectionChanges(BaseModel):
    upserts: List[dict] = []
    deletes: List[str] = []


class PushRequest(BaseModel):
    collections: Dict[str, CollectionChanges]


@router.post("")
def push(req: PushRequest, current_user: dict = Depends(get_current_user)):
    """Apply a browser's changes record by record. Records the user may not change are rejected
    (and listed) while the rest are saved, so one bad record never blocks a whole upload."""
    total = sum(len(c.upserts) + len(c.deletes) for c in req.collections.values())
    if total > MAX_PUSH_RECORDS:
        raise HTTPException(status_code=413, detail=f"At most {MAX_PUSH_RECORDS} records per sync request.")
    viewer = _Viewer(current_user)
    saved, rejected = {}, {}
    if not viewer.admin:
        viewer.team  # work the team out before taking the write lock, which every save in the CRM waits for

    with store.transaction():
        for name, changes in req.collections.items():
            policy = _policy(name)
            saved[name], rejected[name] = [], []
            existing = store.get_many(name, [d.get("id") for d in changes.upserts if isinstance(d.get("id"), str)]
                                      + [i for i in changes.deletes if isinstance(i, str)])
            writes = {}
            for doc in changes.upserts:
                rid = doc.get("id")
                if not isinstance(rid, str) or not rid or len(rid) > 200:
                    rejected[name].append({"id": rid, "reason": "Every record needs a string id."})
                    continue
                if len(json.dumps(doc)) > MAX_RECORD_CHARS:
                    rejected[name].append({"id": rid, "reason": "Record is too large."})
                    continue
                old = existing.get(rid)
                if policy.redact and old is not None and doc.get("value") is None and old.get("value") is not None:
                    doc = old  # a redacted value coming back unchanged must not wipe the real one
                error = viewer.write_error(policy, old, doc)
                if error:
                    rejected[name].append({"id": rid, "reason": error})
                    continue
                if old != doc:
                    writes[rid] = doc
                    if policy.on_write:
                        policy.on_write(old, doc)
                saved[name].append(rid)
            store.put_pairs(name, list(writes.items()))
            plain_deletes = []
            for rid in changes.deletes:
                old = existing.get(rid)
                if old is None:
                    saved[name].append(rid)  # already gone
                    continue
                error = viewer.write_error(policy, old, None)
                if error:
                    rejected[name].append({"id": rid, "reason": error})
                    continue
                if policy.on_delete:
                    policy.on_delete(rid)
                else:
                    plain_deletes.append(rid)
                saved[name].append(rid)
            store.delete_many(name, plain_deletes)
            _attach_server_copies(viewer, name, policy, rejected[name])
    return {"saved": saved, "rejected": rejected, "cursor": store.cursor()}


def _attach_server_copies(viewer: "_Viewer", name: str, policy: Policy, rejections: list) -> None:
    """Give each refused record the server's copy as this user may see it, read after this request's writes:
    `current` is the record (redacted like a pull), or null when it is not on the server or not theirs to see.
    The browser puts back just these records instead of downloading the whole collection again (a full lead
    list is 16-28 MB for an Admin). `pool` marks an unassigned lead, which a browser that skips the pool drops."""
    wanted = [r["id"] for r in rejections if isinstance(r.get("id"), str)]
    if not wanted:
        return
    found = store.get_many(name, wanted)
    for r in rejections:
        if not isinstance(r.get("id"), str):
            continue   # no usable id: the browser falls back to a full download
        doc = found.get(r["id"])
        owner = policy.owner(doc) if doc is not None and policy.owner else None
        if doc is None or not viewer.can_read(policy, owner, doc):
            r["current"] = None
        else:
            r["current"] = viewer.present(policy, doc)
            r["pool"] = name in POOL_COLLECTIONS and owner is None


# ==========================================
# PAN duplicate check (Client Information form)
# ==========================================
PAN_PATTERN = re.compile(r"[A-Z]{5}[0-9]{4}[A-Z]")
# Where a PAN may already be on file, and how the form names that place
PAN_SOURCES = (("paidClients", "an existing paid client"), ("eSignRecords", "an e-signed client"),
               ("sales", "a submitted sale"), ("leads", "another lead's client information"))


def _pans_of(doc: dict) -> set:
    found = {doc.get("panNumber")}
    for key in ("clientInfo", "fullClientInfo"):
        if isinstance(doc.get(key), dict):
            found.add(doc[key].get("panNumber"))
    return {str(p).replace(" ", "").upper() for p in found if p}


def normalize_txn(value) -> str:
    """A transaction / UTR number as compared for duplicates: no spaces, upper case."""
    return re.sub(r"\s+", "", str(value or "")).upper()


def _txns_of(doc: dict) -> set:
    found = []
    for src in (doc, doc.get("clientInfo"), doc.get("fullClientInfo")):
        if not isinstance(src, dict):
            continue
        numbers = src.get("transactionNumbers")
        found += numbers if isinstance(numbers, list) else []
        found.append(src.get("transactionId"))
    return {normalize_txn(t) for t in found if isinstance(t, (str, int)) and normalize_txn(t) not in ("", "N/A")}


# Every PAN and transaction number a record holds is indexed, so the checks below are index lookups,
# not a scan of each record's JSON
for _collection, _label in PAN_SOURCES:
    if _collection == "leads":
        # Leads also index their phone (last 10 digits), for the duplicate check on new leads, and while
        # unassigned their language ("pool"), so Assign Leads by Language never reads every lead
        store.register_keys(_collection, "pan-txn-phone-pool-v4",
                            lambda doc: [("pan", p) for p in _pans_of(doc)] + [("txn", t) for t in _txns_of(doc)]
                            + ([("phone", _digits10(doc.get("phone")))] if _digits10(doc.get("phone")) else [])
                            + lead_pool_keys(doc))
        continue
    store.register_keys(_collection, "pan-txn-v1",
                        lambda doc: [("pan", p) for p in _pans_of(doc)] + [("txn", t) for t in _txns_of(doc)])


# Master Data records index their phone too: the bulk-upload duplicate check (backend/lead_pool.py) is then an
# index lookup per row, not a read of every record
store.register_keys("masterRecords", "phone-v1",
                    lambda doc: [("phone", _digits10(doc.get("phone")))] if _digits10(doc.get("phone")) else [])


def _counts_as_on_file(collection: str, doc: dict) -> bool:
    # A sale turned down in review never made the PAN a client's
    if collection == "sales":
        status = f"{doc.get('status') or ''} {doc.get('stage') or ''}".lower()
        return "reject" not in status and "declin" not in status
    return True


@router.get("/pan-check")
def pan_check(pan: str = Query(..., max_length=20), leadId: str = Query("", max_length=200),
              current_user: dict = Depends(get_current_user)):
    """Whether a PAN is already on file anywhere in the CRM, whoever's team holds it. Answers only
    yes/no and the kind of record, never the other client's details. Records of `leadId` itself
    (this client's own earlier submission) do not count."""
    pan = pan.replace(" ", "").upper()
    if not PAN_PATTERN.fullmatch(pan):
        raise HTTPException(status_code=400, detail="Enter a valid 10-character PAN (e.g. ABCDE1234F).")
    if not is_admin(current_user) and not take_daily_quota("panChecks", current_user["id"]):
        raise HTTPException(status_code=429, detail="Too many PAN checks today. Try again tomorrow or ask the Super Admin.")
    for collection, label in PAN_SOURCES:
        for doc in store.find_by_key(collection, "pan", pan):
            own = doc.get("id") if collection == "leads" else doc.get("leadId")
            if leadId and own == leadId:
                continue
            if pan in _pans_of(doc) and _counts_as_on_file(collection, doc):
                return {"exists": True, "source": label}
    return {"exists": False}


TXN_DUPLICATE = "UTR number already exists, please contact Super Admin"


@router.get("/txn-check")
def txn_check(txn: str = Query(..., max_length=100), leadId: str = Query("", max_length=200),
              current_user: dict = Depends(get_current_user)):
    """Whether a transaction / UTR number is already on any client's record (New or Old Client), whoever's
    team holds it. Yes/no only. On this lead only the page being filled in does not count: the lead's own
    Client Information and its open sale (awaiting review or sent back), which this submission replaces.
    The lead's finished payments count, so an Old Client's next payment cannot reuse an earlier UTR."""
    value = normalize_txn(txn)
    if not value:
        raise HTTPException(status_code=400, detail="Enter a transaction number.")
    for collection, _label in PAN_SOURCES:
        for doc in store.find_by_key(collection, "txn", value):
            own = doc.get("id") if collection == "leads" else doc.get("leadId")
            if leadId and own == leadId and (collection == "leads" or (collection == "sales" and _open_sale(doc))):
                continue
            if value in _txns_of(doc) and _counts_as_on_file(collection, doc):
                return {"exists": True, "message": TXN_DUPLICATE}
    return {"exists": False}


# The fields an Old Client's PAN fills in: sections 1 (identity) and 2 (contact) of the Client Information page.
# Phone Number 1 always comes from the lead, so it is not among them.
PAN_DETAIL_FIELDS = ("clientCategory", "clientPrefix", "clientName", "firmName", "gstin", "email", "phone2", "clientState")
NON_INDIVIDUAL = "Non-Individual"
FIRM_FIELDS = ("firmName", "gstin")


def _when(doc: dict) -> str:
    return str(doc.get("updatedAt") or doc.get("createdAt") or doc.get("submittedAt") or doc.get("date") or "")


PAN_LOOKUPS = "panDetailsLookups"  # kv: {userId: [epoch seconds of recent lookups]}
PAN_LOOKUP_LIMIT = 30              # per user per hour
_pan_log = logging.getLogger("pan_details")


def _count_pan_lookup(user_id: str) -> bool:
    """Record one lookup; False when the user already made PAN_LOOKUP_LIMIT in the last hour."""
    now = time.time()
    with store.update_value(PAN_LOOKUPS, {}) as box:
        lookups = box[0] or {}
        recent = [t for t in lookups.get(user_id, []) if now - t < 3600]
        if len(recent) >= PAN_LOOKUP_LIMIT:
            return False
        lookups[user_id] = recent + [now]
        box[0] = {u: ts for u, ts in lookups.items() if any(now - t < 3600 for t in ts)}
    return True


@router.get("/pan-details")
def pan_details(pan: str = Query(..., max_length=20), leadId: str = Query("", max_length=200),
                current_user: dict = Depends(get_current_user)):
    """Old Client: the client's identity and contact details already in the CRM for this exact PAN (newest
    record first), so the page fills them in. Only the fields of those two sections are returned.

    The client may have been sold by another team, so the lookup is not limited to the user's own records.
    Instead it is tied to the Client Information page: it needs a lead the user can open, is limited to
    PAN_LOOKUP_LIMIT an hour per user, and every lookup is logged."""
    pan = pan.replace(" ", "").upper()
    if not PAN_PATTERN.fullmatch(pan):
        raise HTTPException(status_code=400, detail="Enter a valid 10-character PAN (e.g. ABCDE1234F).")
    lead = store.get("leads", leadId) if leadId else None
    if not lead or not _Viewer(current_user).can_read(POLICIES["leads"], _lead_owner(lead), lead):
        raise HTTPException(status_code=403, detail="Look up a PAN from the Client Information page of your own lead.")
    if not _count_pan_lookup(current_user["id"]):
        raise HTTPException(status_code=429, detail=f"Too many PAN lookups: at most {PAN_LOOKUP_LIMIT} an hour. Try again later.")
    _pan_log.info("PAN details lookup by %s for lead %s (PAN ending %s)", current_user["id"], leadId, pan[-4:])
    viewer = _Viewer(current_user)
    # Only the lead's own Phone Number 1 (set by the upload; a non-admin cannot change it)
    lead_phones = {_digits10(lead.get("phone"))} - {""}
    found = []
    for rank, (collection, _label) in enumerate(PAN_SOURCES):
        for doc in store.find_by_key(collection, "pan", pan):
            if pan not in _pans_of(doc) or not _counts_as_on_file(collection, doc):
                continue
            merged = {**doc, **(doc.get("clientInfo") if isinstance(doc.get("clientInfo"), dict) else {}),
                      **(doc.get("fullClientInfo") if isinstance(doc.get("fullClientInfo"), dict) else {})}
            # Another team's client: their details only when this lead is the same person (same phone number),
            # so a self-made lead cannot be used to read any client's email and phone by PAN
            policy_ = POLICIES.get(collection)
            if not (policy_ and viewer.can_read(policy_, policy_.owner(doc) if policy_.owner else None, doc)):
                doc_phones = {_digits10(v) for k, v in merged.items()
                              if isinstance(v, (str, int)) and ("phone" in k.lower() or "mobile" in k.lower())} - {""}
                if not (lead_phones & doc_phones):
                    continue
            if not merged.get("clientName"):
                merged["clientName"] = merged.get("contactPerson") or ""
            # Firm Name / GSTIN / GST certificate belong to a Non-Individual record only: Individual records and the
            # Paid block's older entries can hold a placeholder firm name ("<name> Co.") that is not the client's
            firm = str(merged.get("clientCategory") or "").strip() == NON_INDIVIDUAL
            details = {k: str(merged[k]).strip() for k in PAN_DETAIL_FIELDS
                       if isinstance(merged.get(k), (str, int, float)) and str(merged[k]).strip()
                       and (firm or k not in FIRM_FIELDS)}
            cert = merged.get("gstCertificateFile")
            policy = POLICIES.get(collection)
            # The certificate on file, so a Non-Individual Old Client need not upload it again. Unlike the
            # identity fields it is a document, so only from a record this user may read anyway (own / team)
            if (firm and isinstance(cert, dict) and str(cert.get("dataUrl") or "").startswith("data:") and policy
                    and viewer.can_read(policy, policy.owner(doc) if policy.owner else None, doc)):
                details["gstCertificateFile"] = {k: cert.get(k) for k in ("name", "size", "type", "dataUrl")}
            if details:
                found.append((_when(doc), -rank, details))
    if not found:
        return {"found": False}
    # Newest record wins; fields it lacks come from older ones
    found.sort(key=lambda f: (f[0], f[1]), reverse=True)
    details = {}
    for _when_, _rank, d in reversed(found):
        details.update(d)
    return {"found": True, "details": details}
