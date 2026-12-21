"""Leads > Unassigned Leads: the pool listed file-wise with upload-day filters and pages, and picked leads assigned
to one user (each re-checked under the allocation lock, one assignment file per source file)."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"   # usr-3
FILE_A, FILE_B = "UQA alpha.xlsx", "UQA beta.xlsx"


def lead(i, file, day, **extra):
    return {"id": f"uq-{i:04d}", "contactPerson": f"Person {i}", "language": "UqaLang", "phone": f"66{i:08d}",
            "assignedToId": None, "assigned_user_id": None, "assignedToName": "Unassigned", "isUnassigned": True,
            "sourceFileName": file, "sourceFile": file, "batchName": file, "uploadedAt": day,
            "disposition": "New Lead", "history": [], **extra}


@pytest.fixture(scope="module")
def sa(crm):
    docs = [lead(i, FILE_A, "2031-01-05") for i in range(120)] + [lead(200 + i, FILE_B, "2031-01-09") for i in range(30)]
    crm.store.put_many("leads", docs)
    return crm.token(SA)


def get(crm, token, **params):
    return crm.client.get("/api/leads/unassigned", params=params, headers=bearer(token))


def test_lists_file_wise_with_date_range_and_pages(crm, sa):
    body = get(crm, sa, file=FILE_A, limit=50).json()
    assert body["total"] == 120 and len(body["items"]) == 50
    files = {f["name"]: f for f in body["files"]}
    assert files[FILE_A]["count"] == 120 and files[FILE_A]["firstDay"] == "2031-01-05"
    assert files[FILE_B]["count"] == 30
    page3 = get(crm, sa, file=FILE_A, limit=50, offset=100).json()
    assert len(page3["items"]) == 20
    assert not {i["id"] for i in page3["items"]} & {i["id"] for i in body["items"]}
    # Every file, narrowed by upload day
    assert get(crm, sa, start="2031-01-06", end="2031-01-31", q="UqaLang").json()["total"] == 30
    assert get(crm, sa, start="2031-01-01", end="2031-01-05", q="UqaLang").json()["total"] == 120
    assert get(crm, sa, file=FILE_B, idsOnly=True).json()["total"] == 30
    # Search by name or number
    assert get(crm, sa, file=FILE_A, q="Person 7").json()["total"] >= 1
    # Bad dates are refused
    assert get(crm, sa, start="05-01-2031").status_code == 400
    assert get(crm, sa, start="2031-02-01", end="2031-01-01").status_code == 400


def test_assigns_picked_leads_once_and_records_a_file_per_source(crm, sa):
    target = next(u for u in crm.store.all("users") if u.get("email") == EXEC)
    picked = ["uq-0000", "uq-0001", "uq-0200"]
    res = crm.client.post("/api/leads/unassigned/assign", json={"leadIds": picked, "targetUserId": target["id"]}, headers=bearer(sa))
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["assigned"] == 3 and body["skipped"] == 0 and body["files"] == 2
    got = crm.store.get("leads", "uq-0001")
    assert got["assignedToId"] == target["id"] and got["isUnassigned"] is False and "Unassigned Leads" in got["history"][-1]["text"]
    insts = [i for i in crm.store.all("assignmentInstances") if set(i.get("leadIds") or []) & set(picked)]
    assert sorted(i["sourceFileName"] for i in insts) == [FILE_A, FILE_B]
    # Gone from the unassigned list
    assert get(crm, sa, file=FILE_A).json()["total"] == 118
    # Assigning them again (another admin was quicker) skips them: never taken from the new owner
    again = crm.client.post("/api/leads/unassigned/assign", json={"leadIds": picked + ["uq-0002"], "targetUserId": "usr-1"}, headers=bearer(sa)).json()
    assert again["assigned"] == 1 and again["skipped"] == 3
    assert crm.store.get("leads", "uq-0001")["assignedToId"] == target["id"]


def test_refuses_unknown_or_inactive_users_and_other_roles(crm, sa):
    assert crm.client.post("/api/leads/unassigned/assign", json={"leadIds": ["uq-0010"], "targetUserId": "nobody"}, headers=bearer(sa)).status_code == 404
    exec_tok = crm.token(EXEC)
    assert get(crm, exec_tok).status_code == 403
    assert crm.client.post("/api/leads/unassigned/assign", json={"leadIds": ["uq-0010"], "targetUserId": "usr-3"}, headers=bearer(exec_tok)).status_code == 403
    assert crm.store.get("leads", "uq-0010")["isUnassigned"] is True
