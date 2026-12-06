"""A re-assigned lead leaves the previous owner's list and shows only for the new owner."""
from backend.tests.conftest import bearer

ADMIN = "admin@company.com"
EXEC = "tajayvarma76@gmail.com"
EXEC_ID = "usr-3"


def _ids(crm, tok):
    return {l["id"] for l in crm.client.get("/api/leads", headers=bearer(tok)).json()}


def test_reassigned_lead_leaves_source_user(crm):
    admin = next(u for u in crm.store.all("users") if u.get("email") == ADMIN)
    crm.store.put("leads", "lead-rs-1", {
        "id": "lead-rs-1", "contactPerson": "atresh", "phone": "7022463267", "language": "English",
        "disposition": "New Lead", "assignedToId": admin["id"], "assigned_user_id": admin["id"],
        "assignedToName": admin["name"], "assignedToEmail": admin["email"], "isUnassigned": False, "history": [],
    })
    admin_tok, exec_tok, sa_tok = crm.token(ADMIN), crm.token(EXEC), crm.token("superadmin@company.com")
    assert "lead-rs-1" in _ids(crm, admin_tok)

    res = crm.client.post("/api/leads/reassign", headers=bearer(sa_tok),
                          json={"fromUserId": admin["id"], "toUserId": EXEC_ID})
    assert res.status_code == 200, res.text

    lead = crm.store.get("leads", "lead-rs-1")
    executive = crm.store.get("users", EXEC_ID)
    assert lead["assignedToId"] == lead["assigned_user_id"] == EXEC_ID
    assert lead["assignedToEmail"] == executive["email"]
    assert "lead-rs-1" not in _ids(crm, admin_tok)
    assert "lead-rs-1" in _ids(crm, exec_tok)


def test_stale_assigned_user_id_does_not_keep_lead_with_old_owner(crm):
    admin = next(u for u in crm.store.all("users") if u.get("email") == ADMIN)
    # Left by an older re-assignment that only moved assignedToId
    crm.store.put("leads", "lead-rs-2", {
        "id": "lead-rs-2", "contactPerson": "skanda", "assignedToId": EXEC_ID, "assigned_user_id": admin["id"],
        "assignedToName": "someone", "isUnassigned": False, "history": [],
    })
    assert "lead-rs-2" not in _ids(crm, crm.token(ADMIN))
    assert "lead-rs-2" in _ids(crm, crm.token(EXEC))
