"""CRM Dashboard User Snapshot: Salary Block figures, attendance and client counts for one user."""
from backend.tests.conftest import bearer

SA, ADMIN, EXEC = "superadmin@company.com", "admin@company.com", "tajayvarma76@gmail.com"


def get(crm, who, user_id, month="2026-11"):
    return crm.client.get("/api/dashboard/user-snapshot", params={"userId": user_id, "month": month},
                          headers=bearer(crm.token(who)))


def test_snapshot_figures_and_access(crm):
    s = crm.store
    s.put("users", "snap-1", {"id": "snap-1", "name": "Snap One", "role": "Executive", "status": "Active",
                              "payType": "Commission", "payDetails": {"commissionPercent": 10}})
    s.put("users", "snap-2", {"id": "snap-2", "name": "Snap Two", "role": "Executive", "status": "Active"})

    def sale(sid, status, owner="snap-1", net=10000, day="2026-11-05", **extra):
        return {"id": sid, "submittedByUserId": owner, "netSales": str(net), "status": status, "clientType": "New Client",
                "fullClientInfo": {"paymentDate": day}, **extra}

    for x in (sale("sn-closed", "E-Signed & Converted", eSignStatus="Completed"),
              sale("sn-tg", "Awaiting Telegram Approval"),
              sale("sn-queue", "Pending Super Admin Review"),
              {**sale("sn-old", "Old Client - Awaiting Approval"), "clientType": "Old Client"},
              sale("sn-esign", "Approved (eKYC Stage)"),
              sale("sn-rej", "Rejected by Super Admin"),
              sale("sn-two", "E-Signed & Converted", owner="snap-2", net=5000, eSignStatus="Completed")):
        s.put("sales", x["id"], x)
    s.put("paidClients", "sn-p1", {"id": "sn-p1", "saleId": "sn-closed", "submittedByUserId": "snap-1",
                                   "serviceEndDate": "2099-01-01", "status": "Active"})
    s.put("paidClients", "sn-p2", {"id": "sn-p2", "submittedByUserId": "snap-1", "serviceEndDate": "2026-01-01",
                                   "status": "Service Expired"})
    s.put("attendance", "snap-1:2026-11-03", {"id": "snap-1:2026-11-03", "userId": "snap-1", "date": "2026-11-03", "status": "Present"})
    s.put("attendance", "snap-1:2026-11-04", {"id": "snap-1:2026-11-04", "userId": "snap-1", "date": "2026-11-04", "status": "Absent"})

    assert get(crm, EXEC, "snap-1").status_code == 403
    assert get(crm, SA, "nobody").status_code == 404
    assert get(crm, SA, "snap-1", month="2026-13").status_code == 400

    body = get(crm, ADMIN, "snap-1").json()
    assert body["netSales"] == 10000 and body["finalSalary"] == 1000  # 10% commission, no deductions set
    assert body["attendance"]["present"] == 1 and body["attendance"]["absent"] == 1
    assert body["clients"] == {"pendingReview": 3, "pendingESign": 1, "paidClients": 2, "activeClients": 1}

    # No Pay Type: Net Sales still shown, salary cannot be worked out
    two = get(crm, SA, "snap-2").json()
    assert two["netSales"] == 5000 and two["finalSalary"] is None and two["salaryStatus"] == "No Pay Type set"
