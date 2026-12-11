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
            {"id": "tx-own", "assignedToId": "usr-3", "assigned_user_id": "usr-3", "history": [], "phone": "+91 90000 00001"},
            {"id": "tx-stranger", "assignedToId": "usr-3", "assigned_user_id": "usr-3", "history": [], "phone": "9111111111"},
            {"id": "tx-lead-1", "assignedToId": "usr-6", "assigned_user_id": "usr-6", "history": [],
             "phone": "9000000001", "clientInfo": {"panNumber": "EEEPL5555E", "transactionNumbers": ["utr 0001"], "clientName": "Old Name",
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
            {"id": "tx-sale-done", "leadId": "tx-lead-5", "submittedByUserId": "usr-6", "status": "Old Client - Approved",
             "clientType": "Old Client", "fullClientInfo": {"transactionNumbers": ["UTR0005"]}},
        ]},
    }})
    assert res.status_code == 200 and not any(res.json()["rejected"].values()), res.text
    return tokens


def txn(crm, token, value, lead_id=""):
    return crm.client.get("/api/sync/txn-check", params={"txn": value, "leadId": lead_id}, headers=bearer(token))


def test_transaction_on_another_clients_record_is_a_duplicate(crm, tok):
    body = txn(crm, tok["exec"], "UTR0002").json()
    assert body == {"exists": True, "message": "UTR number already exists, please contact Super Admin"}


def test_spaces_and_case_do_not_hide_a_duplicate(crm, tok):
    assert txn(crm, tok["exec"], "Utr 0001").json()["exists"] is True   # stored as "utr 0001" on a lead
    assert txn(crm, tok["exec"], "legacy-77").json()["exists"] is True  # the old single transactionId field


def test_new_number_and_declined_sale_do_not_count(crm, tok):
    assert txn(crm, tok["exec"], "UTR9999").json() == {"exists": False}
    assert txn(crm, tok["exec"], "UTR0003").json() == {"exists": False}


def test_the_clients_own_earlier_submission_does_not_count(crm, tok):
    assert txn(crm, tok["exec"], "UTR0002", lead_id="tx-lead-2").json() == {"exists": False}


def test_the_same_clients_finished_payment_still_counts(crm, tok):
    # An Old Client's next payment on the same lead cannot reuse the UTR of an approved earlier payment
    assert txn(crm, tok["exec"], "UTR0005", lead_id="tx-lead-5").json()["exists"] is True


def test_blank_number_is_refused(crm, tok):
    assert txn(crm, tok["exec"], "   ").status_code == 400


def details(crm, token, pan, lead_id="tx-own"):
    return crm.client.get("/api/sync/pan-details", params={"pan": pan, "leadId": lead_id}, headers=bearer(token))


def test_old_client_pan_fills_identity_and_contact_from_the_newest_record(crm, tok):
    body = details(crm, tok["exec"], "eeepl5555e").json()
    assert body["found"] is True
    d = body["details"]
    # The newer sale wins; the older lead still supplies what the sale lacks
    assert d["clientName"] == "Lakshmi Rao" and d["clientPrefix"] == "Mrs." and d["email"] == "lakshmi@example.com"
    assert d["phone2"] == "9000000002" and d["clientState"] == "Kerala"
    # Only the identity & contact fields: never Phone 1, transactions, money or anything else
    assert set(d) <= {"clientCategory", "clientPrefix", "clientName", "firmName", "gstin", "email", "phone2", "clientState", "gstCertificateFile"}


def test_another_teams_client_is_not_shown_through_an_unrelated_lead(crm, tok):
    # A lead the Executive made for themself, with someone else's phone: another team's client stays private
    assert details(crm, tok["exec"], "EEEPL5555E", lead_id="tx-stranger").json() == {"found": False}


def test_unknown_pan_and_bad_pan(crm, tok):
    assert details(crm, tok["exec"], "ZZZPL0000Z").json() == {"found": False}
    assert details(crm, tok["exec"], "NOTAPAN").status_code == 400


def test_lookup_needs_the_users_own_lead(crm, tok):
    assert details(crm, tok["exec"], "EEEPL5555E", lead_id="").status_code == 403
    assert details(crm, tok["exec"], "EEEPL5555E", lead_id="no-such-lead").status_code == 403
    # tx-lead-1 belongs to another team (usr-6): no lookups through it
    assert details(crm, tok["exec"], "EEEPL5555E", lead_id="tx-lead-1").status_code == 403


def test_lookups_are_rate_limited_per_user(crm, tok):
    import backend.sync as sync
    crm.store.set_value(sync.PAN_LOOKUPS, {})
    for _ in range(sync.PAN_LOOKUP_LIMIT):
        assert details(crm, tok["exec"], "ZZZPL0000Z").status_code == 200
    assert details(crm, tok["exec"], "ZZZPL0000Z").status_code == 429
    assert details(crm, tok["sa"], "ZZZPL0000Z").status_code == 200  # someone else is not affected
    crm.store.set_value(sync.PAN_LOOKUPS, {})


def test_signed_out_users_get_nothing(crm, tok):
    assert crm.client.get("/api/sync/pan-details", params={"pan": "EEEPL5555E"}).status_code in (401, 403)
    assert crm.client.get("/api/sync/txn-check", params={"txn": "UTR0002"}).status_code in (401, 403)


CERT = {"name": "gst.pdf", "size": "12.0 KB", "type": "application/pdf", "dataUrl": "data:application/pdf;base64,JVBERi0x"}


def test_non_individual_old_client_gets_its_firm_gstin_and_certificate(crm, tok):
    crm.store.put("sales", "ni-sale", {
        "id": "ni-sale", "leadId": "ni-lead", "submittedByUserId": "usr-6", "panNumber": "FIRMP1234F", "status": "E-Signed & Converted",
        "date": "2026-11-01", "fullClientInfo": {"panNumber": "FIRMP1234F", "clientCategory": "Non-Individual", "clientName": "Ravi",
                                                 "firmName": "Apex Securities Pvt Ltd", "gstin": "29ABCDE1234F1Z5",
                                                 "gstCertificateFile": CERT, "email": "apex@example.com", "phone1": "9000000001"}})
    d = details(crm, tok["exec"], "FIRMP1234F").json()["details"]
    assert d["clientCategory"] == "Non-Individual" and d["firmName"] == "Apex Securities Pvt Ltd"
    assert d["gstin"] == "29ABCDE1234F1Z5"
    # Sold by another team (usr-6): the details come, the certificate file does not
    assert "gstCertificateFile" not in d
    crm.store.put("sales", "ni-sale", {**crm.store.get("sales", "ni-sale"), "submittedByUserId": "usr-3"})
    d = details(crm, tok["exec"], "FIRMP1234F").json()["details"]
    assert d["gstCertificateFile"]["dataUrl"] == CERT["dataUrl"]


def test_an_individuals_placeholder_firm_name_is_never_filled_in(crm, tok):
    # Older Paid block entries carry the lead's placeholder "<name> Co." as a firm name
    crm.store.put("paidClients", "ind-paid", {"id": "ind-paid", "panNumber": "INDVP1234I", "clientName": "Chiranjeevi",
                                              "firmName": "Chiranjeevi Co.", "createdAt": "2026-11-02", "phone": "9000000001"})
    crm.store.put("sales", "ind-sale", {"id": "ind-sale", "leadId": "ind-lead", "submittedByUserId": "usr-6", "panNumber": "INDVP1234I",
                                        "status": "E-Signed & Converted", "date": "2026-11-01",
                                        "fullClientInfo": {"panNumber": "INDVP1234I", "clientCategory": "Individual",
                                                           "clientName": "Chiranjeevi", "firmName": "Chiranjeevi Co.", "phone1": "9000000001"}})
    d = details(crm, tok["exec"], "INDVP1234I").json()["details"]
    assert d["clientName"] == "Chiranjeevi" and d["clientCategory"] == "Individual"
    assert "firmName" not in d and "gstin" not in d and "gstCertificateFile" not in d
