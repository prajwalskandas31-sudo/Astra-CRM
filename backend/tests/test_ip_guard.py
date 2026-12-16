"""IP Guard: with enforcement on, only registered addresses may sign in or use a session; Super Admin exempt."""
from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"
OFFICE = "203.0.113.10"
HOME = "198.51.100.7"


def sa_call(crm, method, path, sa_token, **kw):
    return crm.client.request(method, f"/api/ip-guard{path}", headers={**bearer(sa_token), "x-real-ip": "192.0.2.1"}, **kw)


def exec_id(crm):
    return next(u["id"] for u in crm.store.all("users") if u.get("email") == EXEC)


def test_enforcement_blocks_unregistered_addresses_and_spares_the_super_admin(crm):
    sa = crm.token(SA)
    uid = exec_id(crm)

    # Off: anyone signs in, and the address is kept so the Super Admin can register it
    assert crm.login(EXEC, ip=OFFICE).status_code == 200
    state = sa_call(crm, "GET", "", sa).json()
    row = next(r for r in state["users"] if r["userId"] == uid)
    assert state["enforced"] is False and row["lastSeenIP"] == OFFICE and row["ips"] == []
    assert uid in state["unregisteredActiveUsers"]

    try:
        assert sa_call(crm, "PUT", "/settings", sa, json={"enforced": True}).json()["enforced"] is True
        crm.ip_guard._forget()

        # No registered address: refused, and the refused address is shown to the Super Admin
        res = crm.login(EXEC, ip=OFFICE)
        assert res.status_code == 403 and OFFICE in res.json()["detail"]
        assert next(r for r in sa_call(crm, "GET", "", sa).json()["users"] if r["userId"] == uid)["lastBlockedIP"] == OFFICE

        # Register the last sign-in address in one click, then the office works and home does not
        assert sa_call(crm, "POST", "/register-last-seen", sa).json()["added"] >= 1
        crm.ip_guard._forget()
        ok = crm.login(EXEC, ip=OFFICE)
        assert ok.status_code == 200, ok.text
        assert crm.login(EXEC, ip=HOME).status_code == 403

        # A session carried to another address ends; from the office it keeps working
        tok = ok.json()["access_token"]
        assert crm.client.get("/api/auth/me", headers={**bearer(tok), "x-real-ip": OFFICE}).status_code == 200
        moved = crm.client.get("/api/auth/me", headers={**bearer(tok), "x-real-ip": HOME})
        assert moved.status_code == 401 and HOME in moved.json()["detail"]

        # Ranges work; bad input is refused
        assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "198.51.100.0/24", "label": "Home ISP"}).status_code == 200
        crm.ip_guard._forget()
        assert crm.login(EXEC, ip=HOME).status_code == 200
        assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "not-an-ip"}).status_code == 400

        # Remove one, then all
        state = sa_call(crm, "DELETE", f"/users/{uid}/ips", sa, params={"ip": "198.51.100.0/24"}).json()
        assert [e["ip"] for e in next(r for r in state["users"] if r["userId"] == uid)["ips"]] == [OFFICE]
        state = sa_call(crm, "DELETE", f"/users/{uid}/ips", sa).json()
        assert next(r for r in state["users"] if r["userId"] == uid)["ips"] == []
        crm.ip_guard._forget()
        assert crm.login(EXEC, ip=OFFICE).status_code == 403

        # The Super Admin is never checked, from anywhere
        assert crm.login(SA, ip=HOME).status_code == 200
    finally:
        sa_call(crm, "PUT", "/settings", sa, json={"enforced": False})
        crm.ip_guard._forget()


def test_only_the_super_admin_manages_ip_guard(crm):
    tok = crm.token(EXEC)
    assert crm.client.get("/api/ip-guard", headers=bearer(tok)).status_code == 403
    assert crm.client.put("/api/ip-guard/settings", json={"enforced": True}, headers=bearer(tok)).status_code == 403
