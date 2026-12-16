"""Assign Leads by Language runs on the server (12 Dec 2026: clicks in a browser that had not finished loading
were never saved). Exact counts, no lead given twice when two admins click together, clear refusals."""
import threading

import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"   # usr-3
LANG = "QA-Lang"                  # a language no other test uses, so the pool is only these leads


def lead(i, **extra):
    return {"id": f"al-{i:04d}", "language": LANG, "phone": f"98{i:08d}", "assignedToId": None,
            "assigned_user_id": None, "assignedToName": "Unassigned", "isUnassigned": True,
            "disposition": "New Lead", "sourceFileName": "qa.xlsx", "history": [], **extra}


@pytest.fixture(scope="module")
def sa(crm):
    crm.store.put_many("leads", [lead(i) for i in range(300)])
    return crm.token(SA)


def allocate(crm, token, qty, target="usr-3", language=LANG, **extra):
    return crm.client.post("/api/leads/assign-by-language", headers=bearer(token),
                           json={"language": language, "quantity": qty, "targetUserId": target, **extra})


def pool(crm):
    return [l for l in crm.store.all("leads") if l.get("language") == LANG and l.get("isUnassigned")]


def test_assigns_exactly_the_quantity_and_records_the_batch(crm, sa):
    before = len(pool(crm))
    res = allocate(crm, sa, 25)
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["assigned"] == 25 and len(body["leadIds"]) == 25
    assert body["remainingUnassigned"] == before - 25 == len(pool(crm))
    for lid in body["leadIds"]:
        l = crm.store.get("leads", lid)
        assert (l["assignedToId"], l["assigned_user_id"], l["isUnassigned"]) == ("usr-3", "usr-3", False)
        assert l["assignedToRole"] and "Batch size: exactly 25 leads" in l["history"][-1]["text"]
    inst = crm.store.get("assignmentInstances", body["instanceId"])
    assert inst["quantity"] == 25 and sorted(inst["leadIds"]) == sorted(body["leadIds"])


def test_two_admins_at_once_never_get_the_same_lead(crm, sa):
    results = []
    def go():
        results.append(allocate(crm, sa, 40))
    threads = [threading.Thread(target=go) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    ids = [lid for r in results for lid in r.json()["leadIds"]]
    assert all(r.status_code == 200 for r in results)
    assert len(ids) == 160 == len(set(ids))


def test_asking_for_more_than_is_left_assigns_nothing(crm, sa):
    left = len(pool(crm))
    res = allocate(crm, sa, left + 1)
    assert res.status_code == 400 and f"Only {left:,}" in res.json()["detail"]
    assert len(pool(crm)) == left


def test_bad_quantity_unknown_or_inactive_user_are_refused(crm, sa):
    left = len(pool(crm))
    assert allocate(crm, sa, 0).status_code == 400
    assert allocate(crm, sa, 10, target="usr-nobody").status_code == 404
    user = crm.store.get("users", "usr-3")
    crm.store.put("users", "usr-3", {**user, "status": "Inactive"})
    try:
        res = allocate(crm, sa, 5)
        assert res.status_code == 400 and "not active" in res.json()["detail"]
    finally:
        crm.store.put("users", "usr-3", user)
    assert len(pool(crm)) == left


def test_fulfilling_a_request_removes_it_with_the_allocation(crm, sa):
    crm.store.put("leadRequests", "req-qa", {"id": "req-qa", "requestedByUserId": "usr-3", "language": LANG, "quantity": 5})
    res = allocate(crm, sa, 5, requestId="req-qa")
    assert res.status_code == 200 and crm.store.get("leadRequests", "req-qa") is None


def test_an_executive_cannot_allocate(crm, sa):
    left = len(pool(crm))
    res = allocate(crm, crm.token(EXEC), 5)
    assert res.status_code == 403 and len(pool(crm)) == left


SRC_LANG = "QA-SrcLang"   # its own language, so these leads never mix with the pool above


def test_source_file_counts_and_assigns_only_that_files_leads(crm, sa):
    crm.store.put_many("leads", [lead(1000 + i, language=SRC_LANG, sourceFileName="dec-a.xlsx") for i in range(6)]
                       + [lead(1100 + i, language=SRC_LANG, sourceFileName="dec-b.xlsx") for i in range(4)]
                       + [lead(1200 + i, language="QA-Other", sourceFileName="dec-a.xlsx") for i in range(3)])
    counts = crm.client.get("/api/leads/pool/file-languages", params={"file": "dec-a.xlsx"}, headers=bearer(sa))
    assert counts.status_code == 200, counts.text
    assert counts.json()["total"] == 9
    assert counts.json()["byLanguage"] == {SRC_LANG.lower(): 6, "qa-other": 3}

    res = allocate(crm, sa, 4, language=SRC_LANG, sourceFile="dec-b.xlsx")
    assert res.status_code == 200, res.text
    got = [crm.store.get("leads", lid) for lid in res.json()["leadIds"]]
    assert len(got) == 4 and {l["sourceFileName"] for l in got} == {"dec-b.xlsx"}
    assert res.json()["remainingUnassigned"] == 0
    assert "file dec-b.xlsx" in got[0]["history"][-1]["text"]

    # dec-b.xlsx has none left; dec-a.xlsx's leads were not touched
    more = allocate(crm, sa, 1, language=SRC_LANG, sourceFile="dec-b.xlsx")
    assert more.status_code == 400 and "dec-b.xlsx" in more.json()["detail"]
    assert crm.client.get("/api/leads/pool/file-languages", params={"file": "dec-a.xlsx"},
                          headers=bearer(sa)).json()["byLanguage"][SRC_LANG.lower()] == 6
    too_many = allocate(crm, sa, 7, language=SRC_LANG, sourceFile="dec-a.xlsx")
    assert too_many.status_code == 400 and "Only 6" in too_many.json()["detail"]


def test_file_languages_needs_the_lead_screens(crm, sa):
    res = crm.client.get("/api/leads/pool/file-languages", params={"file": "dec-a.xlsx"}, headers=bearer(crm.token(EXEC)))
    assert res.status_code == 403
