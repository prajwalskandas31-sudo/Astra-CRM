"""Report downloads are for Super Admin and Admin only. A user granted a block in Feature Access can still
view it, but every report / document download endpoint answers 403 for them."""
import pytest
from fastapi import HTTPException

from backend.tests.conftest import bearer

SA, ADMIN, EXEC = "superadmin@company.com", "admin@company.com", "tajayvarma76@gmail.com"
EXEC_ID = "usr-3"
FEATURES = ["annexure-a-saas", "audit-reports", "client-master", "extended-service", "invoice-block",
            "kra-block", "payslip-block", "running-account"]
HEX64 = "a" * 64

DOWNLOADS = [
    "/api/annexure-a-saas/some-report/docx",
    "/api/annexure-a-saas/some-report/pdf",
    "/api/audit-reports/client-fee/pdf?period=2026-H1",
    f"/api/client-master/invoices/{HEX64}/pdf",
    "/api/extended-service/assignments/some-assignment/pdf",
    "/api/invoice-block/SL-1/pdf",
    "/api/kra/records/some-record/pdf",
    "/api/payslip/pdf?userId=usr-3&month=2026-06",
    "/api/running-account/pdf?month=2026-06",
]


@pytest.fixture
def exec_with_every_block(crm):
    """The Executive is granted every one of these blocks, so only the download rule can refuse them."""
    crm.store.put("rolePermissions", "Executive", {"id": "Executive", "value": {f: True for f in FEATURES}})
    yield
    crm.store.delete("rolePermissions", "Executive")


def test_only_admin_roles_may_download(crm):
    import backend.auth as auth
    for role in ("Super Admin", "Admin"):
        auth.ensure_can_download({"role": role})
    for role in ("Manager", "Team Leader", "Executive", "Custom Role", None):
        with pytest.raises(HTTPException) as err:
            auth.ensure_can_download({"role": role})
        assert err.value.status_code == 403


@pytest.mark.parametrize("url", DOWNLOADS)
def test_executive_with_feature_access_cannot_download(crm, exec_with_every_block, url):
    res = crm.client.get(url, headers=bearer(crm.token(EXEC)))
    assert res.status_code == 403, res.text
    assert res.json()["detail"] == "Only Admin and Super Admin users can download reports."


@pytest.mark.parametrize("url", DOWNLOADS)
def test_super_admin_is_not_refused_by_the_download_rule(crm, url):
    res = crm.client.get(url, headers=bearer(crm.token(SA)))
    # Missing test records may give 404 / 400 / 409; what matters is that the download rule let them through
    assert res.status_code != 403, res.text


def test_executive_can_still_view_the_block(crm, exec_with_every_block):
    """View-only: the same Executive still reads the Running Account Statement on screen."""
    res = crm.client.get("/api/running-account?month=2026-06", headers=bearer(crm.token(EXEC)))
    assert res.status_code == 200, res.text
