"""User Directory Reports: every change made in the User Directory, field by field, with its Old Value and
New Value, who made it and when.

Written by the /api/users endpoints in main.py (add, edit, activate / deactivate, password reset, documents,
delete); read by the "Reports" view of the User Directory (Super Admin and Admin only). Passwords are never
stored: a reset shows as "Password changed". Aadhaar numbers keep only their last four digits.
"""
import secrets
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response

try:
    from backend import store
    from backend.auth import get_current_user, is_admin, is_dev_owner, present_role, ensure_can_download
except ImportError:
    import store
    from auth import get_current_user, is_admin, is_dev_owner, present_role, ensure_can_download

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
    "companyAssetDeviceIds": "Company Asset Device IDs", "documents": "Documents",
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
    if field == "companyAssetDeviceIds" and isinstance(value, dict):
        names = {doc["id"]: doc.get("name") or doc["id"] for doc in store.all("companyAssets") if isinstance(doc, dict) and doc.get("id")}
        return ", ".join(f"{names.get(k, k)}: {v}" for k, v in value.items() if v)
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


# ==========================================
# PDF: every user's Add User details and their change history
# ==========================================
def _custom_fields(user: dict) -> list:
    """[(label, value)] of the Super Admin's custom user fields that this user has filled."""
    values = user.get("customFieldValues")
    if not isinstance(values, dict) or not values:
        return []
    names = {d.get("id"): d.get("fieldName") or d.get("label") or d.get("id")
             for d in store.all("userCustomFields") if isinstance(d, dict)}
    out = []
    for key, value in values.items():
        shown = display("", value) if isinstance(value, (dict, list)) else str(value or "")
        if shown:
            out.append((str(names.get(key) or key), shown))
    return out


def build_users_pdf(users: list, entries_by_user: dict, generated_by: str) -> bytes:
    from io import BytesIO
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import KeepTogether, PageBreak, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    try:
        from backend.invoice import _fonts, _company
    except ImportError:
        from invoice import _fonts, _company

    regular, bold, _ = _fonts()
    ink, muted, line, band = colors.HexColor("#1f2937"), colors.HexColor("#6b7280"), colors.HexColor("#d1d5db"), colors.HexColor("#eef2ff")
    st = lambda size, font=regular, color=ink, lead=None: ParagraphStyle("s", fontName=font, fontSize=size, leading=lead or size * 1.3, textColor=color)
    title, sub, h2, h3 = st(16, bold), st(8.5, color=muted), st(12.5, bold), st(9.5, bold, colors.HexColor("#4338ca"))
    cell, cell_b, small = st(8.5), st(8.5, bold), st(7.5, color=muted)
    P = lambda text, style=cell: Paragraph(escape(str(text or "")).replace("\n", "<br/>") or "&nbsp;", style)
    width = A4[0] - 28 * mm

    now = _now().astimezone(IST)
    company = _company().get("companyName") or "CRM"
    story = [Paragraph(escape(f"{company}: User Directory Report"), title),
             Paragraph(escape(f"Generated {now.strftime('%d %b %Y, %I:%M %p')} IST by {generated_by} • {len(users)} user(s)"), sub),
             Spacer(1, 6 * mm)]

    def grid(rows, widths, header=None):
        data = ([header] if header else []) + rows
        t = Table(data, colWidths=widths, repeatRows=1 if header else 0)
        style = [("GRID", (0, 0), (-1, -1), 0.4, line), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                 ("LEFTPADDING", (0, 0), (-1, -1), 4), ("RIGHTPADDING", (0, 0), (-1, -1), 4),
                 ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]
        if header:
            style.append(("BACKGROUND", (0, 0), (-1, 0), band))
        t.setStyle(TableStyle(style))
        return t

    for n, user in enumerate(users):
        if n:
            story.append(PageBreak())
        role = present_role(user.get("role"))
        story += [Paragraph(escape(f"{n + 1}. {user.get('name') or user.get('id')}"), h2),
                  Paragraph(escape(" • ".join(x for x in (role, user.get("employeeId"), user.get("status") or "Active") if x)), sub),
                  Spacer(1, 3 * mm), Paragraph("User details (Add User)", h3), Spacer(1, 1.5 * mm)]
        details = [(label, display(field, user.get(field))) for field, label in LABELS.items()]
        details += _custom_fields(user)
        details = [(label, value) for label, value in details if value]
        half = (len(details) + 1) // 2
        left, right = details[:half], details[half:]
        rows = []
        for i in range(half):
            a = left[i]
            b = right[i] if i < len(right) else ("", "")
            rows.append([P(a[0], cell_b), P(a[1]), P(b[0], cell_b), P(b[1])])
        if rows:
            story.append(grid(rows, [width * 0.17, width * 0.33, width * 0.17, width * 0.33]))
        story += [Spacer(1, 5 * mm), Paragraph("Change history", h3), Spacer(1, 1.5 * mm)]
        entries = sorted(entries_by_user.get(user.get("id"), []), key=lambda e: e.get("at", ""))
        if not entries:
            story.append(Paragraph("No changes recorded for this user.", small))
            continue
        rows = []
        for e in entries:
            try:
                when = datetime.fromisoformat(e["at"]).astimezone(IST).strftime("%d %b %Y\n%I:%M %p")
            except (KeyError, ValueError):
                when = e.get("date", "")
            by = f"{e.get('byName') or 'System'}\n{present_role(e.get('byRole')) or ''}".strip()
            changes = e.get("changes") or [{}]
            for i, c in enumerate(changes):
                rows.append([P(when if i == 0 else ""), P(e.get("action") if i == 0 else "", cell_b), P(by if i == 0 else ""),
                             P(c.get("label")), P(c.get("oldValue") or "—"), P(c.get("newValue") or "—")])
        story.append(grid(rows, [width * 0.13, width * 0.13, width * 0.15, width * 0.15, width * 0.22, width * 0.22],
                          header=[P(h, cell_b) for h in ("When", "Action", "Changed by", "Field", "Old value", "New value")]))

    def footer(canvas, doc):
        canvas.saveState()
        canvas.setFont(regular, 7.5)
        canvas.setFillColor(muted)
        canvas.drawString(14 * mm, 9 * mm, "Confidential: for Super Admin / Admin use only.")
        canvas.drawRightString(A4[0] - 14 * mm, 9 * mm, f"Page {doc.page}")
        canvas.restoreState()

    buf = BytesIO()
    SimpleDocTemplate(buf, pagesize=A4, leftMargin=14 * mm, rightMargin=14 * mm, topMargin=14 * mm, bottomMargin=16 * mm,
                      title="User Directory Report").build(story, onFirstPage=footer, onLaterPages=footer)
    return buf.getvalue()


@router.get("/pdf")
def users_pdf(userId: str = Query("", max_length=60), status: str = Query("", max_length=20),
              current_user: dict = Depends(require_admin)):
    """PDF of every user's Add User details, each followed by the user's change history (who changed which field,
    from what to what, and when). userId = one user only; status = Active / Inactive only."""
    ensure_can_download(current_user)
    owner = is_dev_owner(current_user)
    users = [u for u in store.all("users") if isinstance(u, dict) and (owner or not is_dev_owner(u))
             and (not userId or u.get("id") == userId) and (not status or (u.get("status") or "Active") == status)]
    if userId and not users:
        raise HTTPException(status_code=404, detail="User not found.")
    users.sort(key=lambda u: (str(u.get("name") or "").lower(), u.get("id", "")))
    wanted = {u.get("id") for u in users}
    entries_by_user: dict = {}
    for e in store.all(COLLECTION):
        if e.get("userId") in wanted:
            entries_by_user.setdefault(e["userId"], []).append(e)
    pdf = build_users_pdf(users, entries_by_user, current_user.get("name") or current_user.get("email") or "")
    stamp = _now().astimezone(IST).strftime("%Y-%m-%d")
    name = f"User Directory Report {stamp}.pdf"
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{name}"'})
