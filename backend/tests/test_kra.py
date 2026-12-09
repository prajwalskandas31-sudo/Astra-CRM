"""KRA Block: access via Feature Access, team scoping, Trigger KRA and the saved PDF.
CVL KRA is replaced by a fake; nothing leaves the machine."""
import pytest

from backend.tests.conftest import bearer

SA, ADMIN, TL, EXEC = "superadmin@company.com", "admin@company.com", "priya.tl@company.com", "tajayvarma76@gmail.com"

ROWS = [("Name", "SINGH SAURAV SANJAY"), ("PAN", "HQAPS3584N"), ("KRA Name", "NDML - KRA"),
        ("KYC Status", "KYC VALIDATED"), ("KYC Mode", "DIGILOCKER"), ("IPV Flag", "Y")]


@pytest.fixture
def kra(crm):
    for name in ("kraRecords", "kraFiles"):
        crm.store.delete_many(name, [d["id"] for d in crm.store.all(name)])
    for role in ("Team Leader", "Admin"):
        crm.store.delete("rolePermissions", role)
    # Priya's team (usr-3) and someone outside it (usr-6)
    crm.store.put("sales", "SL-kra-1", {"id": "SL-kra-1", "clientName": "Saurav", "panNumber": "HQAPS3584N",
                                        "submittedByUserId": "usr-3", "fullClientInfo": {"clientName": "Singh Saurav Sanjay"}})
    crm.store.put("sales", "SL-kra-2", {"id": "SL-kra-2", "clientName": "Other", "panNumber": "ABCDE1234F",
                                        "submittedByUserId": "usr-6"})
    crm.store.put("sales", "SL-kra-3", {"id": "SL-kra-3", "clientName": "No PAN", "panNumber": "",
                                        "submittedByUserId": "usr-3"})
    return crm.kra


def fake_cvl(kra, monkeypatch):
    monkeypatch.setattr(kra, "fetch_from_cvl", lambda pan: ROWS)


def test_executive_has_no_access_by_default(crm, kra):
    res = crm.client.get("/api/kra/records", headers=bearer(crm.token(EXEC)))
    assert res.status_code == 403


def test_trigger_without_cvl_connection_saves_nothing(crm, kra):
    h = bearer(crm.token(ADMIN))
    listing = crm.client.get("/api/kra/records", headers=h).json()
    assert listing == {"connectorReady": False, "records": []}
    res = crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=h)
    assert res.status_code == 503
    assert "not set up" in res.json()["detail"]
    assert crm.store.all("kraRecords") == []


def test_trigger_saves_pdf_and_lists_it(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    h = bearer(crm.token(ADMIN))
    res = crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=h)
    assert res.status_code == 200, res.text
    record = res.json()
    assert record["pan"] == "HQAPS3584N" and record["kycStatus"] == "KYC VALIDATED" and record["kraName"] == "NDML - KRA"
    # The KRA's Name wins, and the file is saved as the client's Name and PAN
    assert record["clientName"] == "SINGH SAURAV SANJAY" and record["fileName"] == "SINGH_SAURAV_SANJAY_HQAPS3584N.pdf"
    assert "ownerId" not in record

    records = crm.client.get("/api/kra/records", headers=h).json()["records"]
    assert [r["id"] for r in records] == [record["id"]]
    pdf = crm.client.get(f"/api/kra/records/{record['id']}/pdf", headers=h)
    assert pdf.status_code == 200 and pdf.content.startswith(b"%PDF")
    assert record["fileName"] in pdf.headers["content-disposition"]


def test_client_without_valid_pan_is_refused(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    res = crm.client.post("/api/kra/sales/SL-kra-3/trigger", headers=bearer(crm.token(ADMIN)))
    assert res.status_code == 400


def test_feature_access_grant_is_scoped_to_own_team(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    crm.store.put("rolePermissions", "Team Leader", {"id": "Team Leader", "value": {"kra-block": True}})
    h = bearer(crm.token(TL))
    assert crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=h).status_code == 200
    assert crm.client.post("/api/kra/sales/SL-kra-2/trigger", headers=h).status_code == 404

    # The Admin's KRA of the other team's client stays invisible to the Team Leader
    other = crm.client.post("/api/kra/sales/SL-kra-2/trigger", headers=bearer(crm.token(ADMIN))).json()
    mine = crm.client.get("/api/kra/records", headers=h).json()["records"]
    assert [r["saleId"] for r in mine] == ["SL-kra-1"]
    # Downloads are Admin / Super Admin only: the Team Leader views the list but gets no KRA file, theirs or not
    assert crm.client.get(f"/api/kra/records/{mine[0]['id']}/pdf", headers=h).status_code == 403
    assert crm.client.get(f"/api/kra/records/{other['id']}/pdf", headers=h).status_code == 403


def test_kra_is_done_only_once_per_client(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    h = bearer(crm.token(ADMIN))
    assert crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=h).status_code == 200
    calls = []
    monkeypatch.setattr(kra, "fetch_from_cvl", lambda pan: calls.append(pan) or ROWS)
    again = crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=h)
    assert again.status_code == 409 and "only once" in again.json()["detail"]
    # Another sale of the same client (same PAN) is refused too, and CVL is never asked again
    crm.store.put("sales", "SL-kra-4", {"id": "SL-kra-4", "panNumber": "HQAPS3584N", "submittedByUserId": "usr-3"})
    assert crm.client.post("/api/kra/sales/SL-kra-4/trigger", headers=h).status_code == 409
    assert calls == [] and len(crm.store.all("kraRecords")) == 1


def test_old_client_sale_is_not_triggered(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    crm.store.put("sales", "SL-kra-old", {"id": "SL-kra-old", "panNumber": "OLDPC1234A", "clientType": "Old Client",
                                          "submittedByUserId": "usr-3"})
    res = crm.client.post("/api/kra/sales/SL-kra-old/trigger", headers=bearer(crm.token(ADMIN)))
    assert res.status_code == 400 and "New Client" in res.json()["detail"]
    assert crm.store.all("kraRecords") == []


def test_kra_name_is_synced_to_every_record_of_the_client(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    crm.store.put("sales", "SL-kra-1", {"id": "SL-kra-1", "clientName": "Saurav", "contactPerson": "Saurav",
                                        "panNumber": "HQAPS3584N", "leadId": "LD-kra-1", "submittedByUserId": "usr-3",
                                        "fullClientInfo": {"clientName": "Saurav", "panNumber": "HQAPS3584N"}})
    crm.store.put("leads", "LD-kra-1", {"id": "LD-kra-1", "contactPerson": "Saurav",
                                        "clientInfo": {"clientName": "Saurav", "panNumber": "HQAPS3584N"}})
    crm.store.put("paidClients", "paid-kra-1", {"id": "paid-kra-1", "panNumber": "HQAPS3584N", "clientName": "Saurav"})
    crm.store.put("eSignRecords", "es-kra-1", {"id": "es-kra-1", "panNumber": "HQAPS3584N", "clientName": "Saurav"})
    assert crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=bearer(crm.token(ADMIN))).status_code == 200
    name = "SINGH SAURAV SANJAY"
    sale, lead = crm.store.get("sales", "SL-kra-1"), crm.store.get("leads", "LD-kra-1")
    assert sale["clientName"] == sale["contactPerson"] == sale["fullClientInfo"]["clientName"] == name
    assert lead["contactPerson"] == lead["clientInfo"]["clientName"] == name
    assert crm.store.get("paidClients", "paid-kra-1")["clientName"] == name
    assert crm.store.get("eSignRecords", "es-kra-1")["clientName"] == name
    # Another client's records are left alone
    assert crm.store.get("sales", "SL-kra-2")["clientName"] == "Other"


def test_firm_name_of_a_non_individual_is_kept(crm, kra, monkeypatch):
    fake_cvl(kra, monkeypatch)
    crm.store.put("sales", "SL-kra-1", {"id": "SL-kra-1", "clientName": "Acme Traders", "panNumber": "HQAPS3584N",
                                        "submittedByUserId": "usr-3",
                                        "fullClientInfo": {"clientName": "Saurav", "firmName": "Acme Traders",
                                                           "clientCategory": "Non-Individual"}})
    crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=bearer(crm.token(ADMIN)))
    sale = crm.store.get("sales", "SL-kra-1")
    assert sale["clientName"] == "Acme Traders" and sale["fullClientInfo"]["clientName"] == "SINGH SAURAV SANJAY"


NEW_PAN = "NEWPN1234K"


def test_client_information_page_lookup(crm, kra, monkeypatch):
    h = bearer(crm.token(EXEC))   # the executive filling in the page, without the KRA Block
    crm.store.put("leads", "LD-x", {"id": "LD-x", "assignedToId": "usr-3", "contactPerson": "typed name"})
    # Not connected yet: a clear 503 and nothing saved
    res = crm.client.post(f"/api/kra/pan/{NEW_PAN}/lookup?leadId=LD-x", headers=h)
    assert res.status_code == 503 and crm.store.all("kraRecords") == []
    assert crm.client.post("/api/kra/pan/BAD/lookup?leadId=LD-x", headers=h).status_code == 400

    calls = []
    monkeypatch.setattr(kra, "fetch_from_cvl", lambda pan: calls.append(pan) or ROWS)
    res = crm.client.post(f"/api/kra/pan/{NEW_PAN.lower()}/lookup?leadId=LD-x", headers=h)
    assert res.status_code == 200, res.text
    assert res.json() == {"pan": NEW_PAN, "name": "SINGH SAURAV SANJAY", "kycStatus": "KYC VALIDATED", "alreadyDone": False}
    record = crm.store.all("kraRecords")[0]
    assert record["leadId"] == "LD-x" and record["ownerId"] == "usr-3" and record["saleId"] is None
    assert crm.store.get("leads", "LD-x")["contactPerson"] == "SINGH SAURAV SANJAY"
    # Typing the PAN again never asks CVL a second time
    again = crm.client.post(f"/api/kra/pan/{NEW_PAN}/lookup?leadId=LD-x", headers=h).json()
    assert again["alreadyDone"] is True and again["name"] == "SINGH SAURAV SANJAY" and calls == [NEW_PAN]
    # The client's sale then shows it as done in the KRA Block and refuses a second trigger
    crm.store.put("sales", "SL-kra-new", {"id": "SL-kra-new", "panNumber": NEW_PAN, "leadId": "LD-x", "submittedByUserId": "usr-3"})
    assert crm.client.post("/api/kra/sales/SL-kra-new/trigger", headers=bearer(crm.token(ADMIN))).status_code == 409


def test_lookup_never_reaches_someone_elses_client(crm, kra, monkeypatch):
    calls = []
    monkeypatch.setattr(kra, "fetch_from_cvl", lambda pan: calls.append(pan) or ROWS)
    h = bearer(crm.token(EXEC))
    crm.store.put("leads", "LD-mine", {"id": "LD-mine", "assignedToId": "usr-3"})
    crm.store.put("leads", "LD-other", {"id": "LD-other", "assignedToId": "usr-6"})
    # No lead, or a lead outside the user's team: refused
    assert crm.client.post(f"/api/kra/pan/{NEW_PAN}/lookup", headers=h).status_code == 404
    assert crm.client.post(f"/api/kra/pan/{NEW_PAN}/lookup?leadId=LD-other", headers=h).status_code == 404
    # A PAN already on another client's record (ABCDE1234F is on usr-6's sale): refused, nothing renamed
    res = crm.client.post("/api/kra/pan/ABCDE1234F/lookup?leadId=LD-mine", headers=h)
    assert res.status_code == 409 and crm.store.get("sales", "SL-kra-2")["clientName"] == "Other"
    assert calls == [] and crm.store.all("kraRecords") == []


def test_lookups_per_day_are_limited(crm, kra, monkeypatch):
    monkeypatch.setattr(kra, "fetch_from_cvl", lambda pan: ROWS)
    monkeypatch.setattr(kra, "LOOKUPS_PER_USER_PER_DAY", 2)
    kra._lookups.clear()
    h = bearer(crm.token(EXEC))
    crm.store.put("leads", "LD-mine", {"id": "LD-mine", "assignedToId": "usr-3"})
    codes = [crm.client.post(f"/api/kra/pan/LIMIT{i}234K/lookup?leadId=LD-mine", headers=h).status_code for i in range(3)]
    assert codes == [200, 200, 429]


def test_feature_access_can_switch_admin_off(crm, kra):
    crm.store.put("rolePermissions", "Admin", {"id": "Admin", "value": {"kra-block": False}})
    assert crm.client.get("/api/kra/records", headers=bearer(crm.token(ADMIN))).status_code == 403
    assert crm.client.get("/api/kra/records", headers=bearer(crm.token(SA))).status_code == 200


# ---------------------------------------------------------------- CVL KRA connector (fake CVL server)
import base64 as _b64
import json as _json

# A made-up 24-byte key in CVL's base64url form; the real key lives only in the server's backend/.env
AES_KEY = _b64.urlsafe_b64encode(b"crm-test-key-not-real-24").decode().rstrip("=")


def test_encryption_round_trip_matches_cvl_format(kra):
    msg = kra.encrypt(AES_KEY, '{"pan":"HQAPS3584N"}')
    iv, _, body = msg.partition(":")
    assert len(kra._b64url_decode(iv)) == 16 and "=" not in msg and body
    assert kra.decrypt(AES_KEY, f'"{msg}"') == '{"pan":"HQAPS3584N"}'


@pytest.fixture
def cvl_env(kra, monkeypatch):
    for key, value in {"CVL_KRA_API_URL": "https://cvl.test/V3/api", "CVL_KRA_USERNAME": "U", "CVL_KRA_POS_CODE": "POS",
                       "CVL_KRA_PASSWORD": "P", "CVL_KRA_AES_KEY": AES_KEY, "CVL_KRA_API_KEY": "K"}.items():
        monkeypatch.setenv(key, value)
    kra.store.delete("kv", kra.TOKEN_VALUE)
    return kra


def fake_cvl_server(kra, monkeypatch, answers):
    """answers: method -> plain JSON dict CVL would send back (encrypted on the way out)."""
    import httpx
    calls = []

    def post(url, content, timeout, headers):
        method = url.rsplit("/", 1)[1]
        calls.append((method, _json.loads(kra.decrypt(AES_KEY, _json.loads(content))), headers))
        return httpx.Response(200, text=_json.dumps(kra.encrypt(AES_KEY, _json.dumps(answers[method]))))

    monkeypatch.setattr(httpx, "post", post)
    return calls


def test_fetch_from_cvl_gets_a_token_then_the_pan_status(cvl_env, monkeypatch):
    kra = cvl_env
    inq = {"APP_PAN_NO": "HQAPS3584N", "APP_NAME": "SINGH SAURAV SANJAY", "APP_STATUS": "107", "APP_ENTRYDT": "28-01-2019 10:31:01",
           "APP_STATUSDT": "31-01-2019 18:42:57", "APP_MODDT": "30-08-2026 21:00:52", "APP_UPDT_STATUS": "107",
           "APP_KYC_MODE": "5", "APP_IPV_FLAG": "Y", "APP_PER_ADD_PROOF": "31", "APP_COR_ADD_PROOF": "31"}
    calls = fake_cvl_server(kra, monkeypatch, {
        "GetToken": {"success": "1", "token": "TKN", "validity": "20991231000000", "error_code": "", "error_message": ""},
        "GetPanStatus": {"resdtls": _json.dumps({"APP_PAN_INQ": inq}), "error_code": "", "error_message": ""},
    })
    rows = dict(kra.fetch_from_cvl("HQAPS3584N"))
    assert rows["Name"] == "SINGH SAURAV SANJAY" and rows["KRA Name"] == "NDML KRA" and rows["KYC Status"] == "KRA Validated"
    assert rows["KYC Mode"] == "DigiLocker" and rows["IPV Flag"] == "Yes" and rows["PERM ADD Proof"] == "Aadhaar"
    assert rows["Modification Status"] == "Modification Validated"
    token_call, pan_call = calls
    assert token_call[0] == "GetToken" and token_call[1] == {"username": "U", "poscode": "POS", "password": "P"}
    assert token_call[2]["api_key"] == "K" and token_call[2]["User-Agent"] == "CustomUsrAgnt"
    assert pan_call[0] == "GetPanStatus" and pan_call[1] == {"pan": "HQAPS3584N", "poscode": "POS"} and pan_call[2]["Token"] == "TKN"
    # The token is reused until it expires
    kra.fetch_from_cvl("HQAPS3584N")
    assert [c[0] for c in calls] == ["GetToken", "GetPanStatus", "GetPanStatus"]


PAN_OK = {"resdtls": _json.dumps({"APP_PAN_INQ": {"APP_PAN_NO": "HQAPS3584N", "APP_NAME": "SINGH SAURAV SANJAY",
                                                   "APP_STATUS": "107"}}), "error_code": "", "error_message": ""}
TOKEN_OK = {"success": "1", "token": "TKN", "validity": "20991231000000", "error_code": "", "error_message": ""}


def test_the_token_is_shared_through_the_database_not_per_worker(cvl_env, monkeypatch):
    """CVL gives one token at a time: a second worker (empty memory) must reuse it, never log in again."""
    kra = cvl_env
    calls = fake_cvl_server(kra, monkeypatch, {"GetToken": TOKEN_OK, "GetPanStatus": PAN_OK})
    kra.fetch_from_cvl("HQAPS3584N")
    saved = kra.store.get_value(kra.TOKEN_VALUE)
    assert saved["token"] == "TKN" and saved["login"] and "password" not in _json.dumps(saved).lower()
    kra.fetch_from_cvl("HQAPS3584N")
    assert kra.check_login().startswith("token ready")   # the server's test script reuses it too
    assert [c[0] for c in calls] == ["GetToken", "GetPanStatus", "GetPanStatus"]


def test_new_credentials_never_reuse_the_old_token(cvl_env, monkeypatch):
    kra = cvl_env
    calls = fake_cvl_server(kra, monkeypatch, {"GetToken": TOKEN_OK, "GetPanStatus": PAN_OK})
    kra.fetch_from_cvl("HQAPS3584N")
    monkeypatch.setenv("CVL_KRA_USERNAME", "NEWUSER")
    kra.fetch_from_cvl("HQAPS3584N")
    assert [c[0] for c in calls] == ["GetToken", "GetPanStatus", "GetToken", "GetPanStatus"]


def test_duplicate_token_refusal_waits_instead_of_asking_cvl_again(cvl_env, monkeypatch):
    """WEBERR-028: an earlier login's token is still live at CVL. Say when the CRM will retry; do not hammer CVL."""
    kra = cvl_env
    calls = fake_cvl_server(kra, monkeypatch, {"GetToken": {"success": "0", "token": "", "validity": "",
                                                            "error_code": "WEBERR-028", "error_message": "Duplicate request"}})
    with pytest.raises(kra.KraNotAvailable, match="earlier login session.*try again after") as err:
        kra.fetch_from_cvl("HQAPS3584N")
    assert err.value.code == "WEBERR-028"
    with pytest.raises(kra.KraNotAvailable, match="earlier login session"):
        kra.fetch_from_cvl("HQAPS3584N")
    assert [c[0] for c in calls] == ["GetToken"]   # the second lookup did not call CVL at all
    # Once the wait is over, the CRM logs in again by itself
    saved = kra.store.get_value(kra.TOKEN_VALUE)
    saved["lockedUntil"] = "2000-01-01T00:00:00+00:00"
    kra.store.set_value(kra.TOKEN_VALUE, saved)
    calls_ok = fake_cvl_server(kra, monkeypatch, {"GetToken": TOKEN_OK, "GetPanStatus": PAN_OK})
    assert dict(kra.fetch_from_cvl("HQAPS3584N"))["Name"] == "SINGH SAURAV SANJAY"
    assert [c[0] for c in calls_ok] == ["GetToken", "GetPanStatus"]


def test_a_refused_token_is_replaced_once(cvl_env, monkeypatch):
    """WEBERR-020 (CVL no longer accepts the saved token): log in again once and repeat the lookup."""
    import httpx
    kra = cvl_env
    kra.store.set_value(kra.TOKEN_VALUE, {"login": kra._login_id(kra.cvl_settings()), "token": "OLD",
                                          "expires": "2099-01-01T00:00:00+00:00"})
    calls = []

    def post(url, content, timeout, headers):
        method = url.rsplit("/", 1)[1]
        calls.append((method, headers.get("Token")))
        if method == "GetToken":
            answer = {**TOKEN_OK, "token": "NEW"}
        elif headers.get("Token") == "OLD":
            answer = {"resdtls": "", "error_code": "WEBERR-020", "error_message": "Invalid Token"}
        else:
            answer = PAN_OK
        return httpx.Response(200, text=_json.dumps(kra.encrypt(AES_KEY, _json.dumps(answer))))

    monkeypatch.setattr(httpx, "post", post)
    assert dict(kra.fetch_from_cvl("HQAPS3584N"))["Name"] == "SINGH SAURAV SANJAY"
    assert calls == [("GetPanStatus", "OLD"), ("GetToken", None), ("GetPanStatus", "NEW")]
    assert kra.store.get_value(kra.TOKEN_VALUE)["token"] == "NEW"


def test_cvl_errors_are_explained_and_nothing_is_saved(crm, cvl_env, monkeypatch):
    fake_cvl_server(cvl_env, monkeypatch, {
        "GetToken": {"success": "0", "token": "", "validity": "", "error_code": "WEBERR-029", "error_message": "Invalid IP address"}})
    res = crm.client.post("/api/kra/sales/SL-kra-1/trigger", headers=bearer(crm.token(ADMIN)))
    assert res.status_code == 503 and "not whitelisted" in res.json()["detail"]
    assert crm.store.all("kraRecords") == []


def test_unencrypted_cvl_refusal_shows_cvls_error_code(cvl_env, monkeypatch):
    """CVL sends refusals as a plain JSON string (not encrypted): the CRM must still show CVL's reason."""
    import httpx
    kra = cvl_env
    plain = _json.dumps({"success": "0", "token": "", "validity": "", "error_code": "WEBERR-023", "error_message": "Invalid encrypted data"})
    monkeypatch.setattr(httpx, "post", lambda url, content, timeout, headers: httpx.Response(200, text=_json.dumps(plain)))
    with pytest.raises(kra.KraNotAvailable, match="WEBERR-023.*could not decrypt"):
        kra.fetch_from_cvl("HQAPS3584N")


SOAP_URL = "https://cvl.test/CVLPanInquiry.svc"
# Made-up test values (not credentials): one has "&" to prove XML escaping
FAKE_LOGIN_VALUE = "x" + "&" + "1"
FAKE_CVL_TOKEN = "tok" + "3d"


@pytest.fixture
def soap_env(kra, monkeypatch):
    for key, value in {"CVL_KRA_API_URL": SOAP_URL, "CVL_KRA_USERNAME": "U", "CVL_KRA_POS_CODE": "POS", "CVL_KRA_PASSWORD": FAKE_LOGIN_VALUE}.items():
        monkeypatch.setenv(key, value)
    for key in ("CVL_KRA_AES_KEY", "CVL_KRA_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    return kra


def fake_soap_server(monkeypatch, pan_answer):
    import httpx
    calls = []

    def post(url, content, timeout, headers):
        body = content.decode()
        op = headers["SOAPAction"].strip('"').rsplit("/", 1)[1]
        calls.append((url, op, body, headers))
        if op == "GetPassword":
            inner = "&lt;APP_RES_ROOT&gt;&lt;APP_GET_PASS&gt;" + FAKE_CVL_TOKEN + "&lt;/APP_GET_PASS&gt;&lt;/APP_RES_ROOT&gt;"
        else:
            inner = pan_answer.replace("<", "&lt;").replace(">", "&gt;")
        return httpx.Response(200, text=f"<s:Envelope><s:Body><{op}Response><{op}Result>{inner}</{op}Result></{op}Response></s:Body></s:Envelope>")

    monkeypatch.setattr(httpx, "post", post)
    return calls


def test_soap_api_needs_no_aes_or_api_key_and_reads_the_kyc(soap_env, monkeypatch):
    kra = soap_env
    assert kra.uses_soap() and kra.connector_ready()
    calls = fake_soap_server(monkeypatch, "<APP_RES_ROOT><APP_PAN_INQ><APP_PAN_NO>HQAPS3584N</APP_PAN_NO><APP_NAME>SINGH SAURAV</APP_NAME>"
                                          "<APP_STATUS>107</APP_STATUS><APP_STATUSDT>31/01/2019 18:42:57</APP_STATUSDT>"
                                          "<APP_UPDT_STATUS>107</APP_UPDT_STATUS><APP_KYC_MODE>5</APP_KYC_MODE><APP_IPV_FLAG>Y</APP_IPV_FLAG>"
                                          "<APP_UBO_FLAG/><APP_PER_ADD_PROOF>31</APP_PER_ADD_PROOF></APP_PAN_INQ></APP_RES_ROOT>")
    rows = dict(kra.fetch_from_cvl("HQAPS3584N"))
    assert rows["Name"] == "SINGH SAURAV" and rows["KRA Name"] == "NDML KRA" and rows["KYC Status"] == "KRA Validated"
    assert rows["KYC Mode"] == "DigiLocker" and rows["PERM ADD Proof"] == "Aadhaar" and rows["UBO Details"] == ""
    (u1, op1, body1, h1), (u2, op2, body2, h2) = calls
    assert u1 == SOAP_URL and op1 == "GetPassword" and h1["SOAPAction"] == '"https://cvl.test/ICVLPanInquiry/GetPassword"'
    assert "<tns:" + "password>" + FAKE_LOGIN_VALUE.replace("&", "&amp;") + "<" in body1 and 'xmlns:tns="https://cvl.test"' in body1
    pass_key = body1.split("<tns:passKey>")[1].split("<")[0]
    assert op2 == "GetPanStatus" and "<tns:pan>HQAPS3584N</tns:pan>" in body2 and "<tns:userName>U</tns:userName>" in body2
    assert "<tns:posCode>POS</tns:posCode>" in body2 and "<tns:" + "password>" + FAKE_CVL_TOKEN + "<" in body2
    assert f"<tns:passKey>{pass_key}</tns:passKey>" in body2


def test_soap_errors_are_explained(soap_env, monkeypatch):
    kra = soap_env
    fake_soap_server(monkeypatch, "<APP_RES_ROOT><APP_PAN_INQ><ERROR><ERROR_CODE>WEBERR-015</ERROR_CODE>"
                                  "<ERROR_MSG>ACCESS LIMIT EXCEEDED</ERROR_MSG></ERROR></APP_PAN_INQ></APP_RES_ROOT>")
    with pytest.raises(kra.KraNotAvailable, match="WEBERR-015.*access limit"):
        kra.fetch_from_cvl("HQAPS3584N")


def test_json_api_still_needs_its_keys(soap_env, monkeypatch):
    kra = soap_env
    monkeypatch.setenv("CVL_KRA_API_URL", "https://cvl.test/V3/api")
    assert not kra.uses_soap() and not kra.connector_ready()
