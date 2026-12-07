"""Salary Block (Super Admin only): what each employee earns for a date range, by their Pay Type.

Net Sales come from closed client transactions only: a sale whose client reached the Paid block
(E-Signed & Converted, or an Old Client approved in Telegram). A sale counts in the range by the
Payment Date on its Client Information page.

A sale's Net Sales are the Net Sales on its Client Information Page: the user enters the Gross Sales and Net
Sales is worked out as Gross ÷ C (see sale_amounts()). They are credited to the employees on the sale: when
Sharing Present is on, every selected employee gets their share (Fixed Value ₹, or % of Net Sales) and the
primary employee (who submitted the sale) gets what is left; otherwise the primary employee gets all of it.
The same credits feed all three sub-blocks (Commission, Salary, Salary plus Incentives).

Pay figures come from the Add User page (user["payDetails"], see PAY_DETAIL_FIELDS in main.py):
  Commission              total = Net Sales x Commission %
  Salary                  Eligible for Salary when Net Sales reach the Target, else the shortfall
  Salary plus Incentives  when Net Sales reach the Target: Fixed Salary + (Net Sales - Target) x Incentive %,
                          else "Target Not Reached"

Payroll is worked out per month. Each month keeps its own global settings (salarySettings, id "YYYY-MM":
working days, paid leaves, ₹ per Absent day / Half Day, Professional Tax value and limit, Insurance, PF)
and each employee's entries (salaryEntries, id "YYYY-MM:userId": Incentive, Expenses, Deduction,
Advance, Insurance on/off, PF on/off). A month without settings starts from the latest earlier month's.

Final Total Salary, in this order (see payroll()):
  base (Total Salary above; ₹0 when there is none, e.g. target not reached)
  + Incentive
  - Absent days x ₹ per Absent day   (leaves beyond the paid allowance count as Absent; unmarked days cost nothing)
  - Half Days x ₹ per Half Day
  + Expenses - Deduction - Advance
  - Professional Tax, only when the amount so far is greater than the Professional Tax Limit ("Applicable")
  - Insurance (if on for the employee) - PF (if on)
  never below ₹0.
"""
import re
from collections import Counter, defaultdict
from typing import Optional

from fastapi import APIRouter, Body, Depends, HTTPException, Query

try:
    from backend import store
    from backend.auth import get_current_user, has_feature
except ImportError:
    import store
    from auth import get_current_user, has_feature

router = APIRouter(prefix="/api/salary-block", tags=["salary"])

COMMISSION, SALARY, SALARY_PLUS = "Commission", "Salary", "Salary plus Incentives"
PAY_TYPES = (COMMISSION, SALARY, SALARY_PLUS)

# Sale statuses that mean the client is closed (in the Paid block)
CLOSED_STATUSES = {"E-Signed & Converted", "Old Client - Approved"}

# old_client_review.REVIEWS: the server-only collection of Old Client Telegram reviews. An "approved"
# record means the sale was approved in Telegram. That approval is what closes an Old Client sale, so we
# key off it directly: the sale's own status is moved to "Old Client - Approved" only best-effort by
# old_client_review._update_crm (it is skipped if the sale hasn't synced yet or its status has drifted),
# so a sale can be genuinely approved while its status still reads "awaiting". Counting the approved
# review here makes Telegram approval the sole criterion, as intended.
OLD_CLIENT_REVIEWS = "oldClientReviews"
OLD_CLIENT_REVIEW_APPROVED = "approved"


def approved_old_client_sale_ids() -> set:
    """Sale ids whose Old Client Telegram review has been approved."""
    return {r.get("saleId") for r in store.all(OLD_CLIENT_REVIEWS)
            if r.get("status") == OLD_CLIENT_REVIEW_APPROVED and r.get("saleId")}

ELIGIBLE, NOT_ELIGIBLE = "Eligible for Salary", "Not Eligible for Salary"
TARGET_REACHED, TARGET_NOT_REACHED = "Target Reached", "Target Not Reached"
MISSING = "Pay details missing"

DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
MONTH = re.compile(r"^(\d{4})-(0[1-9]|1[0-2])$")

SETTINGS, ENTRIES = "salarySettings", "salaryEntries"   # server-only collections (not in sync POLICIES)
# Global settings for a month: field -> largest value allowed
SETTING_FIELDS = {
    "workingDays": 31, "paidLeaves": 31, "absentDeduction": 10_000_000, "halfDayDeduction": 10_000_000,
    "professionalTax": 10_000_000, "professionalTaxLimit": 1_000_000_000,
    "insuranceDeduction": 10_000_000, "pf": 10_000_000,
}
ENTRY_AMOUNTS = ("incentive", "expenses", "deduction", "advance")
# nonEkyc: the Non-eKYC column is on for this employee this month (see non_ekyc_sale)
ENTRY_SWITCHES = ("insurance", "pf", "nonEkyc")
MAX_AMOUNT = 1_000_000_000
APPLICABLE, NOT_APPLICABLE = "Applicable", "Not Applicable"


FEATURE_ID = "salary-block"


def require_super_admin(current_user: dict = Depends(get_current_user)) -> dict:
    """The Super Admin, or anyone the Super Admin granted the Salary Block to in Feature Access."""
    if not has_feature(current_user, FEATURE_ID, ("Super Admin",)):
        raise HTTPException(status_code=403, detail="The Salary Block is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
    return current_user


def _num(value) -> float:
    try:
        n = float(str(value).replace(",", "").replace("₹", "").strip())
    except (TypeError, ValueError):
        return 0.0
    return n if n == n else 0.0


def _figure(details: dict, key: str) -> Optional[float]:
    value = (details or {}).get(key)
    if value is None or str(value).strip() == "":
        return None
    return _num(value)


def _r2(n: float) -> float:
    return round(n + 0.0, 2)


def _info(sale: dict) -> dict:
    return sale.get("fullClientInfo") or sale.get("clientInfo") or {}


def payment_date(sale: dict) -> str:
    return str(_info(sale).get("paymentDate") or sale.get("paymentDate") or sale.get("date") or "")[:10]


AWAITING_TELEGRAM = "Awaiting Telegram Approval"
# The sale itself was turned down (by the Super Admin or the Telegram review group): no sale to pay on
SALE_TURNED_DOWN = {"Rejected by Super Admin", "Rejected in Telegram Review", "Rejected", "Old Client - Declined"}


def non_ekyc_sale(sale: dict, paid_sale_ids: set) -> bool:
    """A New Client sale whose client has not completed e-KYC: not closed (Paid) and not turned down by the
    Super Admin or the Telegram review. It counts from submission (also while the Telegram review is still
    open) and also when the client declined or let the e-KYC link expire, because the payment was received.
    Old Clients never do e-KYC."""
    if sale.get("status") in CLOSED_STATUSES or sale.get("id") in paid_sale_ids:
        return False
    if "Old Client" in (sale.get("clientType"), _info(sale).get("clientType")):
        return False
    if sale.get("status") in SALE_TURNED_DOWN or str(sale.get("stage") or "") == "Rejected":
        return False
    return str(sale.get("eSignStatus") or "").lower() != "completed"


def closed_sales(paid_sale_ids: set) -> list:
    # A sale is closed if it is E-Signed & Converted, already in the Paid block, OR its Old Client
    # Telegram review was approved (even when the sale's own status hasn't caught up — see above).
    closed_ids = set(paid_sale_ids) | approved_old_client_sale_ids()
    return [s for s in store.all("sales")
            if s.get("status") in CLOSED_STATUSES or s.get("id") in closed_ids]


DEFAULT_C_DIVISOR = 1.18   # Net Sales = Gross Sales ÷ C (Settings → cDivisorFactor), as on the Client Information Page


def _c_divisor() -> float:
    c = _num((store.get("financialSettings", "cDivisorFactor") or {}).get("value"))
    return c if c > 0 else DEFAULT_C_DIVISOR


def _blank(value) -> bool:
    return value is None or str(value).strip() == ""


def sale_amounts(sale: dict) -> tuple:
    """(Gross Sales, Net Sales) of one sale, as on its Client Information Page.

    The page's own Net Sales comes first (the user enters Gross, Net Sales is Gross ÷ C), then the sale's copy;
    a sale saved without a Net Sales figure gets it worked out from its Gross Sales the same way."""
    info = _info(sale)
    gross = max(_num(info.get("grossSales") if not _blank(info.get("grossSales")) else sale.get("grossSales")), 0.0)
    raw = next((v for v in (info.get("netSales"), sale.get("netSales")) if not _blank(v)), None)
    net = max(_num(raw), 0.0)
    if net <= 0 and gross > 0:
        net = round(gross / _c_divisor(), 2)
    return gross, net


def _sharing(sale: dict) -> dict:
    """The Sharing block saved on the Client Information Page (the sale keeps a mirrored copy)."""
    for src in (_info(sale).get("employeeSharing"), sale.get("employeeSharing")):
        if isinstance(src, dict) and "present" in src:
            return src
    return {}


def credit_lines(sale: dict) -> list:
    """Who is credited what of one sale's Net Sales, and why.

    With Sharing Present on, each selected employee gets their share first: a Fixed Value (₹) share is that amount,
    a Percentage share is that % of the sale's Net Sales. The primary employee (who submitted the sale) gets what is
    left. Shares are never negative and together never more than the Net Sales."""
    gross, net = sale_amounts(sale)
    primary = sale.get("submittedByUserId") or sale.get("employeeId")
    sharing = _sharing(sale)
    out = []
    left = net
    if sharing.get("present"):
        pct = sharing.get("mode") == "percentage"
        for share in (sharing.get("shares") or [])[:5]:
            if not isinstance(share, dict) or not share.get("userId"):
                continue
            value = max(_num(share.get("value")), 0.0)
            amount = min(net * min(value, 100.0) / 100 if pct else value, left)
            left -= amount
            basis = f"{value:g}% of Net Sales" if pct else f"Fixed ₹{value:,.2f}"
            out.append({"userId": share["userId"], "amount": amount, "shared": True, "basis": basis})
    if primary:
        basis = "Remaining after sharing" if out else "Full sale"
        out.append({"userId": primary, "amount": left, "shared": False, "basis": basis})
    for line in out:
        line.update(saleGross=_r2(gross), saleNet=_r2(net))
    return out


def credits(sale: dict) -> list:
    """[(userId, amount credited)] for one sale's Net Sales: sharers first, the primary employee gets the rest."""
    return [(line["userId"], line["amount"]) for line in credit_lines(sale)]


def _line(sale: dict, day: str, line: dict) -> dict:
    """One row of an employee's transactions: the sale's Gross and Net Sales, how their share was worked out, and
    what they were credited."""
    return {"saleId": sale.get("id"), "clientName": sale.get("clientName") or _info(sale).get("clientName") or "",
            "paymentDate": day, "grossSales": line["saleGross"], "saleNetSales": line["saleNet"],
            "basis": line["basis"], "credited": _r2(line["amount"]), "role": "Shared" if line["shared"] else "Primary"}


def compute(pay_type: str, date_from: str, date_to: str, non_ekyc_users: Optional[set] = None) -> dict:
    """non_ekyc_users: employees whose Non-eKYC column is on; their Non-eKYC sales count in Net Sales too."""
    non_ekyc_users = non_ekyc_users or set()
    paid_sale_ids = {p.get("saleId") for p in store.all("paidClients") if p.get("saleId")}
    net_by_user = defaultdict(float)
    lines_by_user = defaultdict(list)
    non_ekyc_by_user = defaultdict(float)
    non_ekyc_count = Counter()
    for sale in store.all("sales"):
        if not non_ekyc_sale(sale, paid_sale_ids):
            continue
        day = payment_date(sale)
        if not (date_from <= day <= date_to):
            continue
        for line in credit_lines(sale):
            user_id, amount = line["userId"], line["amount"]
            non_ekyc_by_user[user_id] += amount
            non_ekyc_count[user_id] += 1
            if user_id in non_ekyc_users:
                net_by_user[user_id] += amount
                lines_by_user[user_id].append({**_line(sale, day, line), "nonEkyc": True,
                                               "role": ("Shared" if line["shared"] else "Primary") + " · Non-eKYC"})
    for sale in closed_sales(paid_sale_ids):
        day = payment_date(sale)
        if not (date_from <= day <= date_to):
            continue
        for line in credit_lines(sale):
            net_by_user[line["userId"]] += line["amount"]
            lines_by_user[line["userId"]].append(_line(sale, day, line))

    branches = {b.get("id"): b.get("name", "") for b in store.all("branches")}
    rows = []
    for user in store.all("users"):
        if user.get("payType") != pay_type:
            continue
        details = user.get("payDetails") or {}
        net = _r2(net_by_user.get(user["id"], 0.0))
        row = {
            "userId": user["id"], "name": user.get("name", ""), "employeeId": user.get("employeeId", ""),
            "role": user.get("role", ""), "branch": branches.get(user.get("branchId"), ""),
            "userStatus": user.get("status") or "Active",
            # For the Export all / Export per employee downloads
            "bank": {"accountNumber": str(user.get("bankAccountNumber") or ""), "ifscCode": str(user.get("ifscCode") or ""),
                     "nameAndBranch": str(user.get("bankNameAndBranch") or "")},
            "netSales": net, "transactions": sorted(lines_by_user.get(user["id"], []), key=lambda l: l["paymentDate"]),
            # Non-eKYC column: what this employee's sales still without e-KYC add, and whether it is counted
            "nonEkyc": {"included": user["id"] in non_ekyc_users, "netSales": _r2(non_ekyc_by_user.get(user["id"], 0.0)),
                        "sales": non_ekyc_count.get(user["id"], 0)},
        }
        if pay_type == COMMISSION:
            pct = _figure(details, "commissionPercent")
            row.update(commissionPercent=pct,
                       totalSalary=None if pct is None else _r2(net * pct / 100),
                       status=MISSING if pct is None else "")
        else:
            target, fixed = _figure(details, "targetValue"), _figure(details, "fixedSalary")
            row.update(targetValue=target, fixedSalary=fixed)
            reached = target is not None and net >= target
            row["difference"] = None if target is None else _r2(abs(net - target))
            if pay_type == SALARY:
                row["status"] = MISSING if target is None else (ELIGIBLE if reached else NOT_ELIGIBLE)
                row["totalSalary"] = fixed if reached else None
            else:
                pct = _figure(details, "incentivePercent")
                row["incentivePercent"] = pct
                if target is None or fixed is None or pct is None:
                    row.update(status=MISSING, incentive=None, totalSalary=None)
                elif reached:
                    incentive = _r2((net - target) * pct / 100)
                    row.update(status=TARGET_REACHED, incentive=incentive, totalSalary=_r2(fixed + incentive))
                else:
                    row.update(status=TARGET_NOT_REACHED, incentive=None, totalSalary=None)
        rows.append(row)
    rows.sort(key=lambda r: (-r["netSales"], r["name"].lower()))
    return {"payType": pay_type, "from": date_from, "to": date_to, "rows": rows}


# ---------------------------------------------------------------- monthly payroll

def month_range(month: str) -> tuple:
    m = MONTH.match(month or "")
    if not m:
        raise HTTPException(status_code=400, detail="Month must be YYYY-MM.")
    year, mon = int(m.group(1)), int(m.group(2))
    days = [31, 29 if (year % 4 == 0 and year % 100 != 0) or year % 400 == 0 else 28,
            31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mon - 1]
    return f"{month}-01", f"{month}-{days:02d}"


def _clean_settings(raw: Optional[dict]) -> dict:
    return {k: max(0.0, min(_num((raw or {}).get(k)), cap)) for k, cap in SETTING_FIELDS.items()}


def settings_for(month: str) -> dict:
    """This month's saved settings, else the latest earlier month's (so they carry forward), else zeros."""
    saved = store.get(SETTINGS, month)
    if saved is None:
        earlier = sorted((d for d in store.all(SETTINGS) if str(d.get("id", "")) < month), key=lambda d: d["id"])
        saved = earlier[-1] if earlier else {}
    out = _clean_settings(saved)
    out["saved"] = store.get(SETTINGS, month) is not None
    return out


def _clean_entry(raw: Optional[dict]) -> dict:
    raw = raw or {}
    out = {k: max(0.0, min(_num(raw.get(k)), MAX_AMOUNT)) for k in ENTRY_AMOUNTS}
    out.update({k: bool(raw.get(k)) for k in ENTRY_SWITCHES})
    return out


def attendance_counts(month: str, user_ids: set) -> dict:
    counts = defaultdict(Counter)
    for rec in store.all("attendance"):
        uid = rec.get("userId")
        if uid in user_ids and str(rec.get("date", "")).startswith(month + "-"):
            counts[uid][rec.get("status")] += 1
    return counts


def payroll(base: Optional[float], marked: Counter, settings: dict, entry: dict) -> tuple:
    """(attendance breakdown, step-by-step calculation) for one employee. See the module docstring."""
    present, half, leave, absent = (marked.get(s, 0) for s in ("Present", "Half Day", "Leave", "Absent"))
    paid_leaves = int(settings["paidLeaves"])
    extra_leave = max(0, leave - paid_leaves)
    absent_days = absent + extra_leave
    working = int(settings["workingDays"])
    attendance = {
        "workingDays": working, "worked": present + half, "present": present, "halfDay": half,
        "leave": leave, "paidLeave": min(leave, paid_leaves), "extraLeave": extra_leave, "absent": absent,
        "absentCharged": absent_days, "notMarked": max(0, working - (present + half + leave + absent)),
    }
    c = {"base": _r2(base or 0.0), "incentive": entry["incentive"]}
    c["absentDeduction"] = _r2(absent_days * settings["absentDeduction"])
    c["halfDayDeduction"] = _r2(half * settings["halfDayDeduction"])
    c["expenses"], c["deduction"], c["advance"] = entry["expenses"], entry["deduction"], entry["advance"]
    amount = (c["base"] + c["incentive"] - c["absentDeduction"] - c["halfDayDeduction"]
              + c["expenses"] - c["deduction"] - c["advance"])
    c["beforeProfessionalTax"] = _r2(amount)
    applicable = settings["professionalTax"] > 0 and amount > settings["professionalTaxLimit"]
    c["professionalTaxStatus"] = APPLICABLE if applicable else NOT_APPLICABLE
    c["professionalTax"] = settings["professionalTax"] if applicable else 0.0
    c["insurance"] = settings["insuranceDeduction"] if entry["insurance"] else 0.0
    c["pf"] = settings["pf"] if entry["pf"] else 0.0
    amount -= c["professionalTax"] + c["insurance"] + c["pf"]
    c["finalSalary"] = _r2(max(amount, 0.0))
    return attendance, c


def monthly(pay_type: str, month: str) -> dict:
    date_from, date_to = month_range(month)
    ids = {u["id"] for u in store.all("users") if u.get("payType") == pay_type}
    entries = store.get_many(ENTRIES, [f"{month}:{uid}" for uid in ids])
    non_ekyc_users = {uid for uid in ids if _clean_entry(entries.get(f"{month}:{uid}")).get("nonEkyc")}
    result = compute(pay_type, date_from, date_to, non_ekyc_users)
    settings = settings_for(month)
    marked = attendance_counts(month, ids)
    for row in result["rows"]:
        entry = _clean_entry(entries.get(f"{month}:{row['userId']}"))
        row["entry"] = entry
        row["attendance"], row["calc"] = payroll(row.get("totalSalary"), marked.get(row["userId"], Counter()), settings, entry)
    result.update(month=month, settings=settings)
    return result


@router.get("")
def salary_block(payType: str = Query(...), month: str = Query(...), current_user: dict = Depends(require_super_admin)):
    if payType not in PAY_TYPES:
        raise HTTPException(status_code=400, detail=f"Pay Type must be one of: {', '.join(PAY_TYPES)}.")
    return monthly(payType, month)


@router.put("/settings")
def save_settings(month: str = Query(...), body: dict = Body(...), current_user: dict = Depends(require_super_admin)):
    month_range(month)
    settings = _clean_settings(body)
    store.put(SETTINGS, month, {"id": month, **settings, "updatedBy": current_user.get("name", "")})
    return {**settings, "saved": True}


@router.put("/entry")
def save_entry(month: str = Query(...), body: dict = Body(...), current_user: dict = Depends(require_super_admin)):
    month_range(month)
    user_id = str((body or {}).get("userId") or "")
    if not store.get("users", user_id):
        raise HTTPException(status_code=404, detail="Employee not found.")
    entry = _clean_entry(body)
    store.put(ENTRIES, f"{month}:{user_id}", {"id": f"{month}:{user_id}", "userId": user_id, "month": month, **entry})
    return entry
