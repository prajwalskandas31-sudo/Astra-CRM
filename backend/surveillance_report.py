"""Compliance > Surveillance Reports: every client who has completed payment, with Yes / No for each step.

A client is listed once they have a Paid record (the Paid block: payment confirmed and e-signed). The From / To
dates filter on the day the client completed the e-sign. Each row comes from the same per-client status the
Client MASTER shows (backend/client_master.py), so the two never disagree:

  MITC            Yes when the e-KYC / MITC e-sign is completed
  KRA             Yes when a KRA record was fetched for the client
  Welcome Kit     Yes when the Welcome Kit email was sent
  Service Enable  Yes when the client's service was switched on (trading segments ticked in the Telegram Control
                  Block, now or before it expired)
  Service Disable Yes when the service has been switched off (expired / disabled, no segment active any more)

Who may use it is the "surveillance-reports" feature in the Feature Access Block (Super Admin and Admin by
default), checked on every request.
"""
import re
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

try:
    from backend import store, client_master
    from backend.auth import get_current_user, granted_features
except ImportError:
    import store
    import client_master
    from auth import get_current_user, granted_features

FEATURE_ID = "surveillance-reports"
DEFAULT_ROLES = ("Super Admin", "Admin")  # kept in step with CRM_FEATURES in CRMContext.jsx
IST = timezone(timedelta(hours=5, minutes=30))
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")

router = APIRouter(prefix="/api/surveillance-reports", tags=["surveillance-reports"])


def _allowed(user: dict) -> bool:
    """Same rule as hasPermission() in CRMContext.jsx: the role's Feature Access switch first, then its default."""
    perms = granted_features(user)
    if isinstance(perms, dict) and isinstance(perms.get(FEATURE_ID), bool):
        return perms[FEATURE_ID]
    return user.get("role") in DEFAULT_ROLES


def require_access(current_user: dict = Depends(get_current_user)) -> dict:
    if not _allowed(current_user):
        raise HTTPException(status_code=403, detail="You do not have access to Surveillance Reports.")
    return current_user


def _esign_day(client: dict) -> str:
    """The day the client completed the e-sign (YYYY-MM-DD), or ''."""
    day = ((client.get("status") or {}).get("ekyc") or {}).get("signedAt") or ""
    if day:
        return day
    for p in client.get("paid") or []:
        day = client_master._iso_day(p.get("eSignedAt"))
        if day:
            return day
    for s in client.get("leegality") or []:
        day = client_master._iso_day(s.get("signedAt"))
        if day:
            return day
    return ""


def row_for(client: dict) -> dict:
    status = client.get("status") or {}
    paid = client.get("paid") or []
    info = client.get("client") or {}
    service = status.get("service") or {}
    expired = status.get("expired") or {}
    ever_enabled = bool(service.get("enabled")) or any(p.get("segments") for p in paid) or bool(client.get("_segmentsBefore"))
    latest = max(paid, key=lambda p: str(p.get("serviceStartDate") or ""), default={})
    return {
        "clientKey": client.get("clientKey"),
        "clientName": info.get("clientName") or info.get("firmName") or "",
        "pan": info.get("panNumber") or "",
        "phone": info.get("phone1") or info.get("phone") or "",
        "email": info.get("email") or "",
        "serviceName": latest.get("serviceName") or info.get("serviceName") or "",
        "serviceTenure": latest.get("serviceTenure") or info.get("serviceTenure") or "",
        "eSignedOn": _esign_day(client),
        "mitc": bool((status.get("ekyc") or {}).get("completed")),
        "kra": bool((status.get("kra") or {}).get("completed")),
        "welcomeKit": bool((status.get("welcomeKit") or {}).get("sent")),
        "serviceEnable": ever_enabled,
        "serviceDisable": bool(paid) and not service.get("enabled") and bool(expired.get("expired") or client.get("_disabled")),
    }


def report(date_from: str = "", date_to: str = "") -> list:
    today = datetime.now(IST).date().isoformat()
    # Segments a client had before expiry (cleared on expiry) and whether the Telegram block disabled them;
    # export_all() keeps only the current segments, so read them from the Paid records here
    before, disabled = {}, set()
    for p in store.all("paidClients"):
        pan = client_master._pan(next((i.get("panNumber") for i in client_master._infos(p) if i.get("panNumber")), ""))
        if pan:
            if p.get("segmentsBeforeExpiry"):
                before.setdefault(f"PAN:{pan}", []).extend(p["segmentsBeforeExpiry"])
            if p.get("telegramDisabledAt") or p.get("status") == "Service Expired":
                disabled.add(f"PAN:{pan}")
    rows = []
    for c in client_master.export_all(today):
        if not c.get("paid"):
            continue   # only clients who have completed payment
        c["_segmentsBefore"] = before.get(c.get("clientKey"), [])
        c["_disabled"] = c.get("clientKey") in disabled
        row = row_for(c)
        day = row["eSignedOn"]
        if (date_from or date_to) and (not day or (date_from and day < date_from) or (date_to and day > date_to)):
            continue
        rows.append(row)
    rows.sort(key=lambda r: (r["eSignedOn"] or "", r["clientName"].lower()), reverse=True)
    return rows


@router.get("")
def surveillance_report(dateFrom: str = Query("", alias="from", max_length=10), dateTo: str = Query("", alias="to", max_length=10),
                        current_user: dict = Depends(require_access)):
    for value in (dateFrom, dateTo):
        if value and not DATE_RE.fullmatch(value):
            raise HTTPException(status_code=400, detail="Dates must be YYYY-MM-DD.")
    if dateFrom and dateTo and dateFrom > dateTo:
        raise HTTPException(status_code=400, detail="The From date is after the To date.")
    rows = report(dateFrom, dateTo)
    totals = {k: sum(1 for r in rows if r[k]) for k in ("mitc", "kra", "welcomeKit", "serviceEnable", "serviceDisable")}
    return {"rows": rows, "total": len(rows), "yes": totals, "from": dateFrom, "to": dateTo,
            "generatedAt": datetime.now(IST).isoformat()}
