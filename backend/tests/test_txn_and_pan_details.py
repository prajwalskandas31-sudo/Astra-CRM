"""Client Information page: duplicate transaction / UTR numbers (New and Old Client) and the Old Client
PAN lookup that fills in the identity and contact sections."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"  # usr-3


@pytest.fixture(scope="module")
def tok(crm):
    tokens = {"sa": crm.token(SA), "exec": crm.token(EXEC)}
    res = crm.client.post("/api/sync", headers=bearer(tokens["sa"]), json={"collections": {
        "leads": {"upserts": [
            {"id": "tx-lead-1", "assignedToId": "usr-6", "assigned_user_id": "usr-6", "history": [],
             "clientInfo": {"panNumber": "EEEPL5555E", "transactionNumbers": ["utr 0001"], "clientName": "Old Name",
                            "email": "old@example.com", "clientState": "Kerala", "updatedAt": "2026-01-01"}},
        ]},
        "sales": {"upserts": [
            {"id": "tx-sale-ok", "leadId": "tx-lead-2", "submittedByUserId": "usr-6", "panNumber": "EEEPL5555E",
             "status": "Pending Super Admin Review", "date": "2026-11-20",
             "fullClientInfo": {"panNumber": "EEEPL5555E", "transactionNumbers": ["UTR0002"], "clientPrefix": "Mrs.",
                                "clientName": "Lakshmi Rao", "email": "lakshmi@example.com", "phone1": "9000000001",
                                "phone2": "9000000002", "clientCategory": "Individual"}},
            {"id": "tx-sale-no", "leadId": "tx-lead-3", "submittedByUserId": "usr-6",
             "status": "Old Client - Declined", "stage": "Declined in Telegram Review",
             "fullClientInfo": {"transactionNumbers": ["UTR0003"]}},
            {"id": "tx-sale-legacy", "leadId": "tx-lead-4", "submittedByUserId": "usr-6", "status": "Approved",
             "transactionId": "LEGACY-77"},
        ]},
    }})
    assert res.status_code == 200 and not any(res.json()["rejected"].values()), res.text
    return tokens


def txn(crm, token, value, lead_id=""):
    return crm.client.get("/api/sync/txn-check", params={"txn": value, "leadId": lead_id}, headers=bearer(token))


def test_transaction_on_another_clients_record_is_a_duplicate(crm, tok):
    body = txn(crm, tok["exec"], "UTR0002").json()
    assert body == {"exists": True, "message": "Transaction number already exists, kindly contact system administrator."}


def test_spaces_and_case_do_not_hide_a_duplicate(crm, tok):
    assert txn(crm, tok["exec"], "Utr 0001").json()["exists"] is True   # stored as "utr 0001" on a lead
    assert txn(crm, tok["exec"], "legacy-77").json()["exists"] is True  # the old single transactionId field


def test_new_number_and_declined_sale_do_not_count(crm, tok):
    assert txn(crm, tok["exec"], "UTR9999").json() == {"exists": False}
    assert txn(crm, tok["exec"], "UTR0003").json() == {"exists": False}


def test_the_clients_own_earlier_submission_does_not_count(crm, tok):
    assert txn(crm, tok["exec"], "UTR0002", lead_id="tx-lead-2").json() == {"exists": False}


def test_blank_number_is_refused(crm, tok):
    assert txn(crm, tok["exec"], "   ").status_code == 400


def details(crm, token, pan):
    return crm.client.get("/api/sync/pan-details", params={"pan": pan}, headers=bearer(token))


def test_old_client_pan_fills_identity_and_contact_from_the_newest_record(crm, tok):
    body = details(crm, tok["exec"], "eeepl5555e").json()
    assert body["found"] is True
    d = body["details"]
    # The newer sale wins; the older lead still supplies what the sale lacks
    assert d["clientName"] == "Lakshmi Rao" and d["clientPrefix"] == "Mrs." and d["email"] == "lakshmi@example.com"
    assert d["phone2"] == "9000000002" and d["clientState"] == "Kerala"
    # Only the identity & contact fields: never Phone 1, transactions, money or anything else
    assert set(d) <= {"clientCategory", "clientPrefix", "clientName", "firmName", "gstin", "email", "phone2", "clientState"}


def test_unknown_pan_and_bad_pan(crm, tok):
    assert details(crm, tok["exec"], "ZZZPL0000Z").json() == {"found": False}
    assert details(crm, tok["exec"], "NOTAPAN").status_code == 400


def test_signed_out_users_get_nothing(crm, tok):
    assert crm.client.get("/api/sync/pan-details", params={"pan": "EEEPL5555E"}).status_code in (401, 403)
    assert crm.client.get("/api/sync/txn-check", params={"txn": "UTR0002"}).status_code in (401, 403)
