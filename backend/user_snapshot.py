"""CRM Dashboard "User Snapshot" (Super Admin and Admin only): one user's month at a glance, in place of
Agent Activity.

  Net Sales / Final Total Salary  the Salary Block's own figures for that month (salary.monthly): closed sales
                                  only, with sharing splits; the salary after attendance, deductions and taxes
  Attendance                      the month's Present / Half Day / Leave / Absent / not marked, and today's mark
  Pending review                  the user's submissions still under review: the Telegram group or the Super
                                  Admin's Sale Approval queue (Old Client submissions awaiting Telegram too)
  Pending e-Sign                  New Client sales past review whose client has not e-Signed yet
  Paid clients                    every Paid block client the user registered
  Active clients                  those still inside their service tenure

The client counts are the current state, whatever month is picked.
"""
from collections import Counter
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query

try:
    from backend import store, salary
    from backend.auth import get_current_user, is_admin
except ImportError:
    import store
    import salary
    from auth import get_current_user, is_admin

router = APIRouter(prefix="/api/dashboard", tags=["dashboard"])
IST = timezone(timedelta(hours=5, minutes=30))

PENDING_REVIEW = {"Awaiting Telegram Approval", "Pending Super Admin Review", "Pending Super Admin Approval",
                  "Old Client - Awaiting Approval"}
PAID_EXPIRED = "Service Expired"


def _today() -> str:
    return datetime.now(IST).date().isoformat()


def _rejected(sale: dict) -> bool:
    text = f"{sale.get('status') or ''} {sale.get('stage') or ''}".lower()
    return "reject" in text or "declin" in text


def _old_client(sale: dict) -> bool:
    return "Old Client" in (sale.get("clientType"), (sale.get("fullClientInfo") or {}).get("clientType"))


def _signed(sale: dict) -> bool:
    return sale.get("eSignStatus") == "Completed" or sale.get("status") in salary.CLOSED_STATUSES


def client_counts(user_id: str, today: str) -> dict:
    mine = [s for s in store.all("sales") if (s.get("submittedByUserId") or s.get("employeeId")) == user_id]
    paid = [p for p in store.all("paidClients") if p.get("submittedByUserId") == user_id]
    paid_sales = {p.get("saleId") for p in paid if p.get("saleId")}
    active = [p for p in paid if p.get("status") != PAID_EXPIRED
              and not (p.get("serviceEndDate") and today >= str(p["serviceEndDate"]))]
    return {
        "pendingReview": sum(1 for s in mine if s.get("status") in PENDING_REVIEW),
        "pendingESign": sum(1 for s in mine if not _old_client(s) and not _rejected(s) and not _signed(s)
                            and s.get("status") not in PENDING_REVIEW and s.get("id") not in paid_sales),
        "paidClients": len(paid),
        "activeClients": len(active),
    }


def snapshot(user: dict, month: str, today: str = "") -> dict:
    today = today or _today()
    pay_type = user.get("payType")
    out = {"userId": user["id"], "name": user.get("name", ""), "role": user.get("role", ""),
           "employeeId": user.get("employeeId", ""), "month": month, "payType": pay_type or ""}
    row = None
    if pay_type in salary.PAY_TYPES:
        row = next((r for r in salary.monthly(pay_type, month)["rows"] if r["userId"] == user["id"]), None)
    if row:
        out.update(netSales=row["netSales"], finalSalary=row["calc"]["finalSalary"],
                   salaryStatus=row.get("status") or "", attendance=row["attendance"])
    else:
        # No Pay Type on the Add User page: Net Sales and attendance still show, the salary cannot be worked out
        date_from, date_to = salary.month_range(month)
        paid_ids = {p.get("saleId") for p in store.all("paidClients") if p.get("saleId")}
        net = sum(amount for s in salary.closed_sales(paid_ids) if date_from <= salary.payment_date(s) <= date_to
                  for uid, amount in salary.credits(s) if uid == user["id"])
        marked = salary.attendance_counts(month, {user["id"]}).get(user["id"], Counter())
        attendance, _ = salary.payroll(None, marked, salary.settings_for(month), salary._clean_entry(None))
        out.update(netSales=round(net, 2), finalSalary=None, salaryStatus="No Pay Type set", attendance=attendance)
    today_mark = store.get("attendance", f"{user['id']}:{today}") or {}
    out["attendance"] = {**out["attendance"], "today": today_mark.get("status") or ""}
    out["clients"] = client_counts(user["id"], today)
    return out


@router.get("/user-snapshot")
def user_snapshot(userId: str = Query(..., max_length=100), month: str = Query(..., max_length=7),
                  current_user: dict = Depends(get_current_user)):
    if not is_admin(current_user):
        raise HTTPException(status_code=403, detail="The user snapshot is for Super Admin and Admin users only.")
    salary.month_range(month)  # 400 on a bad month
    user = store.get("users", userId)
    if not user:
        raise HTTPException(status_code=404, detail="That user does not exist.")
    return snapshot(user, month)
