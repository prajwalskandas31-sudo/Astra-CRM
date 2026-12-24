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


def test_a_local_lan_address_is_refused_because_the_server_never_sees_it(crm):
    """The 17 Dec incident: 192.168.88.49 (the PC's address from ipconfig) was registered, but every request arrives
    from the office's public address, so the entry could never restrict anyone. It is refused with the reason."""
    sa = crm.token(SA)
    uid = exec_id(crm)
    for bad in ("192.168.88.49", "10.0.0.5", "172.16.4.2", "100.64.1.1", "127.0.0.1", "169.254.3.3", "192.168.0.0/24"):
        res = sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": bad})
        assert res.status_code == 400 and "public IPv4" in res.json()["detail"], (bad, res.text)
    # IPv4 only, and no range wide enough to let almost anyone in
    assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "2001:db8::1"}).status_code == 400
    assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "0.0.0.0/0"}).status_code == 400
    assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "106.0.0.0/8"}).status_code == 400
    assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": "106.51.208.0/20"}).status_code == 200
    state = sa_call(crm, "DELETE", f"/users/{uid}/ips", sa).json()
    assert next(r for r in state["users"] if r["userId"] == uid)["ips"] == []


def test_lan_addresses_are_accepted_when_the_server_itself_is_reached_over_a_lan(crm):
    sa = crm.token(SA)
    uid = exec_id(crm)
    res = crm.client.post(f"/api/ip-guard/users/{uid}/ips", json={"ip": "192.168.1.20"},
                          headers={**bearer(sa), "x-real-ip": "192.168.1.5"})
    assert res.status_code == 200, res.text
    sa_call(crm, "DELETE", f"/users/{uid}/ips", sa)


def test_switching_to_another_network_is_refused_at_sign_in_and_ends_the_open_session(crm):
    sa = crm.token(SA)
    uid = exec_id(crm)
    try:
        assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": OFFICE}).status_code == 200
        sa_call(crm, "PUT", "/settings", sa, json={"enforced": True})
        crm.ip_guard._forget()
        ok = crm.login(EXEC, ip=OFFICE)
        assert ok.status_code == 200, ok.text
        tok = ok.json()["access_token"]
        mobile = "49.37.242.190"   # same laptop, now on a phone hotspot
        assert crm.client.get("/api/auth/me", headers={**bearer(tok), "x-real-ip": mobile}).status_code == 401
        res = crm.login(EXEC, ip=mobile)
        assert res.status_code == 403 and mobile in res.json()["detail"]
        assert crm.client.get("/api/auth/me", headers={**bearer(tok), "x-real-ip": OFFICE}).status_code == 200
    finally:
        sa_call(crm, "PUT", "/settings", sa, json={"enforced": False})
        sa_call(crm, "DELETE", f"/users/{uid}/ips", sa)
        crm.ip_guard._forget()


def test_a_registered_ip_restricts_the_user_even_with_the_switch_off(crm):
    """The 22 Dec incident: 106.51.209.168 was registered for a user while the switch was off, and she then signed in
    from another network (223.181.119.19). Registering an IP now restricts that user at once; the switch only decides
    whether users with NO registered IP are blocked."""
    sa = crm.token(SA)
    uid = exec_id(crm)
    office, other = "106.51.209.168", "223.181.119.19"
    try:
        assert sa_call(crm, "GET", "", sa).json()["enforced"] is False
        ok = crm.login(EXEC, ip=other)                       # nothing registered yet: anywhere is fine
        assert ok.status_code == 200
        tok = ok.json()["access_token"]
        assert sa_call(crm, "POST", f"/users/{uid}/ips", sa, json={"ip": office}).status_code == 200
        crm.ip_guard._forget()
        res = crm.login(EXEC, ip=other)                      # another network: refused, switch still off
        assert res.status_code == 403 and other in res.json()["detail"]
        moved = crm.client.get("/api/auth/me", headers={**bearer(tok), "x-real-ip": other})
        assert moved.status_code == 401                      # the open session on the other network ends
        assert crm.login(EXEC, ip=office).status_code == 200  # the registered office address works
        # Other users with no registered IP are untouched while the switch is off
        assert crm.login("abhinaya.m@company.com", ip=other).status_code == 200
    finally:
        sa_call(crm, "DELETE", f"/users/{uid}/ips", sa)
        crm.ip_guard._forget()
    assert crm.login(EXEC, ip=other).status_code == 200      # IP removed: unrestricted again
