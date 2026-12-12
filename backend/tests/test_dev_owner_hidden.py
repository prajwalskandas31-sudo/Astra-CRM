"""The hidden dev-super-admin can be neither seen nor touched by anyone else, a client's own Super Admin
included: its employee documents, NISM certificates, User Directory log, payslip list and staff counts."""
import base64

from backend import user_directory_log
from backend.tests.conftest import bearer
from backend.tests.test_entitlement_gate import SA, dev_token, make_dev_owner

DEV_ID = "usr-devowner"
DOC = {"documentTypeId": "dt-1", "documentName": "PAN", "fileName": "pan.pdf", "fileType": "application/pdf",
       "fileSize": "1 KB", "fileData": "data:application/pdf;base64,QQ=="}
NISM = {"fileName": "nism.pdf", "contentType": "application/pdf", "dataBase64": base64.b64encode(b"%PDF").decode()}


def test_super_admin_cannot_see_or_change_the_owners_employee_documents(crm):
    make_dev_owner(crm)
    sa = bearer(crm.token(SA))
    assert crm.client.get(f"/api/users/{DEV_ID}/documents", headers=sa).status_code == 404
    assert crm.client.post(f"/api/users/{DEV_ID}/documents", json=DOC, headers=sa).status_code == 404
    assert crm.client.delete(f"/api/users/{DEV_ID}/documents/doc-x", headers=sa).status_code == 404
    assert "documents" not in crm.store.get("users", DEV_ID)
    # The owner itself still manages its own documents
    dev = bearer(dev_token(crm)["access_token"])
    assert crm.client.post(f"/api/users/{DEV_ID}/documents", json=DOC, headers=dev).status_code == 200
    assert len(crm.client.get(f"/api/users/{DEV_ID}/documents", headers=dev).json()) == 1


def test_super_admin_cannot_see_or_change_the_owners_nism_documents(crm):
    make_dev_owner(crm)
    sa = bearer(crm.token(SA))
    base = f"/api/users/{DEV_ID}/nism-documents"
    assert crm.client.get(base, headers=sa).status_code == 404
    assert crm.client.post(base, json=NISM, headers=sa).status_code == 404
    assert crm.client.get(f"{base}/nism-{'0' * 24}/file", headers=sa).status_code == 404
    assert crm.client.delete(f"{base}/nism-{'0' * 24}", headers=sa).status_code == 404


def test_user_directory_log_hides_the_owner(crm):
    owner = make_dev_owner(crm)
    sa_user = next(u for u in crm.store.all("users") if u.get("email") == SA)
    user_directory_log.log_password(owner, owner)                    # done TO the owner
    user_directory_log.log_password(sa_user, owner)                  # done BY the owner
    entries = crm.client.get("/api/user-directory-log", headers=bearer(crm.token(SA))).json()["entries"]
    assert all(e["userId"] != DEV_ID for e in entries)
    assert all(e["byRole"] != "Dev Super Admin" for e in entries)
    assert any(e["byId"] == DEV_ID and e["byRole"] == "Super Admin" for e in entries)
    # The owner sees everything, unmasked
    dev = bearer(dev_token(crm)["access_token"])
    mine = crm.client.get("/api/user-directory-log", headers=dev).json()["entries"]
    assert any(e["userId"] == DEV_ID for e in mine)


def test_owner_is_not_staff_in_payslips(crm):
    make_dev_owner(crm)
    sa = bearer(crm.token(SA))
    res = crm.client.get("/api/payslip/employees", headers=sa)
    assert res.status_code == 200, res.text
    assert all(e["userId"] != DEV_ID for e in res.json()["employees"])
    assert crm.client.get("/api/payslip", params={"userId": DEV_ID, "month": "2026-11"},
                          headers=sa).status_code == 404
