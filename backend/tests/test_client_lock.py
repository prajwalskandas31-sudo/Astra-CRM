"""One-time New Client submission, Telegram reject unlock, Paid block e-Sign lock, Post-Call Action lock
and the New Lead reset when a tenure ends (backend/client_lock.py)."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"  # usr-3
AWAITING = "Awaiting Telegram Approval"


def push(crm, token, collection, upserts=(), deletes=()):
    res = crm.client.post("/api/sync", json={"collections": {collection: {"upserts": list(upserts), "deletes": list(deletes)}}},
                          headers=bearer(token))
    assert res.status_code == 200, res.text
    return res.json()


def rejected(body, collection):
    return [r["reason"] for r in body["rejected"][collection]]


def lead(lead_id, disposition="New Lead"):
    return {"id": lead_id, "assignedToId": "usr-3", "assigned_user_id": "usr-3", "contactPerson": "Client",
            "phone": "9000000000", "disposition": disposition, "history": []}


def sale(sale_id, lead_id, pan, client_type="New Client", status=AWAITING, stage=AWAITING):
    if client_type == "Old Client":
        status, stage = "Old Client - Awaiting Approval", "Awaiting Telegram Approval (Old Client)"
    info = {"panNumber": pan, "clientName": "Client", "clientType": client_type, "serviceTenure": "1 Month"}
    return {"id": sale_id, "leadId": lead_id, "submittedByUserId": "usr-3", "employeeName": "AJAY", "date": "2026-12-01",
            "panNumber": pan, "clientType": client_type, "status": status, "stage": stage, "fullClientInfo": info}


@pytest.fixture
def tok(crm):
    return {"sa": crm.token(SA), "exec": crm.token(EXEC)}


def test_new_client_is_sent_for_review_only_once_and_a_rejection_unlocks_it(crm, tok):
    from backend import sale_review
    push(crm, tok["sa"], "leads", [lead("lk-1")])
    assert not rejected(push(crm, tok["exec"], "sales", [sale("lk-s1", "lk-1", "LOCKA1234A")]), "sales")

    # Pending review: no second New Client, no Old Client, and the pending one cannot be withdrawn
    assert "already been sent for review" in rejected(push(crm, tok["exec"], "sales", [sale("lk-s2", "lk-1", "LOCKA1234A")]), "sales")[0]
    assert rejected(push(crm, tok["exec"], "sales", [sale("lk-s3", "lk-1", "LOCKA1234A", "Old Client")]), "sales")
    assert rejected(push(crm, tok["exec"], "sales", deletes=["lk-s1"]), "sales")

    # Rejected in the Telegram group: the lead says so and a corrected submission goes through
    sale_review.decide("lk-s1", False, "Meena")
    assert crm.store.get("leads", "lk-1")["disposition"] == "Rejected by Super Admin"
    assert not rejected(push(crm, tok["exec"], "sales", [sale("lk-s4", "lk-1", "LOCKA1234A")]), "sales")


def test_an_approved_client_cannot_be_sent_again_as_new_but_can_renew(crm, tok):
    push(crm, tok["sa"], "leads", [lead("lk-2")])
    push(crm, tok["sa"], "sales", [sale("lk-a1", "lk-2", "LOCKB1234B", status="Approved (eKYC Stage)", stage="eKYC Approved")])
    assert "approved" in rejected(push(crm, tok["exec"], "sales", [sale("lk-a2", "lk-2", "LOCKB1234B")]), "sales")[0]
    assert not rejected(push(crm, tok["exec"], "sales", [sale("lk-a3", "lk-2", "LOCKB1234B", "Old Client")]), "sales")


def test_paid_block_locks_new_client_and_esign_until_the_tenure_ends(crm, tok):
    from backend import client_lock, service_expiry
    push(crm, tok["sa"], "leads", [lead("lk-3", "Paid / Converted")])
    signed = {**sale("lk-p1", "lk-3", "LOCKC1234C", status="E-Signed & Converted", stage="Deal Finalized & Active"),
              "eSignStatus": "Completed"}
    push(crm, tok["sa"], "sales", [signed])
    push(crm, tok["sa"], "paidClients", [{"id": "lk-paid", "saleId": "lk-p1", "leadId": "lk-3", "panNumber": "LOCKC1234C",
                                          "serviceStartDate": "2026-11-01", "serviceEndDate": "2099-01-01", "status": "Active"}])
    assert "Paid block" in rejected(push(crm, tok["exec"], "sales", [sale("lk-p2", "lk-3", "LOCKC1234C")]), "sales")[0]
    # e-Sign is refused for any other sale of the same client while the service runs
    assert "Paid block" in client_lock.esign_error(sale("lk-p9", "lk-other", "LOCKC1234C"))
    assert client_lock.esign_error(signed) is None  # its own sale is not "another" service

    # Tenure over: the expiry check makes the lead a New Lead again and everything unlocks
    crm.store.put("paidClients", "lk-paid", {**crm.store.get("paidClients", "lk-paid"), "serviceEndDate": "2026-11-30"})
    service_expiry.run_check(today="2026-12-02")
    assert crm.store.get("leads", "lk-3")["disposition"] == "New Lead"
    assert client_lock.esign_error(sale("lk-p9", "lk-other", "LOCKC1234C")) is None
    assert not rejected(push(crm, tok["exec"], "sales", [sale("lk-p3", "lk-3", "LOCKC1234C")]), "sales")


def test_post_call_action_is_locked_while_under_review(crm, tok):
    push(crm, tok["sa"], "leads", [lead("lk-4", "Under Review by Super Admin")])
    current = crm.store.get("leads", "lk-4")
    assert "under review" in rejected(push(crm, tok["exec"], "leads", [{**current, "disposition": "Follow Up"}]), "leads")[0]
    # The pipeline's own next steps still go through, and the Super Admin can override
    assert not rejected(push(crm, tok["exec"], "leads", [{**current, "disposition": "Paid / Converted"}]), "leads")
    push(crm, tok["sa"], "leads", [{**current, "disposition": "Under Review by Super Admin"}])
    assert not rejected(push(crm, tok["sa"], "leads", [{**current, "disposition": "Follow Up"}]), "leads")
