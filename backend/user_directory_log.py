"""User Directory Reports: every change made in the User Directory, field by field, with its Old Value and
New Value, who made it and when.

Written by the /api/users endpoints in main.py (add, edit, activate / deactivate, password reset, documents,
delete); read by the "Reports" view of the User Directory (Super Admin and Admin only). Passwords are never
stored: a reset shows as "Password changed". Aadhaar numbers keep only their last four digits.
"""
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query

try:
    from backend import store
    from backend.auth import get_current_user, is_admin, is_dev_owner, present_role
except ImportError:
    import store
    from auth import get_current_user, is_admin, is_dev_owner, present_role

COLLECTION = "userDirectoryLog"  # server-only (not in sync.POLICIES)
IST = timezone(timedelta(hours=5, minutes=30))
MAX_VALUE_CHARS = 500
MAX_RETURNED = 5000

# Field -> label, in the order the Add / Edit User form shows them. Fields not listed are not reported.
LABELS = {
    "name": "Name", "employeeId": "Employee ID", "role": "Role", "email": "Email", "mobile": "Mobile",
    "officeNumber": "Office Number", "officialEmail": "Official Email", "reportingTo": "Reporting To",
    "branchId": "Branch", "status": "Status", "expiryDate": "Expiry Date",
    "dateOfBirth": "Date of Birth", "dateOfJoining": "Date of Joining", "aadhaarNumber": "Aadhaar Number",
    "panNumber": "PAN Number", "uanNumber": "UAN Number", "currentAddress": "Current Address",
    "correspondenceAddress": "Correspondence Address", "education": "Education",
    "bankAccountNumber": "Bank Account Number", "ifscCode": "IFSC Code", "bankNameAndBranch": "Bank Name & Branch",
    "familyReferenceNumber": "Family Reference Number", "referredBy": "Referred By",
    "payType": "Pay Type", "payDetails": "Pay Details", "nism": "NISM Details", "companyAssets": "Company Assets",
    "documents": "Documents",
}
# Shown on the "User added" / "User deleted" entries
SUMMARY_FIELDS = ("name", "employeeId", "role", "email", "mobile", "reportingTo", "branchId", "payType")

PAY_DETAIL_LABELS = {"commissionPercent": "Commission %", "fixedSalary": "Fixed Salary", "targetValue": "Target",
                     "incentivePercent": "Incentive %"}

router = APIRouter(prefix="/api/user-directory-log", tags=["users"])


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _branch_name(branch_id) -> str:
    if not branch_id:
        return ""
    branch = store.get("branches", str(branch_id))
    return (branch or {}).get("name") or str(branch_id)


def _asset_names(ids) -> str:
    if not ids:
        return ""
    names = {doc["id"]: doc.get("name") or doc["id"] for doc in store.all("companyAssets") if isinstance(doc, dict) and doc.get("id")}
    return ", ".join(names.get(i, str(i)) for i in ids)


def display(field: str, value) -> str:
    """A stored value as the report shows it."""
    if value is None:
        return ""
    if field == "branchId":
        return _branch_name(value)
    if field == "aadhaarNumber":
        digits = "".join(ch for ch in str(value) if ch.isdigit())
        return f"XXXX XXXX {digits[-4:]}" if digits else ""
    if field == "payDetails" and isinstance(value, dict):
        return ", ".join(f"{PAY_DETAIL_LABELS.get(k, k)}: {v}" for k, v in value.items() if v not in (None, ""))
    if field == "documents" and isinstance(value, list):
        names = [str(d.get("documentName") or d.get("fileName") or "") for d in value if isinstance(d, dict)]
        return ", ".join(n for n in names if n) or (f"{len(value)} file(s)" if value else "")
    if field == "companyAssets" and isinstance(value, list):
        return _asset_names(value)
    if isinstance(value, dict):
        return ", ".join(f"{k}: {v}" for k, v in value.items() if v not in (None, "", [], {}))
    if isinstance(value, list):
        return ", ".join(str(v) for v in value if v not in (None, ""))
    if isinstance(value, bool):
        return "Yes" if value else "No"
    return str(value)


def _clip(text: str) -> str:
    return text if len(text) <= MAX_VALUE_CHARS else text[: MAX_VALUE_CHARS - 1] + "…"


def diff(before: Optional[dict], after: Optional[dict]) -> list:
    """[{field, label, oldValue, newValue}] for every reported field whose shown value changed."""
    before, after = before or {}, after or {}
    out = []
    for field, label in LABELS.items():
        old, new = display(field, before.get(field)), display(field, after.get(field))
        if old != new:
            out.append({"field": field, "label": label, "oldValue": _clip(old), "newValue": _clip(new)})
    return out


def record(action: str, target: dict, actor: Optional[dict], changes: list) -> Optional[dict]:
    """Save one log entry; an edit that changed nothing reportable is not saved."""
    if not changes:
        return None
    now = _now()
    entry = {
        "id": f"udl-{now.strftime('%Y%m%d%H%M%S%f')}-{secrets.token_hex(3)}",
        "at": now.isoformat(), "date": now.astimezone(IST).strftime("%Y-%m-%d"), "action": action,
        "userId": target.get("id", ""), "userName": target.get("name", ""), "employeeId": target.get("employeeId", ""),
        "byId": (actor or {}).get("id", ""), "byName": (actor or {}).get("name", "") or "System",
        "byRole": (actor or {}).get("role", ""), "changes": changes,
    }
    store.put(COLLECTION, entry["id"], entry)
    return entry


def log_created(user: dict, actor: dict) -> None:
    changes = [{"field": f, "label": LABELS[f], "oldValue": "", "newValue": _clip(display(f, user.get(f)))}
               for f in SUMMARY_FIELDS if display(f, user.get(f))]
    record("User added", user, actor, changes or [{"field": "name", "label": "Name", "oldValue": "", "newValue": user.get("name", "")}])


def log_updated(before: dict, after: dict, actor: dict) -> None:
    record("User edited", after, actor, diff(before, after))


def log_status(before: dict, after: dict, actor: dict) -> None:
    action = "User activated" if after.get("status") == "Active" else "User deactivated"
    record(action, after, actor, diff({"status": before.get("status")}, {"status": after.get("status")}))


def log_password(user: dict, actor: dict) -> None:
    record("Password changed", user, actor,
           [{"field": "password", "label": "Password", "oldValue": "(hidden)", "newValue": "Changed (hidden)"}])


def log_documents(before: dict, after: dict, actor: dict, action: str) -> None:
    record(action, after, actor, diff({"documents": before.get("documents")}, {"documents": after.get("documents")}))


def log_deleted(user: dict, actor: dict, note: str = "") -> None:
    changes = [{"field": f, "label": LABELS[f], "oldValue": _clip(display(f, user.get(f))), "newValue": ""}
               for f in SUMMARY_FIELDS if display(f, user.get(f))]
    if note:
        changes.append({"field": "leads", "label": "Leads", "oldValue": "", "newValue": note})
    record("User deleted", user, actor, changes or [{"field": "name", "label": "Name", "oldValue": user.get("name", ""), "newValue": ""}])


def require_admin(current_user: dict = Depends(get_current_user)) -> dict:
    if not is_admin(current_user):
        raise HTTPException(status_code=403, detail="Only Super Admin and Admin users can see the User Directory Reports.")
    return current_user


@router.get("")
def list_log(dateFrom: str = Query("", alias="from", max_length=10), dateTo: str = Query("", alias="to", max_length=10),
             userId: str = Query("", max_length=60), current_user: dict = Depends(require_admin)):
    for value in (dateFrom, dateTo):
        if value:
            try:
                datetime.strptime(value, "%Y-%m-%d")
            except ValueError:
                raise HTTPException(status_code=400, detail="Dates must be YYYY-MM-DD.")
    if dateFrom and dateTo and dateFrom > dateTo:
        raise HTTPException(status_code=400, detail="The From date is after the To date.")
    entries = [e for e in store.all(COLLECTION)
               if (not dateFrom or e.get("date", "") >= dateFrom) and (not dateTo or e.get("date", "") <= dateTo)
               and (not userId or e.get("userId") == userId)]
    if not is_dev_owner(current_user):
        # The hidden dev-super-admin: nothing done TO it is listed, and its real role is never shown
        hidden = {u["id"] for u in store.all("users") if is_dev_owner(u)}
        entries = [{**e, "byRole": present_role(e.get("byRole"))} for e in entries if e.get("userId") not in hidden]
    entries.sort(key=lambda e: e.get("at", ""), reverse=True)
    return {"entries": entries[:MAX_RETURNED], "total": len(entries), "truncated": len(entries) > MAX_RETURNED}
