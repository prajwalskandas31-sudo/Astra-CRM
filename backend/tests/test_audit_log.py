"""Audit Logs (dev-super-admin only): every saved change field by field, sign-in / sign-out, downloads, refusals;
secrets never stored; nobody else can even see the screen exists; entries older than a year are removed."""
from datetime import datetime, timedelta, timezone

from backend.tests.conftest import bearer
from backend.tests.test_entitlement_gate import dev_token

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"


def entries(crm, dev, **params):
    res = crm.client.get("/api/audit-logs", headers=bearer(dev), params={"limit": 500, **params})
    assert res.status_code == 200, res.text
    return res.json()["items"]


def test_only_the_dev_owner_can_see_the_logs(crm):
    sa = crm.token(SA)
    ex = crm.token(EXEC)
    for tok in (sa, ex):
        assert crm.client.get("/api/audit-logs/access", headers=bearer(tok)).status_code == 404
        assert crm.client.get("/api/audit-logs", headers=bearer(tok)).status_code == 404
        assert crm.client.get("/api/audit-logs/export.csv", headers=bearer(tok)).status_code == 404
    dev = dev_token(crm)["access_token"]
    assert crm.client.get("/api/audit-logs/access", headers=bearer(dev)).json()["retentionDays"] == 365


def test_sign_in_failed_sign_in_and_sign_out_are_recorded(crm):
    dev = dev_token(crm)["access_token"]
    bad = crm.login(EXEC, password="wrong-password", ip="10.77.0.1")
    assert bad.status_code == 401
    crm.login("nobody@nowhere.test", password="x", ip="10.77.0.2")
    tok = crm.token(EXEC)
    assert crm.client.post("/api/auth/logout", headers=bearer(tok)).status_code == 200
    log = entries(crm, dev)
    failed = [e for e in log if e["action"] == "login_failed"]
    assert any(e["actor_id"] == "usr-3" and e["ip"] == "10.77.0.1" for e in failed)
    assert any("nobody@nowhere.test" in e["summary"] and "no such user" in e["summary"] for e in failed)
    assert any(e["action"] == "login" and e["actor_id"] == "usr-3" for e in log)
    assert any(e["action"] == "logout" and e["actor_id"] == "usr-3" for e in log)
    assert all("wrong-password" not in (e["summary"] + str(e["changes"])) for e in log)


def test_record_changes_keep_who_old_and_new_values(crm):
    dev = dev_token(crm)["access_token"]
    sa = crm.token(SA)
    crm.store.put_many("leads", [{"id": "aud-1", "name": "Ravi", "language": "AudLang", "phone": "9000000001",
                                  "assignedToId": None, "isUnassigned": True, "disposition": "New Lead", "history": []}])
    res = crm.client.post("/api/leads/assign-by-language", headers=bearer(sa),
                          json={"language": "AudLang", "quantity": 1, "targetUserId": "usr-3"})
    assert res.status_code == 200, res.text
    log = entries(crm, dev, record="aud-1")
    created = [e for e in log if e["action"] == "create"]
    assert created and created[0]["actor_name"] == "System"       # written outside any request
    update = [e for e in log if e["action"] == "update"][0]
    assert update["actor_role"] == "Super Admin" and update["path"].startswith("/api/leads/assign-by-language")
    assert update["user_agent"] and update["request_id"]
    changed = {c["field"]: c for c in update["changes"]}
    assert changed["assignedToId"]["old"] is None and changed["assignedToId"]["new"] == "usr-3"
    assert changed["isUnassigned"] == {"field": "isUnassigned", "old": True, "new": False}
    assert "added" in changed["history"]          # appended history lines only, not the whole list
    # the request itself is logged too, with its result
    req = entries(crm, dev, action="request")
    assert any(e["request_id"] == update["request_id"] and e["status"] == 200 for e in req)


def test_secrets_are_never_stored_but_their_change_is(crm):
    dev = dev_token(crm)["access_token"]
    user = crm.store.get("users", "usr-3")
    crm.store.put("users", "usr-3", {**user, "passwordHash": "NEW-HASH-VALUE", "apiKey": "sk-live-123"})
    crm.store.set_value("emailSettings", {"host": "smtp.x", "password": "SMTP-SECRET"})
    crm.store.set_value("cvlKraToken", "KRA-TOKEN-VALUE")
    crm.store.set_value("telegramOffsets", {"a": 1})   # internal counter: not logged
    text = str(entries(crm, dev))
    for secret in ("NEW-HASH-VALUE", "sk-live-123", "SMTP-SECRET", "KRA-TOKEN-VALUE"):
        assert secret not in text
    upd = [e for e in entries(crm, dev, record="usr-3") if e["action"] == "update"][0]
    assert {"field": "passwordHash", "old": "[hidden]", "new": "[hidden, changed]"} in upd["changes"]
    assert entries(crm, dev, record="cvlKraToken") and not entries(crm, dev, record="telegramOffsets")
    crm.store.put("users", "usr-3", user)   # the other tests sign in as this user


def test_deletes_downloads_refusals_and_screen_views(crm):
    dev = dev_token(crm)["access_token"]
    ex = crm.token(EXEC)
    crm.store.put("dispositions", "aud-d", {"id": "aud-d", "name": "Call later"})
    crm.store.delete("dispositions", "aud-d")
    deleted = [e for e in entries(crm, dev, record="aud-d") if e["action"] == "delete"][0]
    assert {"field": "name", "old": "Call later"} in deleted["changes"]
    # an Executive opening the audit API is refused (404 here) and opening a screen is logged
    crm.client.post("/api/audit/event", headers=bearer(ex), json={"action": "view", "screen": "Lead Summary"})
    crm.client.post("/api/audit/event", headers=bearer(ex), json={"action": "download", "screen": "Paid Block",
                                                                   "detail": "paid-clients.xlsx (120 rows)"})
    log = entries(crm, dev, actor="usr-3")
    assert any(e["action"] == "view" and "Lead Summary" in e["summary"] for e in log)
    assert any(e["action"] == "download" and "paid-clients.xlsx" in e["summary"] for e in log)
    assert crm.client.post("/api/audit/event", headers=bearer(ex), json={"action": "hack"}).status_code == 422
    # exporting the log is itself logged as a download
    res = crm.client.get("/api/audit-logs/export.csv", headers=bearer(dev), params={"actor": "usr-3"})
    assert res.status_code == 200 and "Lead Summary" in res.text
    assert any(e["action"] == "download" and "export.csv" in e["path"] for e in entries(crm, dev, action="download"))


def test_filters_and_paging(crm):
    dev = dev_token(crm)["access_token"]
    first = crm.client.get("/api/audit-logs", headers=bearer(dev), params={"limit": 3}).json()
    assert len(first["items"]) == 3 and first["more"]
    older = crm.client.get("/api/audit-logs", headers=bearer(dev),
                           params={"limit": 3, "before_id": first["items"][-1]["id"]}).json()["items"]
    assert older and older[0]["id"] < first["items"][-1]["id"]
    assert all("ravi" in (e["summary"] + str(e["changes"])).lower() for e in entries(crm, dev, q="Ravi"))
    opts = crm.client.get("/api/audit-logs/options", headers=bearer(dev)).json()
    assert "leads" in opts["collections"] and any(u["id"] == "usr-3" for u in opts["users"])


def test_entries_older_than_a_year_are_removed(crm):
    dev = dev_token(crm)["access_token"]
    crm.audit.record("client", "old entry marker")
    old = (datetime.now(timezone.utc) - timedelta(days=400)).isoformat(timespec="milliseconds")
    db = crm.store.backend()
    with crm.store.transaction():
        with crm.store._conn() as conn:
            conn.execute(db.sql("UPDATE audit_log SET at = ? WHERE summary = ?"), (old, "old entry marker"))
    assert crm.audit.prune() >= 1
    assert not entries(crm, dev, q="old entry marker")
