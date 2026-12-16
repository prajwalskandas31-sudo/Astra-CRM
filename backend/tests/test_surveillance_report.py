"""Compliance > Surveillance Reports: paid clients by e-sign day, Yes / No per step."""
from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"


def seed(crm):
    def client(n, pan, signed_day, **paid_extra):
        info = {"panNumber": pan, "clientName": f"Surv Client {n}", "email": f"surv{n}@example.com", "phone1": f"98100000{n:02d}",
                "serviceName": "NSE Derivatives", "serviceTenure": "3 Months"}
        crm.store.put("sales", f"sv-sale-{n}", {"id": f"sv-sale-{n}", "date": signed_day, "status": "E-Signed & Converted",
                                                "clientType": "New Client", "eSignStatus": "Completed", "eSignedAt": signed_day,
                                                "fullClientInfo": info, **info})
        crm.store.put("paidClients", f"sv-paid-{n}", {"id": f"sv-paid-{n}", "saleId": f"sv-sale-{n}", "panNumber": pan,
                                                      "clientName": info["clientName"], "eSignedAt": f"{signed_day}T10:00:00",
                                                      "serviceStartDate": signed_day, "serviceEndDate": "2099-01-01",
                                                      "status": "Active", **paid_extra})
    client(1, "SURVA1111A", "2026-12-01", segments=["NSE F&O"])
    client(2, "SURVB2222B", "2026-12-10", segments=[], status="Service Expired", serviceEndDate="2026-12-12",
           segmentsBeforeExpiry=["NSE Cash"], telegramDisabledAt="2026-12-12T00:00:00")
    # e-signed but never paid: not listed
    crm.store.put("sales", "sv-sale-3", {"id": "sv-sale-3", "date": "2026-12-05", "eSignStatus": "Completed", "eSignedAt": "2026-12-05",
                                         "panNumber": "SURVC3333C", "clientName": "Surv Unpaid"})
    crm.store.put("kraRecords", "sv-kra-1", {"id": "sv-kra-1", "pan": "SURVA1111A", "saleId": "sv-sale-1",
                                             "kycStatus": "KYC Registered", "fetchedAt": "2026-12-01T09:00:00"})
    with crm.store.update_value("welcomeKitLog", []) as box:
        box[0] = (box[0] or []) + [{"id": "sv-kit-1", "saleId": "sv-sale-1", "sentAt": "2026-12-02T10:00:00", "to": "surv1@example.com"}]


def get(crm, token, **params):
    return crm.client.get("/api/surveillance-reports", params=params, headers=bearer(token))


def test_lists_paid_clients_with_yes_no_and_filters_by_esign_day(crm):
    seed(crm)
    sa = crm.token(SA)
    res = get(crm, sa)
    assert res.status_code == 200, res.text
    rows = {r["clientName"]: r for r in res.json()["rows"] if r["clientName"].startswith("Surv")}
    assert set(rows) == {"Surv Client 1", "Surv Client 2"}
    one, two = rows["Surv Client 1"], rows["Surv Client 2"]
    assert (one["mitc"], one["kra"], one["welcomeKit"], one["serviceEnable"], one["serviceDisable"]) == (True, True, True, True, False)
    assert (two["mitc"], two["kra"], two["welcomeKit"], two["serviceEnable"], two["serviceDisable"]) == (True, False, False, True, True)
    assert one["eSignedOn"] == "2026-12-01" and one["pan"] == "SURVA1111A"

    only = [r["clientName"] for r in get(crm, sa, **{"from": "2026-12-05", "to": "2026-12-31"}).json()["rows"]
            if r["clientName"].startswith("Surv")]
    assert only == ["Surv Client 2"]
    assert get(crm, sa, **{"from": "2026-12-31", "to": "2026-12-01"}).status_code == 400
    assert get(crm, sa, **{"from": "01-12-2026"}).status_code == 400


def test_executive_needs_feature_access(crm):
    assert get(crm, crm.token(EXEC)).status_code == 403
