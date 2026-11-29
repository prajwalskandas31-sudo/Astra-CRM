"""An Old Client is already in the CRM: their sale can never be sent to Leegality for e-KYC / E-Sign."""
from backend.tests.conftest import bearer

SA = "superadmin@company.com"
BODY = {"clientName": "Sree", "email": "sree@example.com", "phone": "9876543210", "serviceTenure": "3 Months"}


def test_old_client_sale_is_refused_before_leegality_is_called(crm, monkeypatch):
    import backend.leegality as leegality
    called = []
    monkeypatch.setattr(leegality, "_leegality", lambda *a, **k: called.append(a) or (200, {}))
    crm.store.put("sales", "SL-old-es", {"id": "SL-old-es", "clientType": "Old Client", "leadId": "L-old-es"})
    res = crm.client.post("/api/leegality/esign/dispatch", json={"saleId": "SL-old-es", **BODY}, headers=bearer(crm.token(SA)))
    assert res.status_code == 409 and "Old Client" in res.json()["detail"]
    assert called == []


def test_old_client_marked_only_inside_the_client_info_is_refused_too(crm):
    import backend.leegality as leegality
    assert leegality.is_old_client_sale({"fullClientInfo": {"clientType": "Old Client"}})
    assert leegality.is_old_client_sale({"clientInfo": {"clientType": "Old Client"}})
    assert not leegality.is_old_client_sale({"clientType": "New Client", "fullClientInfo": {"clientType": "New Client"}})
    assert not leegality.is_old_client_sale({})
