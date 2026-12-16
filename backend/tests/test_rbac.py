import secrets

import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
ADMIN = "admin@company.com"
EXEC = "tajayvarma76@gmail.com"
EXEC_ID = "usr-3"
# Generated per run so no credential-shaped literals live in the repo.
STRONG = f"Sp-{secrets.token_hex(8)}"


@pytest.fixture(scope="module")
def tokens(crm):
    return {"sa": crm.token(SA), "admin": crm.token(ADMIN), "exec": crm.token(EXEC)}


def put_user(crm, tok, user_id, body):
    return crm.client.put(f"/api/users/{user_id}", json=body, headers=bearer(tok)).status_code


# ---- Data exposure

def test_no_password_hashes_anywhere(crm, tokens):
    for role in tokens:
        users = crm.client.get("/api/users", headers=bearer(tokens[role])).json()
        assert all("passwordHash" not in u and "password" not in u and "tokenVersion" not in u for u in users)
    me = crm.client.get("/api/auth/me", headers=bearer(tokens["exec"])).json()
    assert "passwordHash" not in me


def test_personal_fields_hidden_from_non_admins(crm, tokens):
    users = crm.client.get("/api/users", headers=bearer(tokens["exec"])).json()
    others = [u for u in users if u["id"] != EXEC_ID]
    assert others and all("bankAccountNumber" not in u and "documents" not in u for u in others)
    admin_view = crm.client.get("/api/users", headers=bearer(tokens["admin"])).json()
    assert any("bankAccountNumber" in u for u in admin_view)


def test_documents_only_for_self_or_admin(crm, tokens):
    assert crm.client.get("/api/users/usr-1/documents", headers=bearer(tokens["exec"])).status_code == 404
    assert crm.client.get(f"/api/users/{EXEC_ID}/documents", headers=bearer(tokens["exec"])).status_code == 200
    assert crm.client.get(f"/api/users/{EXEC_ID}/documents", headers=bearer(tokens["admin"])).status_code == 200


def test_reference_data_requires_login(crm):
    for path in ("/api/dispositions", "/api/custom-roles", "/api/leads", "/api/sales"):
        assert crm.client.get(path).status_code in (401, 403), path


# ---- Privilege escalation

@pytest.mark.parametrize("body", [{"role": "Super Admin"}, {"email": "x@y.z"}, {"name": "ABHINAYA M"}, {"documents": []}])
def test_executive_cannot_change_identity_fields(crm, tokens, body):
    assert put_user(crm, tokens["exec"], EXEC_ID, body) == 403


def test_executive_can_edit_own_contact_details(crm, tokens):
    assert put_user(crm, tokens["exec"], EXEC_ID, {"mobile": "9000000001", "ifscCode": "HDFC0000001"}) == 200


def test_executive_cannot_edit_others(crm, tokens):
    assert put_user(crm, tokens["exec"], "usr-1", {"mobile": "9000000002"}) == 403


def test_admin_limits(crm, tokens):
    admin = tokens["admin"]
    assert put_user(crm, admin, "usr-1", {"mobile": "9000000003"}) == 403
    assert put_user(crm, admin, EXEC_ID, {"role": "Admin"}) == 403
    # The edit form resends unchanged fields; that must not count as a role/email change.
    assert put_user(crm, admin, EXEC_ID, {"role": "Executive", "email": EXEC, "reportingTo": "Priya Nair"}) == 200
    assert crm.client.put("/api/users/usr-1/toggle-status", headers=bearer(admin)).status_code == 403


@pytest.mark.parametrize("method,path,body", [
    ("post", "/api/users", {"name": "x", "mobile": "9111111111", "password": STRONG, "email": "n@x.com"}),
    ("put", "/api/users/usr-1/password", {"newPassword": STRONG}),
    ("post", "/api/sales/x/approve", None),
    ("post", "/api/dispositions", {"name": "x"}),
    ("delete", "/api/users/usr-9", None),
    ("post", "/api/leads/reassign", {"fromUserId": "ALL", "toUserId": EXEC_ID}),
])
def test_executive_blocked_from_admin_actions(crm, tokens, method, path, body):
    kwargs = {"headers": bearer(tokens["exec"])}
    if body is not None:
        kwargs["json"] = body
    assert crm.client.request(method.upper(), path, **kwargs).status_code == 403


def test_leegality_is_super_admin_only(crm, tokens):
    assert crm.client.get("/api/leegality/wallet", headers=bearer(tokens["admin"])).status_code == 403


def test_super_admin_cannot_lock_themselves_out(crm, tokens):
    sa = tokens["sa"]
    assert put_user(crm, sa, "usr-1", {"role": "Admin"}) == 400
    assert crm.client.put("/api/users/usr-1/toggle-status", headers=bearer(sa)).status_code == 400
    assert crm.client.delete("/api/users/usr-1", headers=bearer(sa)).status_code == 400


# ---- Lead visibility

def test_leads_scoped_by_owner_id(crm, tokens):
    crm.store.put_many("leads", [
        {"id": "ld-other", "assignedToId": "usr-2", "assignedToName": "ABHINAYA M", "history": []},
        {"id": "ld-name-collide", "assignedToId": "usr-2", "assignedToName": "AJAY", "history": []},
        {"id": "ld-mine", "assignedToId": EXEC_ID, "assignedToName": "AJAY", "history": []},
        {"id": "ld-legacy", "assignedToName": "AJAY", "history": []},
    ])

    visible = {l["id"] for l in crm.client.get("/api/leads", headers=bearer(tokens["exec"])).json()}
    assert visible == {"ld-mine", "ld-legacy"}
    assert crm.client.post("/api/leads/ld-other/disposition", json={"dispositionName": "Hot"},
                           headers=bearer(tokens["exec"])).status_code == 404
    all_ids = {l["id"] for l in crm.client.get("/api/leads", headers=bearer(tokens["sa"])).json()}
    assert {"ld-other", "ld-mine"} <= all_ids


# ---- Identity uniqueness & password policy

def test_identity_fields_must_be_unique(crm, tokens):
    sa = tokens["sa"]
    base = {"name": "New Person", "mobile": "9000011111", "password": STRONG, "email": "np@x.com", "reportingTo": "x"}
    assert crm.client.post("/api/users", json={**base, "employeeId": "EMP-001"}, headers=bearer(sa)).status_code == 400
    assert crm.client.post("/api/users", json={**base, "email": SA}, headers=bearer(sa)).status_code == 400
    assert crm.client.post("/api/users", json={**base, "name": "akshata"}, headers=bearer(sa)).status_code == 400
    assert crm.client.post("/api/users", json={**base, "mobile": "98765 43210"}, headers=bearer(sa)).status_code == 400
    assert put_user(crm, sa, "usr-4", {"mobile": "9876543210"}) == 400
    assert put_user(crm, sa, "usr-4", {"name": "ANITHA"}) == 400
    assert crm.client.post("/api/users", json=base, headers=bearer(sa)).status_code == 200


@pytest.mark.parametrize("password", ["123456", "short", "password123", "admin123"])
def test_weak_passwords_rejected(crm, tokens, password):
    body = {"name": f"Weak {password}", "mobile": "9222222222", "password": password, "email": f"w{password}@x.com", "reportingTo": "x"}
    assert crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"])).status_code == 400


# ---- Branch assignment

def test_branch_is_saved_on_create_and_set_by_admins_only(crm, tokens):
    body = {"name": "Branch Person", "mobile": "9333333333", "password": STRONG, "email": "bp@x.com",
            "reportingTo": "x", "branchId": "br-hyd"}
    created = crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"]))
    assert created.status_code == 200 and created.json()["branchId"] == "br-hyd"

    assert put_user(crm, tokens["exec"], EXEC_ID, {"branchId": "br-blr"}) == 403
    assert put_user(crm, tokens["admin"], EXEC_ID, {"branchId": "br-blr"}) == 200
    assert crm.store.get("users", EXEC_ID)["branchId"] == "br-blr"


def test_company_assets_are_saved_on_create_and_set_by_admins_only(crm, tokens):
    body = {"name": "Asset Person", "mobile": "9444444444", "password": STRONG, "email": "ap@x.com",
            "reportingTo": "x", "companyAssets": ["ast-1", " ", "ast-2", "ast-1"]}
    created = crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"]))
    assert created.status_code == 200 and created.json()["companyAssets"] == ["ast-1", "ast-2"]

    assert put_user(crm, tokens["exec"], EXEC_ID, {"companyAssets": ["ast-3"]}) == 403
    assert put_user(crm, tokens["admin"], EXEC_ID, {"companyAssets": ["ast-3"]}) == 200
    assert crm.store.get("users", EXEC_ID)["companyAssets"] == ["ast-3"]


def test_company_asset_device_ids_follow_the_users_assets(crm, tokens):
    body = {"name": "Device Person", "mobile": "9444444455", "password": STRONG, "email": "dp@x.com", "reportingTo": "x",
            "companyAssets": ["ast-1", "ast-2"], "companyAssetDeviceIds": {"ast-1": " SN-4471 ", "ast-2": "", "ast-9": "X"}}
    created = crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"]))
    assert created.status_code == 200 and created.json()["companyAssetDeviceIds"] == {"ast-1": "SN-4471"}
    uid = created.json()["id"]

    assert put_user(crm, tokens["admin"], uid, {"companyAssetDeviceIds": {"ast-1": "SN-1", "ast-2": "IMEI-2"}}) == 200
    assert crm.store.get("users", uid)["companyAssetDeviceIds"] == {"ast-1": "SN-1", "ast-2": "IMEI-2"}
    # Taking an asset back drops its ID too
    assert put_user(crm, tokens["admin"], uid, {"companyAssets": ["ast-2"]}) == 200
    assert crm.store.get("users", uid)["companyAssetDeviceIds"] == {"ast-2": "IMEI-2"}
    # Staff cannot change their own; an empty map on a user who never had IDs is no change
    assert put_user(crm, tokens["exec"], EXEC_ID, {"companyAssetDeviceIds": {"ast-3": "MINE"}}) == 403
    assert put_user(crm, tokens["exec"], EXEC_ID, {"mobile": "9000000077", "companyAssetDeviceIds": {}}) == 200


def test_disposition_keeps_its_date_time_picker_setting(crm, tokens):
    created = crm.client.post("/api/dispositions", json={"name": "QA Call Back", "requiresDateTimePicker": True},
                              headers=bearer(tokens["sa"]))
    assert created.status_code == 200 and created.json()["requiresDateTimePicker"] is True
    did = created.json()["id"]
    assert crm.store.get("dispositions", did)["requiresDateTimePicker"] is True
    updated = crm.client.put(f"/api/dispositions/{did}", json={"name": "QA Call Back", "requiresDateTimePicker": False},
                             headers=bearer(tokens["sa"]))
    assert updated.status_code == 200 and crm.store.get("dispositions", did)["requiresDateTimePicker"] is False


# ---- Pay Type

def test_pay_type_saved_and_validated(crm, tokens):
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payType": "Salary plus Incentives"}) == 200
    users = crm.client.get("/api/users", headers=bearer(tokens["sa"])).json()
    assert next(u for u in users if u["id"] == EXEC_ID)["payType"] == "Salary plus Incentives"
    assert put_user(crm, tokens["admin"], EXEC_ID, {"payType": "Commission"}) == 200
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payType": "Bonus"}) == 400
    assert put_user(crm, tokens["exec"], EXEC_ID, {"payType": "Salary"}) == 403


def test_salary_plus_incentive_figures_saved_validated_and_hidden(crm, tokens):
    body = {"payType": "Salary plus Incentives",
            "payDetails": {"fixedSalary": "25000", "targetValue": 300000, "incentivePercent": "2.5", "bogus": 1}}
    assert put_user(crm, tokens["sa"], EXEC_ID, body) == 200
    assert crm.store.get("users", EXEC_ID)["payDetails"] == {"fixedSalary": 25000, "targetValue": 300000, "incentivePercent": 2.5}
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"incentivePercent": 101}}) == 400
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"fixedSalary": -1}}) == 400
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"targetValue": "abc"}}) == 400
    assert put_user(crm, tokens["exec"], EXEC_ID, {"payDetails": {"fixedSalary": 99999}}) == 403
    # Switching to a Pay Type without these figures clears them
    assert put_user(crm, tokens["admin"], EXEC_ID, {"payType": "Commission"}) == 200
    assert crm.store.get("users", EXEC_ID)["payDetails"] == {}


def test_commission_percent_saved_validated_and_scoped_to_commission(crm, tokens):
    body = {"payType": "Commission", "payDetails": {"commissionPercent": "12.5", "fixedSalary": 25000}}
    assert put_user(crm, tokens["sa"], EXEC_ID, body) == 200
    assert crm.store.get("users", EXEC_ID)["payDetails"] == {"commissionPercent": 12.5}
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"commissionPercent": 100.5}}) == 400
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"commissionPercent": -1}}) == 400
    assert put_user(crm, tokens["exec"], EXEC_ID, {"payDetails": {"commissionPercent": 50}}) == 403
    # Switching away from Commission drops the percentage
    assert put_user(crm, tokens["admin"], EXEC_ID, {"payType": "Salary"}) == 200
    assert crm.store.get("users", EXEC_ID)["payDetails"] == {}


def test_salary_pay_type_keeps_fixed_salary_and_target_only(crm, tokens):
    body = {"name": "Salary Person", "mobile": "9555555555", "password": STRONG, "email": "sp@x.com",
            "reportingTo": "x", "payType": "Salary",
            "payDetails": {"fixedSalary": 25000, "targetValue": "100000", "incentivePercent": 5}}
    created = crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"]))
    assert created.status_code == 200
    assert created.json()["payDetails"] == {"fixedSalary": 25000, "targetValue": 100000}

    assert put_user(crm, tokens["admin"], EXEC_ID, {"payType": "Salary", "payDetails": {"fixedSalary": 30000, "targetValue": 90000}}) == 200
    assert crm.store.get("users", EXEC_ID)["payDetails"] == {"fixedSalary": 30000, "targetValue": 90000}
    assert put_user(crm, tokens["sa"], EXEC_ID, {"payDetails": {"targetValue": -5}}) == 400


# ---- Education

def test_education_saved_validated_and_editable_by_admins(crm, tokens):
    tag = secrets.token_hex(3)
    body = {"name": f"Edu Person {tag}", "mobile": f"97{secrets.randbelow(10**8):08d}", "password": STRONG,
            "email": f"edu-{tag}@x.com", "reportingTo": "x", "education": "Graduate"}
    created = crm.client.post("/api/users", json=body, headers=bearer(tokens["sa"]))
    assert created.status_code == 200 and created.json()["education"] == "Graduate"
    bad = crm.client.post("/api/users", json={**body, "name": f"Edu Two {tag}", "mobile": f"96{secrets.randbelow(10**8):08d}", "email": f"edu2-{tag}@x.com",
                                               "education": "PhD"}, headers=bearer(tokens["sa"]))
    assert bad.status_code == 400

    assert put_user(crm, tokens["admin"], EXEC_ID, {"education": "Non-Graduate"}) == 200
    assert crm.store.get("users", EXEC_ID)["education"] == "Non-Graduate"
    assert put_user(crm, tokens["sa"], EXEC_ID, {"education": "Diploma"}) == 400
    assert put_user(crm, tokens["exec"], EXEC_ID, {"education": "Graduate"}) == 403
