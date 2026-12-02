"""Feature Access: a block the Super Admin grants to a user opens with all of its data and actions, on the
server too (not an empty page). Without the grant, the role defaults apply as before."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"  # usr-3, an Executive
EXEC_ID = "usr-3"


@pytest.fixture
def grant(crm):
    def _grant(**features):
        crm.store.put("rolePermissions", "Executive", {"id": "Executive", "value": features})
    yield _grant
    crm.store.delete("rolePermissions", "Executive")


def get(crm, path, **params):
    return crm.client.get(path, params=params, headers=bearer(crm.token(EXEC)))


@pytest.mark.parametrize("path,params,feature", [
    ("/api/broadcasts", {}, "telegram-control"),
    ("/api/paid-clients", {}, "telegram-control"),
    ("/api/reports", {}, "research-reports"),
    ("/api/salary-block", {"payType": "Commission", "month": "2026-11"}, "salary-block"),
    ("/api/assignment-instances", {}, "lead-reassignment"),
])
def test_granted_block_opens_on_the_server(crm, grant, path, params, feature):
    grant()
    assert get(crm, path, **params).status_code == 403  # an Executive's default
    grant(**{feature: True})
    res = get(crm, path, **params)
    assert res.status_code == 200, res.text


def test_revoking_a_grant_closes_it_again(crm, grant):
    grant(**{"telegram-control": False})
    assert get(crm, "/api/broadcasts").status_code == 403


def pull(crm, collection):
    res = crm.client.get("/api/sync", params={"collections": collection}, headers=bearer(crm.token(EXEC)))
    assert res.status_code == 200, res.text
    return res.json()["collections"][collection]["items"]


def test_granted_block_shows_all_of_its_records(crm, grant):
    crm.store.put("eSignRecords", "es-fa-1", {"id": "es-fa-1", "clientName": "Someone", "leadId": "L-x"})
    crm.store.put("paidClients", "pc-fa-1", {"id": "pc-fa-1", "clientName": "Other team", "submittedByUserId": "usr-6"})
    grant()
    assert not [r for r in pull(crm, "eSignRecords") if r["id"] == "es-fa-1"]       # Admin-only by default
    assert not [r for r in pull(crm, "paidClients") if r["id"] == "pc-fa-1"]        # another team's client
    grant(**{"esign-block": True, "paid-block": True})
    assert [r for r in pull(crm, "eSignRecords") if r["id"] == "es-fa-1"]
    assert [r for r in pull(crm, "paidClients") if r["id"] == "pc-fa-1"]


def test_downloads_stay_admin_only_even_with_the_grant(crm, grant):
    grant(**{"research-reports": True})
    assert get(crm, "/api/reports/folder").status_code == 403


def test_test_sms_and_esign_dispatch_stay_super_admin(crm, grant):
    grant(**{"telegram-control": True, "sale-approvals": True, "esign-block": True})
    tok = bearer(crm.token(EXEC))
    assert crm.client.post("/api/broadcasts/test", json={"segment": "X", "call": "y"}, headers=tok).status_code == 403
    assert crm.client.post("/api/leegality/esign/dispatch", json={"saleId": "S", "clientName": "c", "serviceTenure": "1 Month"},
                           headers=tok).status_code == 403


def test_a_role_switch_applies_to_every_user_of_that_role(crm, grant):
    # Two Executives: switching the block on for the role opens it for both, off closes it for both
    second = crm.token("abhinaya.m@company.com")  # another seeded Executive
    grant(**{"telegram-control": True})
    assert get(crm, "/api/broadcasts").status_code == 200
    assert crm.client.get("/api/broadcasts", headers=bearer(second)).status_code == 200
    grant(**{"telegram-control": False})
    assert crm.client.get("/api/broadcasts", headers=bearer(second)).status_code == 403


def test_role_switches_are_set_by_the_super_admin_only_and_read_per_role(crm, grant):
    sa, ex = bearer(crm.token(SA)), bearer(crm.token(EXEC))

    def push(headers, doc):
        res = crm.client.post("/api/sync", headers=headers, json={"collections": {"rolePermissions": {"upserts": [doc]}}})
        assert res.status_code == 200, res.text
        return res.json()

    assert push(ex, {"id": "Executive", "value": {"salary-block": True}})["rejected"]["rolePermissions"]
    assert push(sa, {"id": "Super Admin", "value": {"dashboard": False}})["rejected"]["rolePermissions"]
    assert push(sa, {"id": "Executive", "value": {"salary-block": "yes"}})["rejected"]["rolePermissions"]
    assert not push(sa, {"id": "Executive", "value": {"salary-block": True}})["rejected"]["rolePermissions"]
    assert not push(sa, {"id": "Manager", "value": {"salary-block": True}})["rejected"]["rolePermissions"]
    # An Executive reads only the Executive switches
    assert [d["id"] for d in pull(crm, "rolePermissions")] == ["Executive"]
    crm.store.delete("rolePermissions", "Manager")
