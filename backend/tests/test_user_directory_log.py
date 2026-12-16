"""User Directory Reports: each change in the User Directory is logged with its Old Value and New Value."""
from backend.tests.conftest import bearer

SA = "superadmin@company.com"
ADMIN = "admin@company.com"
EXEC = "tajayvarma76@gmail.com"
STRONG = "Strong-Pass-123!"


def log(crm, token, **params):
    return crm.client.get("/api/user-directory-log", params=params, headers=bearer(token))


def test_add_edit_status_password_and_delete_are_logged_with_old_and_new_values(crm):
    sa, admin = crm.token(SA), crm.token(ADMIN)
    created = crm.client.post("/api/users", headers=bearer(sa), json={
        "name": "Log Tester", "email": "log.tester@company.com", "password": STRONG, "role": "Executive",
        "mobile": "9876500021", "reportingTo": "Priya Nair", "bankAccountNumber": "111", "aadhaarNumber": "234567890123"})
    assert created.status_code == 200, created.text
    uid = created.json()["id"]

    edited = crm.client.put(f"/api/users/{uid}", headers=bearer(sa), json={
        "mobile": "9876500022", "bankAccountNumber": "222", "aadhaarNumber": "345678901234", "name": "Log Tester"})
    assert edited.status_code == 200, edited.text
    assert crm.client.put(f"/api/users/{uid}/toggle-status", headers=bearer(admin)).status_code == 200
    assert crm.client.put(f"/api/users/{uid}/password", headers=bearer(sa), json={"newPassword": "Another-Pass-456!"}).status_code == 200
    # Saving the form unchanged adds nothing
    assert crm.client.put(f"/api/users/{uid}", headers=bearer(sa), json={"mobile": "9876500022"}).status_code == 200
    assert crm.client.delete(f"/api/users/{uid}", headers=bearer(sa)).status_code == 200

    body = log(crm, admin, userId=uid).json()
    actions = [e["action"] for e in body["entries"]]
    assert actions == ["User deleted", "Password changed", "User deactivated", "User edited", "User added"]
    edit = next(e for e in body["entries"] if e["action"] == "User edited")
    changes = {c["label"]: (c["oldValue"], c["newValue"]) for c in edit["changes"]}
    assert changes == {"Mobile": ("9876500021", "9876500022"), "Bank Account Number": ("111", "222"),
                       "Aadhaar Number": ("XXXX XXXX 0123", "XXXX XXXX 1234")}
    assert edit["byName"] and edit["userName"] == "Log Tester"
    status = next(e for e in body["entries"] if e["action"] == "User deactivated")
    assert status["changes"] == [{"field": "status", "label": "Status", "oldValue": "Active", "newValue": "Inactive"}]
    password = next(e for e in body["entries"] if e["action"] == "Password changed")
    assert "Another-Pass" not in str(password)
    deleted = body["entries"][0]
    assert {"label": "Name", "oldValue": "Log Tester"}.items() <= deleted["changes"][0].items()


def test_only_admins_read_the_log_and_dates_filter_it(crm):
    assert log(crm, crm.token(EXEC)).status_code == 403
    sa = crm.token(SA)
    all_entries = log(crm, sa).json()
    assert log(crm, sa, to="2000-01-01").json()["entries"] == []
    assert log(crm, sa, **{"from": "2026-12-31", "to": "2026-01-01"}).status_code == 400
    assert log(crm, sa, **{"from": "yesterday"}).status_code == 400
    assert all_entries["total"] >= 1


def test_reports_pdf_has_each_users_details_and_change_history(crm):
    from io import BytesIO
    sa = crm.token(SA)
    created = crm.client.post("/api/users", headers=bearer(sa), json={
        "name": "Pdf Person", "email": "pdf.person@company.com", "password": STRONG, "role": "Executive",
        "mobile": "9876500031", "reportingTo": "Priya Nair", "ifscCode": "HDFC0000123"})
    assert created.status_code == 200, created.text
    uid = created.json()["id"]
    assert crm.client.put(f"/api/users/{uid}", headers=bearer(sa), json={"mobile": "9876500032"}).status_code == 200

    res = crm.client.get("/api/user-directory-log/pdf", params={"userId": uid}, headers=bearer(sa))
    assert res.status_code == 200, res.text
    assert res.content.startswith(b"%PDF") and "attachment" in res.headers["content-disposition"]
    try:
        from pypdf import PdfReader
    except ImportError:
        return
    text = "".join(p.extract_text() for p in PdfReader(BytesIO(res.content)).pages)
    for needle in ("Pdf Person", "HDFC0000123", "Change history", "User edited", "9876500031", "9876500032", "User added"):
        assert needle in text, needle

    everyone = crm.client.get("/api/user-directory-log/pdf", headers=bearer(sa))
    assert everyone.status_code == 200 and everyone.content.startswith(b"%PDF")
    assert crm.client.get("/api/user-directory-log/pdf", headers=bearer(crm.token(EXEC))).status_code == 403
    assert crm.client.get("/api/user-directory-log/pdf", params={"userId": "nobody"}, headers=bearer(sa)).status_code == 404
