"""One-time New Client submission and the locks that follow it (Client Information page, Post-Call Action, e-Sign).

  * A New Client's information is sent for review once. While that review is pending the lead's Client
    Information page is locked (New and Old Client alike, so nothing replaces the pending submission).
  * Approved (by the Telegram review group, or the Super Admin when the group is off): the New Client form
    stays locked for good, until the client's paid service has run its tenure.
  * Rejected: the Telegram group (or Super Admin) rejection sets the lead to "Rejected by Super Admin" and
    unlocks the page so the user can correct it and send it again.
  * A client with a running service in the Paid block (same PAN) cannot be sent as a New Client or e-Signed
    again until that service's tenure ends; then the lead becomes a New Lead again (service_expiry.py).
  * While a lead is "Under Review by Super Admin" only a Super Admin may change its disposition (Post-Call
    Action), until the client e-Signs.

src/lib/clientInfoLock.js mirrors these rules for the screens; the server enforces them on every write.
"""
from datetime import datetime, timedelta, timezone
from typing import Optional

try:
    from backend import store
except ImportError:
    import store

IST = timezone(timedelta(hours=5, minutes=30))
OLD_CLIENT = "Old Client"
NEW_LEAD = "New Lead"
UNDER_REVIEW = "Under Review by Super Admin"
REJECTED_DISPOSITION = "Rejected by Super Admin"
PAID_DISPOSITION = "Paid / Converted"
# Statuses of a New Client submission still waiting for its review
REVIEW_PENDING = {"Awaiting Telegram Approval", "Pending Super Admin Review", "Pending Super Admin Approval"}
PAID_EXPIRED = "Service Expired"
# What a non-Super Admin may move an "Under Review by Super Admin" lead to: the pipeline's own steps
UNDER_REVIEW_NEXT = {UNDER_REVIEW, REJECTED_DISPOSITION, PAID_DISPOSITION, "Ready for E-Sign"}

LOCKED_REVIEW = ("This client's information has already been sent for review. It can be changed only if the "
                 "review rejects it.")
LOCKED_APPROVED = ("This client's information was approved, so it cannot be sent again as a New Client. "
                   "Use Old Client for a renewal.")
LOCKED_POST_CALL = "This lead is under review by the Super Admin. Its disposition can change only after the client e-Signs."


def _day(key) -> str:
    try:
        return datetime.strptime(str(key)[:10], "%Y-%m-%d").strftime("%d %b %Y")
    except ValueError:
        return "its tenure ends"


def today_ist() -> str:
    return datetime.now(IST).date().isoformat()


def _pan(value) -> str:
    return str(value or "").replace(" ", "").upper()


def pan_of(doc: dict) -> str:
    for src in (doc, doc.get("fullClientInfo"), doc.get("clientInfo")):
        if isinstance(src, dict) and _pan(src.get("panNumber")):
            return _pan(src.get("panNumber"))
    return ""


def is_rejected(sale: dict) -> bool:
    text = f"{sale.get('status') or ''} {sale.get('stage') or ''}".lower()
    return "reject" in text or "declin" in text


def is_new_client(sale: dict) -> bool:
    return (sale.get("clientType") or (sale.get("fullClientInfo") or {}).get("clientType")) != OLD_CLIENT


def is_signed(sale: dict) -> bool:
    return sale.get("eSignStatus") == "Completed" or sale.get("status") == "E-Signed & Converted"


def tenure_over(paid: dict, today: str) -> bool:
    end = str(paid.get("serviceEndDate") or "")
    return paid.get("status") == PAID_EXPIRED or (bool(end) and today >= end)


def running_service(pan: str, sale_ids=(), today: Optional[str] = None) -> Optional[dict]:
    """The client's paid service still inside its tenure (same PAN, or one of `sale_ids`), latest end first."""
    today = today or today_ist()
    found = {}
    if pan:
        for p in store.find_by_key("paidClients", "pan", pan):
            if pan_of(p) == pan:
                found[p.get("id")] = p
    for sale_id in sale_ids:
        for p in store.containing("paidClients", sale_id):
            if p.get("saleId") == sale_id:
                found[p.get("id")] = p
    live = [p for p in found.values() if not tenure_over(p, today)]
    return max(live, key=lambda p: str(p.get("serviceEndDate") or ""), default=None)


def lead_sales(lead_id: str) -> list:
    return [s for s in store.containing("sales", lead_id) if s.get("leadId") == lead_id] if lead_id else []


def new_client_lock(lead_id: str, pan: str = "", today: Optional[str] = None, exclude: Optional[str] = None) -> dict:
    """{"kind": None | "review" | "approved" | "paid", "message": str} for the lead's Client Information page.
    "review" locks the whole page; "approved" and "paid" lock only the New Client type."""
    today = today or today_ist()
    sales = [s for s in lead_sales(lead_id) if s.get("id") != exclude]
    new = [s for s in sales if is_new_client(s) and not is_rejected(s)]
    if any(s.get("status") in REVIEW_PENDING for s in new):
        return {"kind": "review", "message": LOCKED_REVIEW}
    pans = {pan} | {pan_of(s) for s in sales}
    pans.discard("")
    for p in sorted(pans):
        service = running_service(p, [s.get("id") for s in sales if s.get("id")], today)
        if service:
            return {"kind": "paid", "until": service.get("serviceEndDate") or "",
                    "message": f"This client already has an active service in the Paid block (until "
                               f"{_day(service.get('serviceEndDate'))}). The New Client form and e-Sign "
                               f"stay disabled until the tenure ends. Use Old Client for a renewal."}
    # Approved but not e-signed yet: the New Client form stays locked (once signed, the Paid block decides)
    if any(not is_signed(s) for s in new):
        return {"kind": "approved", "message": LOCKED_APPROVED}
    return {"kind": None, "message": ""}


def submission_error(sale: dict) -> Optional[str]:
    """Why a non-Super Admin may not create this sale (None when it is allowed)."""
    lock = new_client_lock(sale.get("leadId") or "", pan_of(sale), exclude=sale.get("id"))
    if lock["kind"] == "review":
        return lock["message"]
    if lock["kind"] and is_new_client(sale):
        return lock["message"]
    return None


def esign_error(sale: dict) -> Optional[str]:
    """e-Sign is disabled while the client already has a running service in the Paid block."""
    other = [s.get("id") for s in lead_sales(sale.get("leadId") or "") if s.get("id") and s.get("id") != sale.get("id")]
    service = running_service(pan_of(sale), other)
    if service and service.get("saleId") != sale.get("id"):
        return (f"e-Sign is disabled: this client is already in the Paid block with an active service until "
                f"{_day(service.get('serviceEndDate'))}.")
    return None


def lead_disposition_error(user: dict, old: Optional[dict], new: Optional[dict]) -> Optional[str]:
    """Post-Call Action lock: only a Super Admin moves a lead off "Under Review by Super Admin" (other than the
    pipeline's own next steps)."""
    if user.get("role") == "Super Admin" or not old or not new:
        return None
    if old.get("disposition") == UNDER_REVIEW and new.get("disposition") not in UNDER_REVIEW_NEXT:
        return LOCKED_POST_CALL
    return None


def set_lead_disposition(lead_id: str, disposition: str, note: str) -> Optional[dict]:
    """Server-side disposition change with a history line (Telegram decisions, tenure expiry)."""
    if not lead_id:
        return None
    lead = store.get("leads", lead_id)
    if not lead or lead.get("disposition") == disposition:
        return lead
    lead = {**lead, "disposition": disposition, "dispositionScheduledAt": None,
            "history": [*(lead.get("history") or []), {"date": today_ist(), "text": note}]}
    store.put("leads", lead_id, lead)
    return lead


def on_service_expired(paid: dict, today: Optional[str] = None) -> Optional[dict]:
    """The paid service's tenure ended: its lead is a New Lead again, unless the client has another running service."""
    today = today or today_ist()
    sale = store.get("sales", paid.get("saleId")) if paid.get("saleId") else None
    lead_id = paid.get("leadId") or (sale or {}).get("leadId")
    if not lead_id or running_service(pan_of(paid) or pan_of(sale or {}), [], today):
        return None
    lead = store.get("leads", lead_id)
    if not lead or lead.get("disposition") == NEW_LEAD:
        return None
    return set_lead_disposition(lead_id, NEW_LEAD,
                                f"Service tenure ended {paid.get('serviceEndDate') or ''}: the lead is a New Lead again.".replace("  ", " "))
