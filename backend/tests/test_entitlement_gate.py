"""SaaS kill switch on the CRM side: the entitlement gate, the dev-super-admin bypass, and the
hidden-owner guarantees (filtered from lists, presented as Super Admin, untouchable by clients)."""
import types

import backend.auth as auth
from backend.tests.conftest import bearer

SA = "superadmin@company.com"   # a seeded Super Admin (the client's own top admin)
DEV_EMAIL = "devowner@vendor.local"
DEV_PASS = "Dev-Owner-Pass-9x!"


def make_dev_owner(crm):
    u = {"id": "usr-devowner", "name": "Vendor", "mobile": "9111111111", "role": auth.DEV_SUPER_ADMIN,
         "email": DEV_EMAIL, "status": "Active", "tokenVersion": 0, "employeeId": "DEV-TEST", "reportingTo": ""}
    auth.set_user_password(u, DEV_PASS)
    crm.store.put("users", u["id"], u)
    return u


def dev_token(crm):
    make_dev_owner(crm)
    res = crm.client.post("/api/auth/login", json={"email": DEV_EMAIL, "password": DEV_PASS},
                          headers={"x-real-ip": "10.9.9.9"})
    assert res.status_code == 200, res.text
    return res.json()


def set_suspended(crm, on, message="Payment overdue"):
    """Force the entitlement decision, as if the Control Plane had this status."""
    if on:
        crm.main.entitlement.decision = lambda: types.SimpleNamespace(locked=True, status="suspended", message=message)
        crm.main.entitlement.status_for_client = lambda: {"suspended": True, "status": "suspended",
                                                          "message": message, "enrolled": True}
    else:
        crm.main.entitlement.decision = lambda: types.SimpleNamespace(locked=False, status="active", message="")
        crm.main.entitlement.status_for_client = lambda: {"suspended": False, "status": "active",
                                                          "message": "", "enrolled": True}


# ----------------------------------------------------------------- the gate

def test_not_enrolled_never_blocks(crm):
    # Default: no CONTROL_PLANE_* env -> not enrolled -> every request behaves as before.
    assert crm.main.entitlement.decision().reason == "not-enrolled"
    assert crm.client.get("/api/users", headers=bearer(crm.token(SA))).status_code == 200


def test_suspended_blocks_everyone_but_keeps_login_and_status_open(crm):
    set_suspended(crm, True)
    try:
        # A normal Super Admin is locked out of the app
        r = crm.client.get("/api/users", headers=bearer(crm.token(SA)))
        assert r.status_code == 503 and r.json()["suspended"] is True and "overdue" in r.json()["message"].lower()
        # But login and the public status stay reachable (so the owner can get in, and the lock screen can render)
        assert crm.client.post("/api/auth/login", json={"email": SA, "password": crm.creds[SA]},
                               headers={"x-real-ip": "10.1.1.1"}).status_code == 200
        st = crm.client.get("/api/service-status").json()
        assert st["suspended"] is True and st["bypass"] is False and "overdue" in st["message"].lower()
    finally:
        set_suspended(crm, False)


def test_dev_owner_bypasses_suspension(crm):
    tok = dev_token(crm)["access_token"]
    set_suspended(crm, True)
    try:
        assert crm.client.get("/api/users", headers=bearer(tok)).status_code == 200
        assert crm.client.get("/api/service-status", headers=bearer(tok)).json()["bypass"] is True
    finally:
        set_suspended(crm, False)


# ----------------------------------------------------------------- the hidden owner

def test_dev_owner_is_presented_as_super_admin(crm):
    body = dev_token(crm)
    assert body["user"]["role"] == "Super Admin"       # never leaks the real role name
    me = crm.client.get("/api/auth/me", headers=bearer(body["access_token"]))
    assert me.json()["role"] == "Super Admin"


def test_dev_owner_hidden_from_user_list_for_clients_but_visible_to_itself(crm):
    make_dev_owner(crm)
    client_view = crm.client.get("/api/users", headers=bearer(crm.token(SA))).json()
    assert all(u["id"] != "usr-devowner" for u in client_view)
    own_view = crm.client.get("/api/users", headers=bearer(dev_token(crm)["access_token"])).json()
    assert any(u["id"] == "usr-devowner" for u in own_view)


def test_client_cannot_create_or_grant_the_dev_role(crm):
    h = bearer(crm.token(SA))
    res = crm.client.post("/api/users", headers=h, json={
        "name": "Sneaky", "email": "sneaky@company.com", "password": "Strong-Pass-123!",
        "role": auth.DEV_SUPER_ADMIN, "mobile": "9876500099"})
    assert res.status_code == 400
    # And cannot promote an existing user into it
    made = crm.client.post("/api/users", headers=h, json={
        "name": "Normal", "email": "normal@company.com", "password": "Strong-Pass-123!",
        "role": "Executive", "mobile": "9876500088", "reportingTo": "Sreenivasulu"})
    uid = made.json()["id"]
    assert crm.client.put(f"/api/users/{uid}", headers=h,
                          json={"role": auth.DEV_SUPER_ADMIN}).status_code == 400


def test_client_super_admin_cannot_touch_the_dev_owner(crm):
    make_dev_owner(crm)
    h = bearer(crm.token(SA))
    # Every management action answers 404 (existence stays hidden)
    assert crm.client.put("/api/users/usr-devowner", headers=h, json={"name": "Hacked"}).status_code == 404
    assert crm.client.put("/api/users/usr-devowner/toggle-status", headers=h).status_code == 404
    assert crm.client.put("/api/users/usr-devowner/password", headers=h,
                          json={"newPassword": "Strong-Pass-123!"}).status_code == 404
    assert crm.client.delete("/api/users/usr-devowner", headers=h).status_code == 404
