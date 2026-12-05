"""Client Master block: look a client up by PAN or mobile number.

Shows what was entered on the Client Information Page (every submission, newest first), when the
Leegality agreement was signed, the invoices emailed to the client (downloadable), and the client's
grievance files: up to 10 uploads per client per day, renamable, filterable by upload date; and the
Daily Operations files (documents, call recordings, WhatsApp backups...): up to 10 per client per day,
downloaded as a ZIP whose folder is named after the client's PAN.
A submission's details can be edited here once the user re-enters their own login password.

The search runs here, over every team's records, because a browser only holds its own team's.
Who may use it is the "client-master" feature in the Feature Access Block (Super Admin and Admin by
default), checked on every request.
"""
import base64
import io
import re
import zipfile
from urllib.parse import quote
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel

try:
    from backend import store, invoice
    from backend.auth import get_current_user, verify_password, check_not_locked, record_failure, clear_failures, ensure_can_download, granted_features
    from backend.old_client_review import REVIEWS, INVOICE_PDFS
    from backend.sync import INDIAN_STATES
except ImportError:
    import store
    import invoice
    from auth import get_current_user, verify_password, check_not_locked, record_failure, clear_failures, ensure_can_download, granted_features
    from old_client_review import REVIEWS, INVOICE_PDFS
    from sync import INDIAN_STATES


FEATURE_ID = "client-master"
DEFAULT_ROLES = ("Super Admin", "Admin")  # kept in step with CRM_FEATURES in CRMContext.jsx
GRIEVANCES = "clientGrievances"           # file details; server-only (not in sync.POLICIES)
GRIEVANCE_FILES = "clientGrievanceFiles"  # file contents, apart so listing never loads them
MAX_FILES_PER_DAY = 10
MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_NAME_CHARS = 150
IST = timezone(timedelta(hours=5, minutes=30))
PAN_RE = re.compile(r"[A-Z]{5}[0-9]{4}[A-Z]")
KEY_RE = re.compile(r"(PAN):([A-Z]{5}[0-9]{4}[A-Z])|(MOBILE):([0-9]{10})")
DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")

# Client Information Page fields shown in the block (attachments and their data stay out)
DETAIL_FIELDS = ("clientType", "panNumber", "clientCategory", "clientPrefix", "clientName", "firmName", "gstin",
                 "email", "phone1", "phone2", "clientState", "paymentDate", "serviceName", "serviceTenure",
                 "serviceEndDate", "transactionNumbers", "grossSales", "netSales", "gst", "submissionDate")

router = APIRouter(prefix="/api/client-master", tags=["client-master"])


# ==========================================
# Access
# ==========================================
def _allowed(user: dict) -> bool:
    """Same rule as hasPermission() in CRMContext.jsx: the role's Feature Access switch first, then its default."""
    perms = granted_features(user)
    if isinstance(perms, dict) and isinstance(perms.get(FEATURE_ID), bool):
        return perms[FEATURE_ID]
    return user.get("role") in DEFAULT_ROLES


def require_access(current_user: dict = Depends(get_current_user)) -> dict:
    if not _allowed(current_user):
        raise HTTPException(status_code=403, detail="You do not have access to the Client Master block.")
    return current_user


# ==========================================
# Finding the client
# ==========================================
def _pan(value) -> str:
    return str(value or "").replace(" ", "").upper()


def _mobile(value) -> str:
    """The 10-digit Indian mobile number in `value` (+91 / 0 prefixes and separators dropped), or ''."""
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    return digits if len(digits) == 10 else ""


def parse_query(q: str) -> tuple:
    """('PAN', 'ABCDE1234F') or ('MOBILE', '9876543210'); 400 for anything else."""
    text = (q or "").strip()
    if PAN_RE.fullmatch(_pan(text)):
        return "PAN", _pan(text)
    mobile = _mobile(text)
    if mobile and not re.search(r"[A-Za-z]", text):
        return "MOBILE", mobile
    raise HTTPException(status_code=400, detail="Enter a 10-character PAN (e.g. ABCDE1234F) or a 10-digit mobile number.")


def _infos(doc: dict) -> list:
    """The Client Information Page dicts a record holds (itself counts for flat sales/paid/e-sign records)."""
    found = [doc[k] for k in ("fullClientInfo", "clientInfo", "details") if isinstance(doc.get(k), dict)]
    return found + [doc]


def _matches(doc: dict, kind: str, value: str) -> bool:
    for info in _infos(doc):
        if kind == "PAN" and _pan(info.get("panNumber")) == value:
            return True
        if kind == "MOBILE" and value in {_mobile(info.get(k)) for k in ("phone1", "phone2", "phone")}:
            return True
    return False


def _records(collection: str, kind: str, value: str) -> list:
    # SQL pre-filter: the PAN itself, or the mobile's last 5 digits (which survive "98765 43210" style spacing)
    needle = value if kind == "PAN" else value[-5:]
    return [d for d in store.containing(collection, needle) if _matches(d, kind, value)]


def _clean(info: dict) -> dict:
    out = {k: info.get(k) for k in DETAIL_FIELDS if info.get(k) not in (None, "")}
    modes = info.get("paymentModes")
    if isinstance(modes, list):
        out["paymentModes"] = [{"mode": str(m.get("mode") or ""), "amount": m.get("amount")}
                               for m in modes if isinstance(m, dict) and (m.get("mode") or m.get("amount"))]
    sharing = info.get("employeeSharing")
    if isinstance(sharing, dict) and sharing.get("present"):
        out["employeeSharing"] = {"mode": sharing.get("mode"), "shares": [
            {"name": s.get("name") or s.get("employeeName") or "", "value": s.get("value")}
            for s in sharing.get("shares") or [] if isinstance(s, dict)]}
    return out


def _sale_day(sale: dict) -> str:
    info = sale.get("fullClientInfo") or {}
    return str(info.get("submissionDate") or sale.get("date") or "")


def _last_edit(doc: dict) -> Optional[dict]:
    edits = doc.get(EDITS_FIELD)
    if not isinstance(edits, list) or not edits or not isinstance(edits[-1], dict):
        return None
    last = edits[-1]
    return {"at": last.get("at") or "", "by": last.get("by") or "", "fields": sorted((last.get("changes") or {}).keys())}


def _submissions(sales: list, leads: list) -> list:
    """Every Client Information Page submission, newest first: one per sale, plus leads whose
    submission has no sale on file."""
    out, sale_leads = [], set()
    for s in sales:
        info = s.get("fullClientInfo") if isinstance(s.get("fullClientInfo"), dict) else s
        sale_leads.add(s.get("leadId"))
        out.append({"saleId": s.get("id"), "leadId": s.get("leadId"), "date": _sale_day(s),
                    "submittedBy": s.get("employeeName") or "", "status": s.get("status") or "",
                    "lastEdit": _last_edit(s),
                    "details": {**_clean(info), "clientType": s.get("clientType") or info.get("clientType") or ""}})
    for lead in leads:
        info = lead.get("clientInfo")
        if isinstance(info, dict) and info and lead.get("id") not in sale_leads:
            out.append({"saleId": None, "leadId": lead.get("id"), "date": str(info.get("submissionDate") or ""),
                        "submittedBy": lead.get("assignedToName") or "", "status": lead.get("disposition") or "",
                        "lastEdit": _last_edit(lead), "details": _clean(info)})
    out.sort(key=lambda x: x["date"], reverse=True)
    return out


def _signings(sales: list, esigns: list, paid: list) -> list:
    """When the Leegality agreement was signed, one row per document, newest first."""
    rows = {}
    for r in esigns:
        rows[r.get("documentId") or r.get("id")] = {
            "documentId": r.get("documentId") or "", "signedAt": r.get("confirmedAt") or "",
            "serviceName": r.get("serviceName") or "", "serviceTenure": r.get("serviceTenure") or "",
            "signatureType": r.get("usedSignatureType") or "", "saleId": r.get("saleId")}
    for s in sales:
        doc = s.get("eSignDocumentId")
        if doc and doc not in rows and (s.get("eSignedAt") or s.get("eSignStatus") == "Completed"):
            info = s.get("fullClientInfo") or {}
            rows[doc] = {"documentId": doc, "signedAt": s.get("eSignedAt") or "",
                         "serviceName": s.get("serviceOpted") or info.get("serviceName") or "",
                         "serviceTenure": s.get("serviceTenure") or "", "signatureType": "", "saleId": s.get("id")}
    for p in paid:
        doc = p.get("documentId")
        if doc and doc not in rows and (p.get("signedAt") or p.get("eSignedAt")):
            rows[doc] = {"documentId": doc, "signedAt": p.get("signedAt") or p.get("eSignedAt"),
                         "serviceName": p.get("serviceName") or "", "serviceTenure": p.get("serviceTenure") or "",
                         "signatureType": "", "saleId": p.get("saleId")}
    return sorted(rows.values(), key=lambda r: str(r["signedAt"] or ""), reverse=True)


def _invoices(reviews: list) -> list:
    """Invoices emailed to the client (approved Old Client renewals), newest first."""
    out = []
    for r in reviews:
        if r.get("status") != "approved" or not r.get("invoiceNumber"):
            continue
        d = r.get("details") or {}
        out.append({"id": r["id"], "invoiceNumber": r["invoiceNumber"], "sentAt": r.get("decidedAt") or "",
                    "emailedTo": r.get("emailedTo") or d.get("email") or "", "fileName": r.get("invoiceFile") or "",
                    "serviceName": d.get("serviceName") or "", "serviceTenure": d.get("serviceTenure") or "",
                    "grossSales": d.get("grossSales") or "", "approvedBy": r.get("decidedBy") or ""})
    return sorted(out, key=lambda x: x["sentAt"], reverse=True)


def _with_sales(collection: str, found: list, sale_ids: set) -> list:
    """`found` plus the records of the client's sales that lack the PAN / phone searched for."""
    have = {d.get("id") for d in found}
    for sale_id in sale_ids:
        found += [d for d in store.containing(collection, sale_id) if d.get("saleId") == sale_id and d.get("id") not in have]
        have = {d.get("id") for d in found}
    return found


KRA_RECORDS = "kraRecords"        # backend/kra.py
WELCOME_KIT_LOG = "welcomeKitLog"  # backend/email_kit.py
OLD_CLIENT = "Old Client"
DEAD_SALE = ("Rejected", "Declined")


# Statuses of a new-client sale that has not (yet) passed the review of its Client Information.
# With the Telegram review group off there is no group step, so the Super Admin's approval counts.
NOT_REVIEWED = ("Awaiting Telegram Approval", "Rejected in Telegram Review", "Pending Super Admin Review",
                "Pending Super Admin Approval", "Rejected by Super Admin", "Rejected")
OLD_CLIENT_APPROVED = "Old Client - Approved"


def client_info_review(sales: list) -> dict:
    """Whether the latest Client Information Page submission passed its review: the Telegram review group
    (an Old Client's invoice approval, which is its only review). Shown under Step 1 of the Client MASTER."""
    if not sales:
        return {"approved": False, "submitted": False, "status": "", "by": "", "at": "", "saleId": None}
    sale = max(sales, key=lambda s: (_sale_day(s), str(s.get("id") or "")))
    status = str(sale.get("status") or "")
    group = sale.get("telegramReview") if isinstance(sale.get("telegramReview"), dict) else {}
    if sale.get("clientType") == OLD_CLIENT:
        approved = status == OLD_CLIENT_APPROVED
    else:
        approved = group.get("decision") == "Approved" or (bool(status) and status not in NOT_REVIEWED)
    return {"approved": approved, "submitted": True, "status": status, "saleId": sale.get("id"),
            "by": group.get("by") or "", "at": group.get("at") or ""}


def _iso_day(value) -> str:
    text = str(value or "").strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", text)
    if m:
        return m.group(0)
    m = re.match(r"^(\d{1,2})[-/](\d{1,2})[-/](\d{4})", text)
    return f"{m[3]}-{int(m[2]):02d}-{int(m[1]):02d}" if m else ""


def client_status(sales: list, paid: list, pan: str, today: Optional[str] = None,
                  kra_records: Optional[list] = None, kit_log: Optional[list] = None) -> dict:
    """The five-step overview at the top of the Client MASTER: KRA, eKYC/MITC, Welcome Kit, Service, Expired.
    `kra_records` / `kit_log` let the full export read those collections once instead of per client."""
    today = today or datetime.now(timezone(timedelta(hours=5, minutes=30))).date().isoformat()
    sale_ids = {s.get("id") for s in sales if s.get("id")}

    kra_records = store.all(KRA_RECORDS) if kra_records is None else kra_records
    kra = [r for r in kra_records if (pan and r.get("pan") == pan) or r.get("saleId") in sale_ids]
    kra.sort(key=lambda r: r.get("fetchedAt") or "")
    kra_last = kra[-1] if kra else None

    # e-KYC / MITC runs on the client's latest new-client sale (an Old Client renewal never e-signs)
    live = [s for s in sales if s.get("clientType") != OLD_CLIENT and not any(w in str(s.get("status") or "") for w in DEAD_SALE)]
    live.sort(key=lambda s: (_sale_day(s), str(s.get("id") or "")))
    sale = live[-1] if live else None
    # The latest sale's own e-sign decides; with no open sale, any completed e-sign of the client counts
    signed = (sale.get("eSignStatus") == "Completed") if sale else         (any(s.get("eSignStatus") == "Completed" for s in sales) or any(p.get("eSignedAt") for p in paid))
    details = (sale or {}).get("eSignDetails") or {}
    link_sent = bool(sale and (sale.get("eSignDocumentId") or details.get("dispatchedAt")))
    signed_at = next((p.get("eSignedAt") for p in sorted(paid, key=lambda p: p.get("serviceStartDate") or "", reverse=True)
                      if p.get("eSignedAt")), "") or next((s.get("eSignedAt") for s in sales if s.get("eSignedAt")), "")

    kit_log = (store.get_value(WELCOME_KIT_LOG, []) or []) if kit_log is None else kit_log
    kits = [e for e in kit_log if e.get("saleId") in sale_ids]
    kits.sort(key=lambda e: e.get("sentAt") or "")
    kit_sale = next((s for s in reversed(live) if s.get("eSignStatus") == "Completed"), None) or sale

    current = list(paid)
    running = [p for p in current if p.get("status") != "Service Expired"
               and (not p.get("serviceEndDate") or str(p["serviceEndDate"]) > today)]
    enabled = [p for p in running if isinstance(p.get("segments"), list) and p["segments"]]
    latest = max(current, key=lambda p: str(p.get("serviceEndDate") or ""), default=None)
    expired = bool(current) and not running

    return {
        "review": client_info_review(sales),
        "kra": {"completed": bool(kra_last), "kycStatus": (kra_last or {}).get("kycStatus") or "",
                "fetchedAt": (kra_last or {}).get("fetchedAt") or "", "saleId": (sale or {}).get("id")},
        "ekyc": {"completed": signed, "linkSent": link_sent or signed, "saleId": (sale or {}).get("id"),
                 "eSignStatus": (sale or {}).get("eSignStatus") or "", "documentId": (sale or {}).get("eSignDocumentId") or "",
                 "signedAt": _iso_day(signed_at),
                 # Only when every sale is an Old Client renewal; a rejected new-client sale still needs eKYC
                 "oldClientOnly": bool(sales) and all(s.get("clientType") == OLD_CLIENT for s in sales)},
        "welcomeKit": {"sent": bool(kits), "sentAt": (kits[-1] if kits else {}).get("sentAt") or "",
                       "to": (kits[-1] if kits else {}).get("to") or "", "saleId": (kit_sale or {}).get("id")},
        "service": {"enabled": bool(enabled), "hasService": bool(current),
                    "services": [{"serviceName": p.get("serviceName") or "", "segments": p.get("segments") or [],
                                  "endDate": p.get("serviceEndDate") or ""} for p in running]},
        "expired": {"expired": expired, "hasService": bool(current),
                    "endDate": (latest or {}).get("serviceEndDate") or "", "expiredAt": (latest or {}).get("expiredAt") or ""},
    }


def find_client(kind: str, value: str) -> Optional[dict]:
    leads = [d for d in _records("leads", kind, value) if isinstance(d.get("clientInfo"), dict) and d["clientInfo"]]
    sales = _records("sales", kind, value)
    sale_ids = {s.get("id") for s in sales if s.get("id")}
    esigns = _with_sales("eSignRecords", _records("eSignRecords", kind, value), sale_ids)
    paid = _with_sales("paidClients", _records("paidClients", kind, value), sale_ids)
    reviews = _records(REVIEWS, kind, value)
    submissions = _submissions(sales, leads)
    if not (submissions or esigns or paid or reviews):
        return None
    pans = [_pan(i.get("panNumber")) for d in (*sales, *leads, *esigns, *paid, *reviews) for i in _infos(d)]
    pan = next((p for p in pans if PAN_RE.fullmatch(p)), "")
    return {
        "query": {"kind": kind, "value": value},
        # Grievances follow the client's PAN when known, so a mobile search finds the same files
        "clientKey": f"PAN:{pan}" if pan else f"MOBILE:{value}",
        "client": submissions[0]["details"] if submissions else _clean((paid or esigns or [{}])[0]),
        "submissions": submissions,
        "leegality": _signings(sales, esigns, paid),
        "invoices": _invoices(reviews),
        "status": client_status(sales, paid, pan),
    }


def _record_ids(doc: dict) -> tuple:
    """(PAN, mobile) a record carries, either may be ''."""
    pan = next((p for p in (_pan(i.get("panNumber")) for i in _infos(doc)) if PAN_RE.fullmatch(p)), "")
    mobile = next((m for i in _infos(doc) for m in (_mobile(i.get(k)) for k in ("phone1", "phone2", "phone")) if m), "")
    return pan, mobile


def export_all(today: Optional[str] = None) -> list:
    """Every client the Client MASTER can show, each in the shape find_client() returns plus its grievance
    files: the full backup offered before Clear all lead & sales data. Each collection is read once."""
    sales = store.all("sales")
    leads = [d for d in store.all("leads") if isinstance(d.get("clientInfo"), dict) and d["clientInfo"]]
    esigns, paid, reviews = store.all("eSignRecords"), store.all("paidClients"), store.all(REVIEWS)
    kra_records, kit_log = store.all(KRA_RECORDS), store.get_value(WELCOME_KIT_LOG, []) or []
    grievances = store.all(GRIEVANCES)

    # A client is their PAN; a record with only a mobile joins the PAN seen with that mobile elsewhere
    pan_of_mobile = {}
    for doc in (*sales, *leads, *esigns, *paid, *reviews):
        pan, mobile = _record_ids(doc)
        if pan and mobile:
            pan_of_mobile.setdefault(mobile, pan)
    sale_key = {}

    def key_of(doc: dict) -> str:
        pan, mobile = _record_ids(doc)
        if pan:
            return f"PAN:{pan}"
        if mobile:
            return f"PAN:{pan_of_mobile[mobile]}" if mobile in pan_of_mobile else f"MOBILE:{mobile}"
        return sale_key.get(doc.get("saleId")) or f"RECORD:{doc.get('saleId') or doc.get('id')}"

    groups = {}

    def add(kind: str, doc: dict) -> str:
        key = key_of(doc)
        groups.setdefault(key, {"sales": [], "leads": [], "esigns": [], "paid": [], "reviews": []})[kind].append(doc)
        return key

    for s in sales:
        sale_key[s.get("id")] = add("sales", s)
    for kind, docs in (("leads", leads), ("esigns", esigns), ("paid", paid), ("reviews", reviews)):
        for d in docs:
            add(kind, d)

    out = []
    for key, g in groups.items():
        submissions = _submissions(g["sales"], g["leads"])
        pan = key[4:] if key.startswith("PAN:") else ""
        out.append({
            "clientKey": key,
            "client": submissions[0]["details"] if submissions else _clean((g["paid"] or g["esigns"] or g["reviews"] or [{}])[0]),
            "submissions": submissions,
            "leegality": _signings(g["sales"], g["esigns"], g["paid"]),
            "invoices": _invoices(g["reviews"]),
            "paid": [{k: p.get(k) for k in ("serviceName", "serviceTenure", "serviceStartDate", "serviceEndDate", "eSignedAt",
                                            "status", "segments", "documentId", "submittedBy")} for p in g["paid"]],
            "status": client_status(g["sales"], g["paid"], pan, today, kra_records, kit_log),
            "grievances": [_view(m) for m in grievances if m.get("clientKey") == key],
        })
    out.sort(key=lambda c: str((c["client"] or {}).get("clientName") or c["clientKey"]).lower())
    return out


@router.get("/export")
def export(current_user: dict = Depends(get_current_user)):
    """Full Client MASTER backup (Super Admin only): offered before the Danger zone's Clear all lead & sales data."""
    if current_user.get("role") != "Super Admin":
        raise HTTPException(status_code=403, detail="Only a Super Admin can download the full Client Master backup.")
    ensure_can_download(current_user)
    return {"generatedAt": datetime.now(IST).isoformat(), "clients": export_all()}


@router.get("/search")
def search(q: str = Query(..., max_length=30), current_user: dict = Depends(require_access)):
    kind, value = parse_query(q)
    found = find_client(kind, value)
    if not found:
        label = "PAN" if kind == "PAN" else "mobile number"
        raise HTTPException(status_code=404, detail=f"No client with {label} {value} is on file.")
    return found



# ==========================================
# Editing a submission (password protected)
# ==========================================
EDITS_FIELD = "clientMasterEdits"  # on the sale / lead: who changed what, newest last
MAX_EDITS_KEPT = 50
MAX_TEXT = 200
EMAIL_RE = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")
GSTIN_RE = re.compile(r"[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]")
CATEGORIES = ("Individual", "Non-Individual")
PREFIXES = ("Mr.", "Miss", "Mrs.")
SHARING_MODES = ("fixed", "percentage")
TEXT_FIELDS = ("clientName", "firmName", "serviceName", "serviceTenure")
AMOUNT_FIELDS = ("grossSales", "netSales", "gst")
DATE_FIELDS = ("paymentDate", "serviceEndDate")
LABELS = {"clientCategory": "Client Category", "clientPrefix": "Title", "clientName": "Client Name", "firmName": "Firm Name",
          "gstin": "GSTIN", "panNumber": "PAN Number", "email": "Email", "phone1": "Phone 1", "phone2": "Phone 2",
          "clientState": "State", "paymentDate": "Payment Date", "serviceName": "Service Name",
          "serviceTenure": "Service Tenure", "serviceEndDate": "Service End Date", "transactionNumbers": "Transaction No(s).",
          "paymentModes": "Mode(s) of Payment", "grossSales": "Gross Sales", "netSales": "Net Sales", "gst": "GST",
          "employeeSharing": "Sharing"}
# Every Client Information Page field this block can change. Client Type is left out: it decides the
# sale's workflow (New Client e-sign vs Old Client invoice), so it is not just data.
EDITABLE = tuple(LABELS)


class ClientUnlock(BaseModel):
    password: str


class ClientEdit(BaseModel):
    saleId: Optional[str] = None
    leadId: Optional[str] = None
    password: str
    changes: dict


def _check_password(user: dict, password: str) -> None:
    """The caller re-enters their own password. Failures share the login lockout counter, so this
    cannot be used to guess passwords faster than the login page."""
    key = f"acct:{user['id']}"
    check_not_locked(key)
    if not verify_password(password or "", user.get("passwordHash")):
        record_failure(key)
        raise HTTPException(status_code=401, detail="Incorrect password. Enter your own login password to edit client details.")
    clear_failures(key)


def _bad(field: str, message: str):
    raise HTTPException(status_code=400, detail=f"{LABELS.get(field, field)}: {message}")


def _amount(field: str, value) -> str:
    text = str(value if value is not None else "").replace(",", "").replace("₹", "").strip()
    try:
        number = float(text)
    except ValueError:
        _bad(field, "enter a number.")
    if not (0 <= number <= 1e10):
        _bad(field, "enter an amount of 0 or more.")
    return f"{number:.2f}"


def _text(field: str, value, required: bool = False) -> str:
    text = " ".join(str(value if value is not None else "").split())
    if required and not text:
        _bad(field, "this cannot be empty.")
    if len(text) > MAX_TEXT:
        _bad(field, f"at most {MAX_TEXT} characters.")
    return text


def _valid_date(text: str) -> bool:
    try:
        datetime.strptime(text, "%Y-%m-%d")
        return True
    except ValueError:
        return False


def _normalise(field: str, value, current: dict):
    """The value to store for `field`, or a 400 explaining what is wrong with it."""
    if field in TEXT_FIELDS:
        return _text(field, value, required=field in ("clientName", "serviceName"))
    if field in AMOUNT_FIELDS:
        return _amount(field, value)
    if field in DATE_FIELDS:
        text = str(value or "").strip()
        if text and not (DATE_RE.fullmatch(text) and _valid_date(text)):
            _bad(field, "use a date (YYYY-MM-DD).")
        if field == "paymentDate" and not text:
            _bad(field, "this cannot be empty.")
        return text
    if field == "clientCategory":
        if value not in CATEGORIES:
            _bad(field, "choose Individual or Non-Individual.")
        return value
    if field == "clientPrefix":
        if value not in PREFIXES:
            _bad(field, "choose Mr., Miss or Mrs.")
        return value
    if field == "clientState":
        if value not in INDIAN_STATES:
            _bad(field, "choose a state from the list.")
        return value
    if field == "panNumber":
        pan = _pan(value)
        if not PAN_RE.fullmatch(pan):
            _bad(field, "enter a 10-character PAN (e.g. ABCDE1234F).")
        return pan
    if field == "gstin":
        gstin = str(value or "").replace(" ", "").upper()
        if gstin and not GSTIN_RE.fullmatch(gstin):
            _bad(field, "enter a valid 15-character GSTIN or leave it empty.")
        return gstin
    if field == "email":
        email = str(value or "").strip()
        if not EMAIL_RE.fullmatch(email) or len(email) > MAX_TEXT:
            _bad(field, "enter a valid email address.")
        return email
    if field in ("phone1", "phone2"):
        text = str(value or "").strip()
        if not text and field == "phone2":
            return ""
        mobile = _mobile(text)
        if not mobile:
            _bad(field, "enter a 10-digit mobile number.")
        return mobile
    if field == "transactionNumbers":
        items = value if isinstance(value, list) else str(value or "").split(",")
        numbers = [n for n in (_text(field, v) for v in items) if n]
        if not numbers:
            _bad(field, "enter at least one transaction number.")
        if len(numbers) > 20:
            _bad(field, "at most 20 numbers.")
        return numbers
    if field == "paymentModes":
        if not isinstance(value, list) or not value:
            _bad(field, "add at least one mode of payment.")
        if len(value) > 10:
            _bad(field, "up to 10 modes of payment.")
        rows, seen = [], set()
        for row in value:
            if not isinstance(row, dict):
                _bad(field, "each row needs a mode and an amount.")
            mode = _text(field, row.get("mode"), required=True)
            if mode.lower() in seen:
                _bad(field, f'"{mode}" is listed twice.')
            seen.add(mode.lower())
            amount = _amount(field, row.get("amount"))
            if float(amount) <= 0:
                _bad(field, "each amount must be above 0.")
            rows.append({"mode": mode, "amount": amount})
        return rows
    if field == "employeeSharing":
        # Only the mode and the share values change here; who shares the sale stays as submitted
        old = current.get("employeeSharing")
        if not isinstance(old, dict) or not old.get("present"):
            _bad(field, "this submission has no employee sharing to edit.")
        if not isinstance(value, dict) or value.get("mode") not in SHARING_MODES:
            _bad(field, "choose fixed amount or percentage.")
        values = value.get("values")
        shares = [s for s in old.get("shares") or [] if isinstance(s, dict)]
        if not isinstance(values, list) or len(values) != len(shares):
            _bad(field, "give one value per sharing employee.")
        new_shares = []
        for share, v in zip(shares, values):
            amount = float(_amount(field, v))
            if value["mode"] == "percentage" and amount > 100:
                _bad(field, "a percentage cannot be above 100.")
            new_shares.append({**share, "value": f"{amount:g}"})
        if value["mode"] == "percentage" and sum(float(s["value"]) for s in new_shares) > 100:
            _bad(field, "the percentages add up to more than 100.")
        return {**old, "mode": value["mode"], "shares": new_shares}
    _bad(field, "this field cannot be edited.")


def _comparable(field: str, value):
    if field == "employeeSharing":
        value = value if isinstance(value, dict) else {}
        return (value.get("mode"), [_comparable("gst", s.get("value")) for s in value.get("shares") or [] if isinstance(s, dict)])
    if field == "transactionNumbers":
        return [str(v) for v in (value if isinstance(value, list) else [value]) if v not in (None, "")]
    if field == "paymentModes":
        return [(str(r.get("mode") or ""), _comparable("gst", r.get("amount"))) for r in value or [] if isinstance(r, dict)]
    if field in AMOUNT_FIELDS:
        try:
            return round(float(str(value).replace(",", "").replace("₹", "")), 2)
        except ValueError:
            return str(value or "")
    if field in ("phone1", "phone2"):
        return _mobile(value) or str(value or "")
    return str(value if value is not None else "")


def _audit_value(field: str, value):
    if field == "employeeSharing":
        value = value if isinstance(value, dict) else {}
        return {"mode": value.get("mode"), "values": [s.get("value") for s in value.get("shares") or [] if isinstance(s, dict)]}
    return value


def _rupees(value) -> str:
    """₹ with Indian digit grouping, as the Client Information Page writes it (₹1,18,000)."""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return str(value or "")
    whole, frac = f"{number:.2f}".split(".")
    head, tail = whole[:-3], whole[-3:]
    groups = []
    while len(head) > 2:
        groups.insert(0, head[-2:])
        head = head[:-2]
    if head:
        groups.insert(0, head)
    return "₹" + ",".join(groups + [tail]) + ("" if frac == "00" else f".{frac}")


def _mirror_sale(sale: dict, info: dict, changed: set) -> None:
    """The copies of client details a sale keeps outside fullClientInfo (lists and reports read them)."""
    for field in ("grossSales", "netSales", "gst", "panNumber", "serviceTenure", "transactionNumbers", "paymentModes",
                  "clientCategory", "clientState", "phone1", "phone2", "email", "employeeSharing"):
        if field in changed:
            sale[field] = info[field]
    if changed & {"clientName", "firmName"}:
        sale["clientName"] = info.get("firmName") or info.get("clientName")
        sale["contactPerson"] = info.get("clientName")
    if "serviceName" in changed:
        sale["serviceOpted"] = info["serviceName"]
    if "grossSales" in changed:
        sale["amount"] = _rupees(info["grossSales"])


def _mirror_lead(lead: dict, info: dict, changed: set) -> None:
    lead["clientInfo"] = {**(lead.get("clientInfo") or {}), **{f: info[f] for f in changed}}
    if changed & {"clientName", "firmName"}:
        lead["clientName"] = info.get("firmName") or info.get("clientName") or lead.get("clientName")
        lead["contactPerson"] = info.get("clientName") or lead.get("contactPerson")
    if "phone1" in changed:
        lead["phone"] = info["phone1"]
    if "email" in changed:
        lead["email"] = info["email"]
    if "grossSales" in changed:
        lead["value"] = _rupees(info["grossSales"])


# Client Information field -> the paid-client record's copy of it (src/services/serviceTenure.js buildPaidClient)
PAID_FIELDS = {"clientPrefix": "clientPrefix", "clientName": "clientName", "firmName": "firmName", "phone1": "phone",
               "email": "email", "panNumber": "panNumber", "clientState": "clientState", "paymentDate": "paymentDate",
               "grossSales": "grossSales"}


def _audit(doc: dict, entry: dict) -> None:
    doc[EDITS_FIELD] = [*(doc.get(EDITS_FIELD) or []), entry][-MAX_EDITS_KEPT:]


@router.post("/unlock")
def unlock_editing(req: ClientUnlock, current_user: dict = Depends(require_access)):
    """Checks the password before the edit form opens; the save checks it again."""
    _check_password(current_user, req.password)
    return {"unlocked": True}


@router.put("/details")
def edit_details(req: ClientEdit, current_user: dict = Depends(require_access)):
    _check_password(current_user, req.password)
    if not isinstance(req.changes, dict) or not req.changes:
        raise HTTPException(status_code=400, detail="Nothing to save.")
    unknown = [f for f in req.changes if f not in EDITABLE]
    if unknown:
        raise HTTPException(status_code=400, detail=f"These fields cannot be edited here: {', '.join(unknown)}.")

    now = datetime.now(timezone.utc).isoformat()
    who = current_user.get("name") or ""
    gone = HTTPException(status_code=404, detail="That submission is no longer on file. Search for the client again.")
    with store.transaction():
        sale = store.get("sales", req.saleId) if req.saleId else None
        if req.saleId and not sale:
            raise gone
        lead_id = (sale or {}).get("leadId") or (None if sale else req.leadId)
        lead = store.get("leads", lead_id) if lead_id else None
        if not sale and not (lead and isinstance(lead.get("clientInfo"), dict) and lead["clientInfo"]):
            raise gone
        if sale:
            info = dict(sale["fullClientInfo"]) if isinstance(sale.get("fullClientInfo"), dict) else {}
            # Older sales keep some fields only at the top level
            for field in EDITABLE:
                if field not in info and field in sale:
                    info[field] = sale[field]
        else:
            info = dict(lead["clientInfo"])

        diff = {}
        for field, raw in req.changes.items():
            value = _normalise(field, raw, info)
            if _comparable(field, value) != _comparable(field, info.get(field)):
                diff[field] = {"from": _audit_value(field, info.get(field)), "to": _audit_value(field, value)}
                info[field] = value
        if not diff:
            raise HTTPException(status_code=400, detail="Nothing was changed.")
        changed = set(diff)
        entry = {"at": now, "by": who, "byId": current_user["id"], "changes": diff}

        if sale:
            sale["fullClientInfo"] = info
            _mirror_sale(sale, info, changed)
            _audit(sale, entry)
            store.put("sales", sale["id"], sale)
            # The paid-client record built from this sale keeps its own copy of who the client is
            if changed & set(PAID_FIELDS):
                for paid in [p for p in store.containing("paidClients", sale["id"]) if p.get("saleId") == sale["id"]]:
                    for field in changed & set(PAID_FIELDS):
                        paid[PAID_FIELDS[field]] = info[field]
                    store.put("paidClients", paid["id"], paid)
        # The lead's Client Information follows its latest submission only
        later = sale and lead and any(s.get("id") != sale["id"] and _sale_day(s) > _sale_day(sale)
                                      for s in store.containing("sales", lead["id"]) if s.get("leadId") == lead["id"])
        if lead and isinstance(lead.get("clientInfo"), dict) and not later:
            _mirror_lead(lead, info, changed)
            if not sale:
                _audit(lead, entry)
            lead["history"] = [*(lead.get("history") or []), {
                "date": datetime.now(IST).strftime("%Y-%m-%d"),
                "text": f"Client details edited in Client MASTER by {who or 'a user'}: "
                        f"{', '.join(LABELS[f] for f in sorted(changed))}."}]
            store.put("leads", lead["id"], lead)
    return {"saved": sorted(changed), "at": now, "by": who}


# ==========================================
# Invoices
# ==========================================
def _attachment(name: str) -> dict:
    # ASCII fallback plus the UTF-8 name (RFC 6266), so a renamed file with any characters still downloads
    ascii_name = name.encode("ascii", "replace").decode("ascii").replace("?", "_")
    return {"Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"}


@router.get("/invoices/{review_id}/pdf")
def download_invoice(review_id: str, current_user: dict = Depends(require_access)):
    ensure_can_download(current_user)
    review = store.get(REVIEWS, review_id) if re.fullmatch(r"[0-9a-f]{64}", review_id or "") else None
    if not review or review.get("status") != "approved" or not review.get("invoiceNumber"):
        raise HTTPException(status_code=404, detail="Invoice not found.")
    saved = store.get(INVOICE_PDFS, review_id)
    if saved and saved.get("data"):
        pdf = base64.b64decode(saved["data"])
    else:
        # Emailed before copies were kept: rebuild it from the same details, number and date
        issued = datetime.fromisoformat(review.get("decidedAt") or datetime.now(timezone.utc).isoformat())
        pdf = invoice.build_pdf(review.get("details") or {}, review["invoiceNumber"], issued)
    name = review.get("invoiceFile") or f"Invoice {review['invoiceNumber'].replace('/', '-')}.pdf"
    return Response(content=pdf, media_type="application/pdf", headers=_attachment(_safe_name(name)))


# ==========================================
# Grievances
# ==========================================
def _safe_name(name: str) -> str:
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", " ".join(str(name or "").split())).strip(" .")
    return name[:MAX_NAME_CHARS]


def _extension(name: str) -> str:
    match = re.search(r"\.[A-Za-z0-9]{1,8}$", name or "")
    return match.group(0) if match else ""


def _client_key(key: str) -> str:
    """A key returned by the search ('PAN:...' / 'MOBILE:...') of a client that is on file."""
    key = (key or "").strip().upper()
    match = KEY_RE.fullmatch(key)
    if not match:
        raise HTTPException(status_code=400, detail="Search for the client first.")
    kind, value = (match.group(1), match.group(2)) if match.group(1) else (match.group(3), match.group(4))
    if not find_client(kind, value):
        raise HTTPException(status_code=404, detail="That client is no longer on file.")
    return key


def _today() -> str:
    return datetime.now(IST).strftime("%Y-%m-%d")


def _view(meta: dict) -> dict:
    return {k: meta.get(k) for k in ("id", "fileName", "contentType", "size", "uploadedAt", "uploadDate",
                                     "uploadedBy", "renamedBy", "renamedAt")}


def _for_client(key: str) -> list:
    return [g for g in store.containing(GRIEVANCES, key) if g.get("clientKey") == key]


class GrievanceUpload(BaseModel):
    clientKey: str
    fileName: str
    contentType: Optional[str] = ""
    dataBase64: str


class GrievanceRename(BaseModel):
    fileName: str


@router.get("/grievances")
def list_grievances(clientKey: str = Query(..., max_length=30), dateFrom: str = Query("", alias="from", max_length=10),
                    dateTo: str = Query("", alias="to", max_length=10), current_user: dict = Depends(require_access)):
    key = _client_key(clientKey)
    for value in (dateFrom, dateTo):
        if value and not DATE_RE.fullmatch(value):
            raise HTTPException(status_code=400, detail="Dates must be YYYY-MM-DD.")
    if dateFrom and dateTo and dateFrom > dateTo:
        raise HTTPException(status_code=400, detail="The From date is after the To date.")
    files = _for_client(key)
    today = _today()
    shown = [g for g in files if (not dateFrom or g["uploadDate"] >= dateFrom) and (not dateTo or g["uploadDate"] <= dateTo)]
    shown.sort(key=lambda g: g["uploadedAt"], reverse=True)
    return {"files": [_view(g) for g in shown], "total": len(files),
            "uploadedToday": sum(1 for g in files if g["uploadDate"] == today),
            "maxPerDay": MAX_FILES_PER_DAY, "maxFileBytes": MAX_FILE_BYTES, "today": today}


@router.post("/grievances")
def upload_grievance(req: GrievanceUpload, current_user: dict = Depends(require_access)):
    key = _client_key(req.clientKey)
    name = _safe_name(req.fileName)
    if not name:
        raise HTTPException(status_code=400, detail="The file needs a name.")
    raw = (req.dataBase64 or "").strip()
    if len(raw) > (MAX_FILE_BYTES * 4) // 3 + 8:
        raise HTTPException(status_code=413, detail=f"Each file can be at most {MAX_FILE_BYTES // (1024 * 1024)} MB.")
    try:
        content = base64.b64decode(raw, validate=True)
    except ValueError:
        raise HTTPException(status_code=400, detail="The file could not be read (invalid base64).")
    if not content:
        raise HTTPException(status_code=400, detail="The file is empty.")
    if len(content) > MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail=f"Each file can be at most {MAX_FILE_BYTES // (1024 * 1024)} MB.")

    now = datetime.now(timezone.utc)
    today = now.astimezone(IST).strftime("%Y-%m-%d")
    file_id = f"grv-{secrets.token_hex(12)}"
    meta = {"id": file_id, "clientKey": key, "fileName": name, "contentType": (req.contentType or "")[:100],
            "size": len(content), "uploadedAt": now.isoformat(), "uploadDate": today,
            "uploadedBy": current_user.get("name") or "", "uploadedById": current_user["id"]}
    # Counted and written in one transaction (it holds the write lock), so two uploads at once cannot both be the 10th
    with store.transaction():
        if sum(1 for g in _for_client(key) if g["uploadDate"] == today) >= MAX_FILES_PER_DAY:
            raise HTTPException(status_code=429, detail=f"{MAX_FILES_PER_DAY} grievance files have already been uploaded for this client today. Upload more tomorrow.")
        store.put(GRIEVANCE_FILES, file_id, {"id": file_id, "data": base64.b64encode(content).decode("ascii")})
        store.put(GRIEVANCES, file_id, meta)
    return _view(meta)


def _grievance_or_404(file_id: str) -> dict:
    meta = store.get(GRIEVANCES, file_id) if re.fullmatch(r"grv-[0-9a-f]{24}", file_id or "") else None
    if not meta:
        raise HTTPException(status_code=404, detail="Grievance file not found.")
    return meta


@router.patch("/grievances/{file_id}")
def rename_grievance(file_id: str, req: GrievanceRename, current_user: dict = Depends(require_access)):
    with store.transaction():
        meta = _grievance_or_404(file_id)
        name = _safe_name(req.fileName)
        if not name:
            raise HTTPException(status_code=400, detail="Enter a file name.")
        ext = _extension(meta["fileName"])
        if ext and _extension(name).lower() != ext.lower():
            name = _safe_name(name + ext)  # keep the file type, so it still opens after download
        meta.update(fileName=name, renamedBy=current_user.get("name") or "", renamedAt=datetime.now(timezone.utc).isoformat())
        store.put(GRIEVANCES, file_id, meta)
    return _view(meta)


@router.get("/grievances/{file_id}/file")
def download_grievance(file_id: str, current_user: dict = Depends(require_access)):
    meta = _grievance_or_404(file_id)
    stored = store.get(GRIEVANCE_FILES, file_id) or {}
    if not stored.get("data"):
        raise HTTPException(status_code=500, detail=f"The contents of {meta['fileName']} are missing.")
    return Response(content=base64.b64decode(stored["data"]), media_type=meta.get("contentType") or "application/octet-stream",
                    headers=_attachment(meta["fileName"]))


# ==========================================
# Daily Operations
# ==========================================
# Up to 10 files per client per day (documents, call recordings, WhatsApp backups, anything else).
# A download is a ZIP with one folder named after the client's PAN (mobile number if no PAN), the files inside.
DAILY_OPS = "clientDailyOps"           # file details; server-only (not in sync.POLICIES)
DAILY_OPS_FILES = "clientDailyOpsFiles"  # file contents, apart so listing never loads them
DAILY_OPS_MAX_FILE_BYTES = 15 * 1024 * 1024   # base64 of 15 MB stays under nginx's 25 MB request limit
DAILY_OPS_MAX_ZIP_BYTES = 150 * 1024 * 1024   # one download at most; narrow the dates for more
DAILY_OPS_CATEGORIES = ("Document", "Call Recording", "WhatsApp Backup", "Other")
_RECORDING_EXT = {".mp3", ".wav", ".m4a", ".aac", ".amr", ".ogg", ".opus", ".3gp", ".wma", ".flac"}
_WHATSAPP_EXT = {".crypt12", ".crypt14", ".crypt15", ".db"}
_DOCUMENT_EXT = {".pdf", ".doc", ".docx", ".xls", ".xlsx", ".csv", ".txt", ".png", ".jpg", ".jpeg", ".ppt", ".pptx", ".rtf", ".odt"}


def daily_ops_category(file_name: str, chosen: str = "") -> str:
    """The category picked by the user, else one guessed from the file name."""
    if chosen in DAILY_OPS_CATEGORIES:
        return chosen
    name = (file_name or "").lower()
    ext = _extension(name).lower()
    if ext in _RECORDING_EXT:
        return "Call Recording"
    if "whatsapp" in name or "msgstore" in name or ext in _WHATSAPP_EXT:
        return "WhatsApp Backup"
    if ext in _DOCUMENT_EXT:
        return "Document"
    return "Other"


def _folder_name(key: str) -> str:
    """'PAN:ABCDE1234F' -> 'ABCDE1234F'; a client without a PAN gets their mobile number."""
    return key.split(":", 1)[1]


def _ops_view(meta: dict) -> dict:
    return {k: meta.get(k) for k in ("id", "fileName", "category", "contentType", "size", "uploadedAt", "uploadDate",
                                     "uploadedBy", "renamedBy", "renamedAt")}


def _ops_for_client(key: str) -> list:
    return [g for g in store.containing(DAILY_OPS, key) if g.get("clientKey") == key]


def _check_range(date_from: str, date_to: str) -> None:
    for value in (date_from, date_to):
        if value and not DATE_RE.fullmatch(value):
            raise HTTPException(status_code=400, detail="Dates must be YYYY-MM-DD.")
    if date_from and date_to and date_from > date_to:
        raise HTTPException(status_code=400, detail="The From date is after the To date.")


def _in_range(files: list, date_from: str, date_to: str) -> list:
    return [g for g in files if (not date_from or g["uploadDate"] >= date_from) and (not date_to or g["uploadDate"] <= date_to)]


class DailyOpsUpload(BaseModel):
    clientKey: str
    fileName: str
    category: Optional[str] = ""
    contentType: Optional[str] = ""
    dataBase64: str


@router.get("/daily-ops")
def list_daily_ops(clientKey: str = Query(..., max_length=30), dateFrom: str = Query("", alias="from", max_length=10),
                   dateTo: str = Query("", alias="to", max_length=10), current_user: dict = Depends(require_access)):
    key = _client_key(clientKey)
    _check_range(dateFrom, dateTo)
    files = _ops_for_client(key)
    today = _today()
    shown = sorted(_in_range(files, dateFrom, dateTo), key=lambda g: g["uploadedAt"], reverse=True)
    return {"files": [_ops_view(g) for g in shown], "total": len(files),
            "uploadedToday": sum(1 for g in files if g["uploadDate"] == today),
            "maxPerDay": MAX_FILES_PER_DAY, "maxFileBytes": DAILY_OPS_MAX_FILE_BYTES, "today": today,
            "folder": _folder_name(key), "categories": list(DAILY_OPS_CATEGORIES)}


@router.post("/daily-ops")
def upload_daily_ops(req: DailyOpsUpload, current_user: dict = Depends(require_access)):
    key = _client_key(req.clientKey)
    name = _safe_name(req.fileName)
    if not name:
        raise HTTPException(status_code=400, detail="The file needs a name.")
    limit_mb = DAILY_OPS_MAX_FILE_BYTES // (1024 * 1024)
    raw = (req.dataBase64 or "").strip()
    if len(raw) > (DAILY_OPS_MAX_FILE_BYTES * 4) // 3 + 8:
        raise HTTPException(status_code=413, detail=f"Each file can be at most {limit_mb} MB.")
    try:
        content = base64.b64decode(raw, validate=True)
    except ValueError:
        raise HTTPException(status_code=400, detail="The file could not be read (invalid base64).")
    if not content:
        raise HTTPException(status_code=400, detail="The file is empty.")
    if len(content) > DAILY_OPS_MAX_FILE_BYTES:
        raise HTTPException(status_code=413, detail=f"Each file can be at most {limit_mb} MB.")

    now = datetime.now(timezone.utc)
    today = now.astimezone(IST).strftime("%Y-%m-%d")
    file_id = f"dop-{secrets.token_hex(12)}"
    meta = {"id": file_id, "clientKey": key, "fileName": name, "category": daily_ops_category(name, req.category or ""),
            "contentType": (req.contentType or "")[:100], "size": len(content), "uploadedAt": now.isoformat(),
            "uploadDate": today, "uploadedBy": current_user.get("name") or "", "uploadedById": current_user["id"]}
    # Counted and written in one transaction (it holds the write lock), so two uploads at once cannot both be the 10th
    with store.transaction():
        if sum(1 for g in _ops_for_client(key) if g["uploadDate"] == today) >= MAX_FILES_PER_DAY:
            raise HTTPException(status_code=429, detail=f"{MAX_FILES_PER_DAY} Daily Operations files have already been uploaded for this client today. Upload more tomorrow.")
        store.put(DAILY_OPS_FILES, file_id, {"id": file_id, "data": base64.b64encode(content).decode("ascii")})
        store.put(DAILY_OPS, file_id, meta)
    return _ops_view(meta)


def _ops_or_404(file_id: str) -> dict:
    meta = store.get(DAILY_OPS, file_id) if re.fullmatch(r"dop-[0-9a-f]{24}", file_id or "") else None
    if not meta:
        raise HTTPException(status_code=404, detail="Daily Operations file not found.")
    return meta


class DailyOpsRename(BaseModel):
    fileName: Optional[str] = None
    category: Optional[str] = None


@router.patch("/daily-ops/{file_id}")
def rename_daily_ops(file_id: str, req: DailyOpsRename, current_user: dict = Depends(require_access)):
    with store.transaction():
        meta = _ops_or_404(file_id)
        if req.fileName is not None:
            name = _safe_name(req.fileName)
            if not name:
                raise HTTPException(status_code=400, detail="Enter a file name.")
            ext = _extension(meta["fileName"])
            if ext and _extension(name).lower() != ext.lower():
                name = _safe_name(name + ext)  # keep the file type, so it still opens after download
            meta["fileName"] = name
        if req.category is not None:
            if req.category not in DAILY_OPS_CATEGORIES:
                raise HTTPException(status_code=400, detail=f"Category must be one of: {', '.join(DAILY_OPS_CATEGORIES)}.")
            meta["category"] = req.category
        meta.update(renamedBy=current_user.get("name") or "", renamedAt=datetime.now(timezone.utc).isoformat())
        store.put(DAILY_OPS, file_id, meta)
    return _ops_view(meta)


def _zip_in_folder(folder: str, metas: list) -> bytes:
    """A ZIP holding one folder named after the client; same-named files get ' (2)', ' (3)' added."""
    buf = io.BytesIO()
    used = set()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for meta in metas:
            stored = store.get(DAILY_OPS_FILES, meta["id"]) or {}
            if not stored.get("data"):
                continue
            base, ext = meta["fileName"][: len(meta["fileName"]) - len(_extension(meta["fileName"]))], _extension(meta["fileName"])
            name, n = meta["fileName"], 1
            while name.lower() in used:
                n += 1
                name = f"{base} ({n}){ext}"
            used.add(name.lower())
            zf.writestr(f"{folder}/{name}", base64.b64decode(stored["data"]))
    return buf.getvalue()


@router.get("/daily-ops/{file_id}/file")
def download_daily_ops(file_id: str, current_user: dict = Depends(require_access)):
    """One file, inside the client's PAN folder."""
    ensure_can_download(current_user)
    meta = _ops_or_404(file_id)
    if not (store.get(DAILY_OPS_FILES, file_id) or {}).get("data"):
        raise HTTPException(status_code=500, detail=f"The contents of {meta['fileName']} are missing.")
    folder = _folder_name(meta["clientKey"])
    stem = meta["fileName"][: len(meta["fileName"]) - len(_extension(meta["fileName"]))] or "file"
    return Response(content=_zip_in_folder(folder, [meta]), media_type="application/zip",
                    headers=_attachment(_safe_name(f"{folder} - {stem}.zip")))


@router.get("/daily-ops-zip")
def download_daily_ops_zip(clientKey: str = Query(..., max_length=30), dateFrom: str = Query("", alias="from", max_length=10),
                           dateTo: str = Query("", alias="to", max_length=10), current_user: dict = Depends(require_access)):
    """Every file of the client uploaded in the dates (all of them without dates), in the client's PAN folder."""
    ensure_can_download(current_user)
    key = _client_key(clientKey)
    _check_range(dateFrom, dateTo)
    metas = sorted(_in_range(_ops_for_client(key), dateFrom, dateTo), key=lambda g: g["uploadedAt"])
    if not metas:
        raise HTTPException(status_code=404, detail="No Daily Operations files in these dates.")
    if sum(int(m.get("size") or 0) for m in metas) > DAILY_OPS_MAX_ZIP_BYTES:
        raise HTTPException(status_code=413, detail=f"These files are over {DAILY_OPS_MAX_ZIP_BYTES // (1024 * 1024)} MB together. Pick fewer dates and download in parts.")
    folder = _folder_name(key)
    span = f" {dateFrom or 'start'} to {dateTo or _today()}" if dateFrom or dateTo else ""
    return Response(content=_zip_in_folder(folder, metas), media_type="application/zip",
                    headers=_attachment(_safe_name(f"{folder}{span}.zip")))
