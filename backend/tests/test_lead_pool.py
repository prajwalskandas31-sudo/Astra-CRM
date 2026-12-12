"""The unassigned lead pool and Master Data stay on the server (100,000+ lead dumps): sync leaves the pool out,
counts come from the index, bulk uploads and their duplicate check run on the server."""
import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"   # usr-3
LANG = "PoolQA"                   # a language no other test uses


def lead(i, **extra):
    return {"id": f"pq-{i:04d}", "language": LANG, "phone": f"77{i:08d}", "assignedToId": None,
            "assigned_user_id": None, "assignedToName": "Unassigned", "isUnassigned": True,
            "disposition": "New Lead", "history": [], **extra}


@pytest.fixture(scope="module")
def sa(crm):
    crm.store.put_many("leads", [lead(i) for i in range(50)])
    return crm.token(SA)


def pull(crm, token, since=0, skip="leads"):
    res = crm.client.get(f"/api/sync?collections=leads&since={since}&skipPool={skip}", headers=bearer(token))
    assert res.status_code == 200, res.text
    return res.json()


def ids(body):
    return {d["id"] for d in body["collections"]["leads"]["items"]}


def test_full_pull_leaves_the_pool_out_and_says_how_many(crm, sa):
    body = pull(crm, sa)
    got = ids(body)
    assert not any(i.startswith("pq-") for i in got)
    assert body["collections"]["leads"]["hidden"] == crm.store.count_unowned("leads") >= 50
    # Without skipPool (older browsers) everything still comes
    assert {f"pq-{i:04d}" for i in range(50)} <= ids(pull(crm, sa, skip=""))


def test_incremental_pull_adds_assigned_and_drops_unassigned(crm, sa):
    cursor = pull(crm, sa)["cursor"]
    crm.store.put("leads", "pq-0001", lead(1, assignedToId="usr-3", assigned_user_id="usr-3",
                                           assignedToName="Ajay", isUnassigned=False))
    crm.store.put("leads", "pq-0002", lead(2, disposition="Callback"))   # still unassigned: not sent
    body = pull(crm, sa, since=cursor)
    assert ids(body) == {"pq-0001"} and body["collections"]["leads"]["deleted"] == []
    cursor = body["cursor"]
    crm.store.put("leads", "pq-0001", lead(1))                           # back to the pool
    body = pull(crm, sa, since=cursor)
    assert ids(body) == set() and body["collections"]["leads"]["deleted"] == ["pq-0001"]
    # A lead moved between two users stays in a full view
    crm.store.put("leads", "pq-0003", lead(3, assignedToId="usr-3", assigned_user_id="usr-3", assignedToName="Ajay", isUnassigned=False))
    cursor = pull(crm, sa)["cursor"]
    crm.store.put("leads", "pq-0003", lead(3, assignedToId="usr-2", assigned_user_id="usr-2", assignedToName="B", isUnassigned=False))
    body = pull(crm, sa, since=cursor)
    assert ids(body) == {"pq-0003"} and body["collections"]["leads"]["deleted"] == []


def test_pool_counts_per_language(crm, sa):
    res = crm.client.get("/api/leads/pool", headers=bearer(sa))
    assert res.status_code == 200, res.text
    body = res.json()
    free = [l for l in crm.store.all("leads") if crm.main._is_unassigned_lead(l)]
    assert body["total"] == len(free)
    assert body["byLanguage"][LANG.lower()] == sum(1 for l in free if l.get("language") == LANG)
    assert body["newLeads"] == sum(1 for l in free if l.get("disposition") == "New Lead") < body["total"]
    assert crm.client.get("/api/leads/pool", headers=bearer(crm.token(EXEC))).status_code == 403


def test_bulk_upload_checks_duplicates_on_the_server(crm, sa):
    crm.store.put("masterRecords", "mr-pq", {"id": "mr-pq", "contactPerson": "Old", "phone": "+91 66000 00001", "language": "Hindi"})
    rows = [
        {"contactPerson": "A", "phone": "6600000001", "language": "Hindi"},     # in Master Data (+91 / spaces ignored)
        {"contactPerson": "B", "phone": "7700000004", "language": LANG},        # an existing lead (pq-0004)
        {"contactPerson": "C", "phone": "66000 00002", "language": "Hindi"},    # new
        {"contactPerson": "D", "phone": "916600000002", "language": "Hindi"},   # same number again in this file
        {"contactPerson": "E", "phone": "", "language": "Hindi"},
        {"contactPerson": "F", "phone": "6600000003", "language": ""},
    ]
    res = crm.client.post("/api/leads/bulk-upload", headers=bearer(sa), json={"fileName": "dump.xlsx", "rows": rows})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["added"] == 1
    assert [r["status"] for r in body["results"]] == ["duplicate", "duplicate", "added", "duplicate", "failed", "failed"]
    assert [r.get("reason") for r in body["results"]][:2] == ["Matched Master Data Record", "Matched Existing Lead"]
    assert body["results"][3]["reason"] == "Repeated in This File"
    new = crm.store.get("leads", body["results"][2]["id"])
    assert new["isUnassigned"] and new["disposition"] == "New Lead" and new["sourceFileName"] == "dump.xlsx"
    assert any(m["phone"] == "66000 00002" for m in crm.store.all("masterRecords"))
    # The same file again: everything is now a duplicate
    again = crm.client.post("/api/leads/bulk-upload", headers=bearer(sa), json={"fileName": "dump.xlsx", "rows": rows[2:3]})
    assert again.json()["added"] == 0 and again.json()["results"][0]["reason"] == "Matched Master Data Record"
    assert crm.client.post("/api/leads/bulk-upload", headers=bearer(crm.token(EXEC)),
                           json={"fileName": "x", "rows": rows}).status_code == 403


def test_phone_exists_and_master_paging(crm, sa):
    assert crm.client.get("/api/leads/phone-exists?phone=%2B91%207700000005", headers=bearer(sa)).json() == {"exists": True}
    assert crm.client.get("/api/leads/phone-exists?phone=1234500000", headers=bearer(sa)).json() == {"exists": False}
    res = crm.client.post("/api/master-records", headers=bearer(sa),
                          json={"rows": [{"contactPerson": f"Ref {i}", "phone": f"55{i:08d}", "language": "Tamil"} for i in range(30)]})
    assert res.status_code == 200 and res.json()["added"] == 30
    page = crm.client.get("/api/master-records?limit=10", headers=bearer(sa)).json()
    assert len(page["items"]) == 10 and page["total"] >= 31
    found = crm.client.get("/api/master-records?q=ref%2029", headers=bearer(sa)).json()
    assert [m["contactPerson"] for m in found["items"]] == ["Ref 29"] and found["all"] == page["total"]
    assert crm.client.get("/api/master-records", headers=bearer(crm.token(EXEC))).status_code == 403


def test_pool_leads_of_an_uploaded_file(crm, sa):
    docs = [lead(100 + i, id=f"pf-{i:03d}", sourceFileName="june.xlsx", uploadedAt="2026-06-0%d" % (1 + i % 3),
                 language="Tamil" if i % 2 else "Hindi", contactPerson=f"Person {i}") for i in range(30)]
    docs[0]["disposition"] = "Callback"
    docs.append(lead(200, id="pf-assigned", sourceFileName="june.xlsx", uploadedAt="2026-06-01",
                     assignedToId="usr-3", assigned_user_id="usr-3", assignedToName="Ajay", isUnassigned=False))
    crm.store.put_many("leads", docs)
    files = crm.client.get("/api/leads/pool/files", headers=bearer(sa)).json()["files"]
    june = {f["day"]: f["count"] for f in files if f["name"] == "june.xlsx"}
    assert june == {"2026-06-01": 10, "2026-06-02": 10, "2026-06-03": 10}   # the assigned lead is the browser's

    def get(**params):
        res = crm.client.get("/api/leads/pool/leads", headers=bearer(sa), params={"file": "june.xlsx", **params})
        assert res.status_code == 200, res.text
        return res.json()
    first = get(limit=12)
    assert first["total"] == 30 and len(first["items"]) == 12
    rest = get(offset=12, limit=50)
    assert {d["id"] for d in first["items"]} | {d["id"] for d in rest["items"]} == {f"pf-{i:03d}" for i in range(30)}
    assert get(start="2026-06-02", end="2026-06-02")["total"] == 10
    assert get(language="Tamil")["total"] == 15
    assert [d["id"] for d in get(q="person 7")["items"]] == ["pf-007"]
    assert [d["id"] for d in get(disposition="Callback")["items"]] == ["pf-000"]
    ids = get(idsOnly="true", language="Hindi")
    assert ids["total"] == 15 == len(ids["ids"]) and "pf-000" in ids["ids"]
    assert crm.client.get("/api/leads/pool/leads?file=june.xlsx", headers=bearer(crm.token(EXEC))).status_code == 403


def test_reassign_and_delete_pool_leads_on_the_server(crm, sa):
    crm.store.put_many("leads", [lead(300 + i, id=f"pg-{i}") for i in range(6)])
    before = crm.client.get("/api/leads/pool", headers=bearer(sa)).json()["total"]
    res = crm.client.post("/api/leads/granular-reassign", headers=bearer(sa),
                          json={"leadIds": ["pg-0", "pg-1", "pg-2", "missing"], "targetUserId": "usr-3"})
    assert res.status_code == 200 and "Reassigned 3" in res.json()["message"]
    for i in range(3):
        l = crm.store.get("leads", f"pg-{i}")
        assert (l["assignedToId"], l["assigned_user_id"], l["isUnassigned"]) == ("usr-3", "usr-3", False)
        assert "Granular reassignment" in l["history"][-1]["text"]
    res = crm.client.request("DELETE", "/api/leads/granular-delete", headers=bearer(sa), json={"leadIds": ["pg-3", "pg-4"]})
    assert res.status_code == 200 and "Deleted 2" in res.json()["message"]
    assert crm.client.get("/api/leads/pool", headers=bearer(sa)).json()["total"] == before - 5


def test_a_big_upload_is_one_audit_entry_per_batch(crm, sa):
    rows = [{"contactPerson": f"Bulk {i}", "phone": f"44{i:08d}", "language": "Kannada"} for i in range(600)]
    res = crm.client.post("/api/leads/bulk-upload", headers=bearer(sa), json={"fileName": "audit-bulk.xlsx", "rows": rows})
    assert res.status_code == 200 and res.json()["added"] == 600
    entries = crm.store._rows("SELECT summary, actor_name, collection FROM audit_log WHERE summary LIKE ?", ("%audit-bulk.xlsx%",))
    assert len(entries) == 1
    summary, actor, collection = entries[0]
    assert summary == "Added 600 leads records in one batch from file 'audit-bulk.xlsx'" and collection == "leads" and actor
    # The Master Data records of the same upload are one entry too, and a small upload still logs each record
    assert crm.store._rows("SELECT COUNT(*) FROM audit_log WHERE summary LIKE ?", ("Added 600 masterRecords records%",))[0][0] == 1
    crm.client.post("/api/leads/bulk-upload", headers=bearer(sa), json={"fileName": "small.xlsx", "rows": [
        {"contactPerson": "Solo", "phone": "4300000001", "language": "Kannada"}]})
    assert crm.store._rows("SELECT COUNT(*) FROM audit_log WHERE summary LIKE ?", ("Created leads 'Solo%",))[0][0] == 1
