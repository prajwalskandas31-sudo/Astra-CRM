"""Fixes from the 11 Dec 2026 break-it review: every hole found is closed, and existing data is never refused."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
ADMIN = "admin@company.com"
EXEC = "tajayvarma76@gmail.com"     # usr-3, reports to Priya Nair
OTHER = "anitha.y@company.com"      # usr-6, another team


@pytest.fixture(scope="module")
def tok(crm):
    t = {"sa": crm.token(SA), "admin": crm.token(ADMIN), "exec": crm.token(EXEC), "other": crm.token(OTHER)}
    res = push(crm, t["sa"], "leads", [
        {"id": "ab-own", "assignedToId": "usr-3", "assignedToName": "AJAY", "phone": "9123400001", "disposition": "New Lead"},
        {"id": "ab-other", "assignedToId": "usr-6", "assignedToName": "ANITHA Y", "phone": "9123400002", "disposition": "New Lead"},
        {"id": "ab-review", "assignedToId": "usr-3", "assignedToName": "AJAY", "phone": "9123400003",
         "disposition": "Under Review by Super Admin"},
    ])
    assert not any(res.json()["rejected"].values()), res.text
    return t


def push(crm, token, coll, upserts=(), deletes=()):
    return crm.client.post("/api/sync", headers=bearer(token),
                           json={"collections": {coll: {"upserts": list(upserts), "deletes": list(deletes)}}})


def saved(res, coll, rid):
    return res.status_code == 200 and rid in res.json()["saved"].get(coll, [])


def test_legacy_disposition_endpoint_keeps_the_under_review_lock(crm, tok):
    res = crm.client.post("/api/leads/ab-review/disposition", headers=bearer(tok["exec"]),
                          json={"dispositionName": "Paid/Converted", "callNotes": ""})
    assert res.status_code == 403
    assert crm.store.get("leads", "ab-review")["disposition"] == "Under Review by Super Admin"
    res = crm.client.post("/api/leads/ab-own/disposition", headers=bearer(tok["exec"]),
                          json={"dispositionName": "x" * 101, "callNotes": ""})
    assert res.status_code == 400
    res = crm.client.post("/api/leads/ab-own/disposition", headers=bearer(tok["exec"]),
                          json={"dispositionName": "Interested", "callNotes": "ok"})
    assert res.status_code == 200 and crm.store.get("leads", "ab-own")["disposition"] == "Interested"


def test_no_sale_on_another_executives_lead(crm, tok):
    sale = {"id": "ab-steal", "leadId": "ab-other", "submittedByUserId": "usr-3", "status": "Pending Super Admin Review",
            "stage": "Under Review by Super Admin"}
    res = push(crm, tok["exec"], "sales", [sale])
    assert not saved(res, "sales", "ab-steal")
    assert "outside your team" in res.json()["rejected"]["sales"][0]["reason"]


def test_sale_amounts_must_be_sensible_when_they_change(crm, tok):
    base = {"id": "ab-sale", "leadId": "ab-own", "submittedByUserId": "usr-3", "status": "Pending Super Admin Review",
            "stage": "Under Review by Super Admin", "clientInfo": {"grossSales": "1,18,000", "netSales": "100000.00"}}
    assert saved(push(crm, tok["exec"], "sales", [base]), "sales", "ab-sale")
    for bad in (-5, "1e12", "abc"):
        res = push(crm, tok["exec"], "sales", [{**base, "clientInfo": {**base["clientInfo"], "grossSales": bad}}])
        assert not saved(res, "sales", "ab-sale"), bad
    # A stored figure that is already out of range is not refused while it is left unchanged
    crm.store.put("sales", "ab-sale", {**base, "clientInfo": {**base["clientInfo"], "netSales": -1}})
    res = push(crm, tok["exec"], "sales", [{**base, "clientInfo": {**base["clientInfo"], "netSales": -1}, "note": "edited"}])
    assert saved(res, "sales", "ab-sale")


def test_new_lead_with_an_existing_phone_is_refused_for_non_admins(crm, tok):
    lead = {"id": "ab-dup", "assignedToId": "usr-3", "assignedToName": "AJAY", "phone": "+91 91234-00002"}
    res = push(crm, tok["exec"], "leads", [lead])
    assert not saved(res, "leads", "ab-dup")
    # The Super Admin's own uploads decide for themselves (the Bulk Upload screen reports duplicates)
    assert saved(push(crm, tok["sa"], "leads", [lead]), "leads", "ab-dup")
    # Editing an existing lead is never refused for its phone
    own = crm.store.get("leads", "ab-own")
    assert saved(push(crm, tok["exec"], "leads", [{**own, "notes": "called"}]), "leads", "ab-own")


def test_daily_lead_limit_for_non_admins(crm, tok):
    import backend.sync as sync
    crm.store.set_value(sync.DAILY_QUOTAS, {f"leads:usr-3": {"day": sync._today_ist(), "n": sync.DAILY_LIMITS["leads"]}})
    res = push(crm, tok["exec"], "leads", [{"id": "ab-over", "assignedToId": "usr-3", "phone": "9123409999"}])
    assert not saved(res, "leads", "ab-over")
    crm.store.set_value(sync.DAILY_QUOTAS, {})
    assert saved(push(crm, tok["exec"], "leads", [{"id": "ab-over", "assignedToId": "usr-3", "phone": "9123409999"}]),
                 "leads", "ab-over")


def test_notifications_are_size_and_count_limited(crm, tok):
    import backend.sync as sync
    big = {"id": "ab-n-big", "title": "x", "message": "m" * 5000}
    assert not saved(push(crm, tok["exec"], "notifications", [big]), "notifications", "ab-n-big")
    ok = {"id": "ab-n-ok", "title": "Lead request", "message": "Need 10 Telugu leads", "targetRole": "Super Admin"}
    assert saved(push(crm, tok["exec"], "notifications", [ok]), "notifications", "ab-n-ok")
    crm.store.set_value(sync.DAILY_QUOTAS, {"notifications:usr-3": {"day": sync._today_ist(), "n": sync.DAILY_LIMITS["notifications"]}})
    assert not saved(push(crm, tok["exec"], "notifications", [{**ok, "id": "ab-n-2"}]), "notifications", "ab-n-2")
    # Marking an existing notification read is not a new one: never limited
    assert saved(push(crm, tok["exec"], "notifications", [{**crm.store.get("notifications", "ab-n-ok"), "read": True}]),
                 "notifications", "ab-n-ok")
    crm.store.set_value(sync.DAILY_QUOTAS, {})


def test_call_count_cannot_be_inflated(crm, tok):
    doc = {"id": "usr-3:2026-12-11", "userId": "usr-3", "date": "2026-12-11", "total": 999999, "byDisposition": {}}
    assert not saved(push(crm, tok["exec"], "callStats", [doc]), "callStats", doc["id"])
    assert saved(push(crm, tok["exec"], "callStats", [{**doc, "total": 120}]), "callStats", doc["id"])


def test_lead_request_limits(crm, tok):
    h = bearer(tok["exec"])
    assert crm.client.post("/api/lead-requests", headers=h, json={"language": "Telugu", "quantity": 10**18}).status_code == 422
    assert crm.client.post("/api/lead-requests", headers=h, json={"language": "Telugu", "quantity": -3}).status_code == 422
    assert crm.client.post("/api/lead-requests", headers=h, json={"language": "Telugu", "quantity": 25}).status_code == 200


def test_user_names_cannot_carry_html(crm, tok):
    res = crm.client.put("/api/users/usr-2", headers=bearer(tok["admin"]), json={"name": 'X<img src=x onerror="alert(1)">'})
    assert res.status_code == 400
    assert crm.client.put("/api/users/usr-2", headers=bearer(tok["admin"]), json={"name": "ABHINAYA M."}).status_code == 200
    crm.client.put("/api/users/usr-2", headers=bearer(tok["admin"]), json={"name": "ABHINAYA M"})


def test_pan_existence_checks_are_limited_per_day(crm, tok):
    import backend.sync as sync
    crm.store.set_value(sync.DAILY_QUOTAS, {"panChecks:usr-3": {"day": sync._today_ist(), "n": sync.DAILY_LIMITS["panChecks"]}})
    assert crm.client.get("/api/sync/pan-check", params={"pan": "ABCDE1234F"}, headers=bearer(tok["exec"])).status_code == 429
    assert crm.client.get("/api/sync/pan-check", params={"pan": "ABCDE1234F"}, headers=bearer(tok["sa"])).status_code == 200
    crm.store.set_value(sync.DAILY_QUOTAS, {})


def test_telegram_alert_only_for_own_teams_sale(crm, tok, monkeypatch):
    import backend.client_info_telegram as cit
    monkeypatch.setattr(cit, "settings", lambda: {"token": "t", "chat_id": "c", "crm_url": ""})
    crm.store.put("sales", "ab-their-sale", {"id": "ab-their-sale", "leadId": "ab-other", "submittedByUserId": "usr-6"})
    res = crm.client.post("/api/client-info/telegram", headers=bearer(tok["exec"]),
                          json={"saleId": "ab-their-sale", "details": {}, "attachmentNames": []})
    assert res.status_code == 403


def test_executive_cannot_change_a_leads_phone(crm, tok):
    own = crm.store.get("leads", "ab-own")
    res = push(crm, tok["exec"], "leads", [{**own, "phone": "9123400002"}])
    assert not saved(res, "leads", "ab-own")
    # The same number written differently is no change
    assert saved(push(crm, tok["exec"], "leads", [{**own, "phone": "+91 91234 00001"}]), "leads", "ab-own")


def test_sale_cannot_be_moved_onto_another_teams_lead(crm, tok):
    sale = crm.store.get("sales", "ab-sale")
    res = push(crm, tok["exec"], "sales", [{**sale, "leadId": "ab-other"}])
    assert not saved(res, "sales", "ab-sale")


def test_spread_out_guessing_meets_an_account_wide_limit_but_the_known_address_stays_open(crm):
    import backend.main as main
    home = "192.0.2.77"
    assert crm.login(ADMIN, ip=home).status_code == 200      # the Admin's usual address
    for i in range(main.ACCOUNT_WIDE_FAILURES):
        crm.login(ADMIN, "wrong-password", ip=f"198.18.{i // 4}.{i % 4}")
    assert crm.login(ADMIN, ip="198.19.0.1").status_code == 429   # a new address is stopped
    assert crm.login(ADMIN, ip=home).status_code == 200           # the real user still signs in


def test_a_phone_added_later_must_not_belong_to_another_lead(crm, tok):
    crm.store.put("leads", "ab-nophone", {"id": "ab-nophone", "assignedToId": "usr-3", "assignedToName": "AJAY"})
    lead = crm.store.get("leads", "ab-nophone")
    assert not saved(push(crm, tok["exec"], "leads", [{**lead, "phone": "9123400002"}]), "leads", "ab-nophone")
    assert saved(push(crm, tok["exec"], "leads", [{**lead, "phone": "9123477777"}]), "leads", "ab-nophone")
