import re
from email import message_from_bytes

import pytest
from fastapi import HTTPException

from backend.tests.conftest import bearer

EXEC = "tajayvarma76@gmail.com"
DETAILS = {
    "panNumber": "DIXPS0140B", "clientCategory": "Individual", "clientPrefix": "Mr.", "clientName": "Sree <Kumar>",
    "email": "client@example.com", "phone1": "8095819879", "phone2": "", "clientState": "Karnataka",
    "paymentDate": "2026-11-16", "serviceName": "Stock Cash", "serviceTenure": "3 Months",
    "transactionNumbers": ["TXN1", "TXN2"], "grossSales": "5000", "netSales": "4237.29", "gst": "762.71",
    "creditedAccount": "HDFC Bank · A/c 50200012345678 · IFSC HDFC0001234",
    "employeeSharing": {"present": True, "mode": "fixed", "shares": [{"name": "Priya", "employeeCode": "E7", "value": 1000, "amount": 1000}],
                        "totalAmount": 1000, "remaining": 3237.29},
    "paymentModes": [{"mode": "UPI", "amount": 3000}, {"mode": "IMPS", "amount": 2000}],
}


@pytest.fixture
def oc(crm, monkeypatch):
    cit, m, ek = crm.client_info_telegram, crm.old_client_review, crm.email_kit
    monkeypatch.setenv("TELEGRAM_CLIENT_INFO_BOT_TOKEN", "123:abc")
    monkeypatch.setenv("TELEGRAM_CLIENT_INFO_CHAT_ID", "-100555")
    monkeypatch.setenv("CRM_PUBLIC_URL", "http://200.234.32.65:8080/")
    calls, mails = [], []

    def fake_telegram(token, method, **payload):
        calls.append((method, payload))
        return {"message_id": 77, "chat": {"id": -100555}}

    monkeypatch.setattr(cit, "_telegram", fake_telegram)
    monkeypatch.setattr(ek, "_smtp_send", lambda settings, msg: mails.append(msg))
    monkeypatch.setattr(ek, "_save_to_sent", lambda settings, msg: {"savedToSent": True})
    crm.store.set_value(ek.SETTINGS, {"senderEmail": "no-reply@example.com", "smtpHost": "smtp.example.com", "smtpPassword": "x"})
    crm.store.put("companyProfile", "companyName", {"id": "companyName", "value": "Unite Tech"})
    crm.store.put("sales", "SL-OC", {"id": "SL-OC", "submittedByUserId": "usr-3", "leadId": "L-OC", "clientType": "Old Client",
                                     "status": m.STATUS_AWAITING, "stage": m.STAGE_AWAITING})
    crm.store.put("leads", "L-OC", {"id": "L-OC", "assignedToId": "usr-3", "disposition": "Under Review (Old Client)", "history": []})
    return crm, m, calls, mails


def submit(crm, **body):
    payload = {"saleId": "SL-OC", "leadId": "L-OC", "details": DETAILS, "attachmentNames": ["receipt.png"], **body}
    return crm.client.post("/api/client-info/old-client", json=payload, headers=bearer(crm.token(EXEC)))


def link_from(calls):
    text = calls[-1][1]["text"]
    return re.search(r"http://200\.234\.32\.65:8080(/api/client-info/old-client/review/[A-Za-z0-9_-]+)", text).group(1)


def test_submit_posts_every_detail_and_a_review_link_the_submitter_never_gets(oc):
    crm, m, calls, mails = oc
    res = submit(crm)
    assert res.status_code == 200, res.text
    assert "review" not in res.text.lower() and "token" not in res.text.lower()
    method, sent = calls[-1]
    assert method == "sendMessage" and sent["chat_id"] == "-100555"
    for value in ("<b>OLD</b> · Old Client", "HDFC Bank · A/c 50200012345678", "Priya (E7)", "UPI", "IMPS", "DIXPS0140B", "Mr. Sree &lt;Kumar&gt;", "client@example.com", "Karnataka", "TXN1, TXN2",
                  "₹5,000.00", "₹762.71", "receipt.png", "Approve / Decline"):
        assert value in sent["text"], value
    path = link_from(calls)
    assert sent["reply_markup"]["inline_keyboard"][0][0]["url"].endswith(path)
    token = path.rsplit("/", 1)[1]
    assert crm.store.get(m.REVIEWS, token) is None  # only the hash is stored
    assert crm.store.get(m.REVIEWS, m._hash(token))["status"] == "pending"


def test_payment_joining_an_active_subscription_shows_its_expiry_to_the_group_and_the_client(oc):
    crm, m, calls, mails = oc
    submit(crm, details={**DETAILS, "serviceEndDate": "2027-02-10", "expiryInherited": True})
    assert "<b>Service Expiry:</b> 10 Feb 2027 (same as the active subscription)" in calls[-1][1]["text"]
    crm.client.post(f"{link_from(calls)}/approve", data={"reviewer": "Srinivas"})
    body = mails[0].get_body(("plain",)).get_content()
    assert "Your service is valid until 10 Feb 2027." in body


def test_no_expiry_line_when_none_is_sent(oc):
    crm, m, calls, mails = oc
    submit(crm)
    assert "Service Expiry" not in calls[-1][1]["text"]
    crm.client.post(f"{link_from(calls)}/approve", data={"reviewer": "Srinivas"})
    assert "valid until" not in mails[0].get_body(("plain",)).get_content()


def test_submit_rejects_a_bad_client_email(oc):
    crm, *_ = oc
    assert submit(crm, details={**DETAILS, "email": "not-an-email"}).status_code == 400


def test_anyone_with_the_link_approves_and_only_the_invoice_is_emailed(oc):
    crm, m, calls, mails = oc
    submit(crm)
    path = link_from(calls)
    page = crm.client.get(path)  # no sign-in
    assert page.status_code == 200 and "Sree &lt;Kumar&gt;" in page.text and "<Kumar>" not in page.text
    assert "Approve &amp; email invoice" in page.text
    assert page.headers["referrer-policy"] == "no-referrer"

    res = crm.client.post(f"{path}/approve", data={"reviewer": "Srinivas"}, follow_redirects=False)
    assert res.status_code == 303 and res.headers["location"] == f"../{path.rsplit('/', 1)[1]}"
    assert len(mails) == 1
    msg = message_from_bytes(mails[0].as_bytes())
    assert msg["To"] == "client@example.com" and "Invoice HO" in msg["Subject"]
    files = [p for p in msg.walk() if p.get_filename()]
    assert len(files) == 1 and files[0].get_content_type() == "application/pdf"  # no Welcome Kit, no e-KYC
    assert files[0].get_payload(decode=True).startswith(b"%PDF")

    record = crm.store.get(m.REVIEWS, m._hash(path.rsplit("/", 1)[1]))
    assert record["status"] == "approved" and record["decidedBy"] == "Srinivas"
    assert re.fullmatch(r"HO\d{4}\d{3}", record["invoiceNumber"])  # usr-3 has no branch: the fallback series
    sale = crm.store.get("sales", "SL-OC")
    assert sale["status"] == m.STATUS_APPROVED and sale["invoiceNumber"] == record["invoiceNumber"]
    lead = crm.store.get("leads", "L-OC")
    assert lead["disposition"] == "Paid / Converted" and "Srinivas" in lead["history"][-1]["text"]
    assert "Approved" in calls[-1][1]["text"] and calls[-1][1]["reply_parameters"]["message_id"] == 77

    # A second tap changes nothing and sends nothing
    crm.client.post(f"{path}/decline", data={"reviewer": "Someone"})
    crm.client.post(f"{path}/approve", data={"reviewer": "Someone"})
    assert len(mails) == 1 and crm.store.get(m.REVIEWS, record["id"])["status"] == "approved"
    assert "Approved by Srinivas" in crm.client.get(path).text


def test_failed_email_still_approves_and_the_invoice_can_be_resent(oc, monkeypatch):
    crm, m, calls, mails = oc
    submit(crm)
    path = link_from(calls)

    def down(settings, msg):
        raise HTTPException(status_code=502, detail="mail server down")
    monkeypatch.setattr(crm.email_kit, "_smtp_send", down)
    res = crm.client.post(f"{path}/approve", data={"reviewer": "Srinivas"})
    assert res.status_code in (200, 303)
    record = crm.store.get(m.REVIEWS, m._hash(path.rsplit("/", 1)[1]))
    assert record["status"] == "approved" and record["emailError"] and not record.get("emailedTo")
    assert crm.store.get(m.INVOICE_PDFS, record["id"])["data"]
    sale = crm.store.get("sales", "SL-OC")
    assert sale["status"] == m.STATUS_APPROVED and sale["invoiceNumber"] == record["invoiceNumber"]
    assert "mail server down" in sale["invoiceEmailError"]
    assert "not emailed" in crm.client.get(path).text
    failures = crm.store.get_value(crm.email_kit.FAILURES, [])
    assert failures[-1]["reviewId"] == record["id"]

    monkeypatch.setattr(crm.email_kit, "_smtp_send", lambda settings, msg: mails.append(msg))
    res = crm.client.post(f"/api/client-info/old-client/reviews/{record['id']}/resend-invoice", headers=bearer(crm.token("admin@company.com")))
    assert res.status_code == 200, res.text
    record = crm.store.get(m.REVIEWS, record["id"])
    assert record["emailedTo"] and not record.get("emailError") and len(mails) == 1
    assert "invoiceEmailError" not in crm.store.get("sales", "SL-OC")


def test_decline_sends_the_sale_back(oc):
    crm, m, calls, mails = oc
    submit(crm)
    path = link_from(calls)
    crm.client.post(f"{path}/decline", data={"reviewer": "Srinivas", "reason": "Wrong amount"})
    assert not mails
    assert crm.store.get("sales", "SL-OC")["status"] == m.STATUS_DECLINED
    assert "Wrong amount" in calls[-1][1]["text"]
    assert "Declined by Srinivas" in crm.client.get(path).text


def test_unknown_or_malformed_link_is_404(oc):
    crm, *_ = oc
    assert crm.client.get("/api/client-info/old-client/review/" + "a" * 43).status_code == 404
    assert crm.client.post("/api/client-info/old-client/review/x/approve", data={"reviewer": "x"}).status_code == 404


def test_executive_may_create_an_old_client_sale_but_not_move_it(crm):
    from backend.tests.test_sync import push
    tok = crm.token(EXEC)
    sale = {"id": "SL-OC-SYNC", "submittedByUserId": "usr-3", "status": "Old Client - Awaiting Approval",
            "stage": "Awaiting Telegram Approval (Old Client)"}
    assert not push(crm, tok, "sales", [sale])["rejected"]["sales"]
    assert push(crm, tok, "sales", [{**sale, "status": "Old Client - Approved", "stage": "Invoice Emailed"}])["rejected"]["sales"]


def test_old_client_sale_reaches_the_server_while_the_telegram_review_group_is_on(crm, monkeypatch):
    # Regression: with the New Client review group on, a non-Super-Admin's Old Client sale was rejected by sync,
    # so its Telegram approval found no sale and it never counted in the Salary Block.
    from backend.tests.test_sync import push
    monkeypatch.setenv("SALE_REVIEW_BOT_TOKEN", "999:test")
    tok = crm.token(EXEC)
    sale = {"id": "SL-OC-TG", "submittedByUserId": "usr-3", "clientType": "Old Client",
            "status": "Old Client - Awaiting Approval", "stage": "Awaiting Telegram Approval (Old Client)"}
    assert not push(crm, tok, "sales", [sale])["rejected"]["sales"]
    assert crm.store.get("sales", "SL-OC-TG")["status"] == "Old Client - Awaiting Approval"
    # A New Client sale must still go through the review group first
    new_client = {"id": "SL-NC-TG", "submittedByUserId": "usr-3", "status": "Pending Super Admin Review",
                  "stage": "Under Review by Super Admin"}
    assert push(crm, tok, "sales", [new_client])["rejected"]["sales"]


def test_invoice_words_and_numbers(crm):
    inv = crm.invoice
    assert inv.in_words(25000) == "Indian Rupee Twenty-Five Thousand Only"
    assert inv.in_words(150847.46) == "Indian Rupee One Lakh Fifty Thousand Eight Hundred Forty-Seven and Forty-Six Paise Only"
    assert inv.in_words(12345678) == "Indian Rupee One Crore Twenty-Three Lakh Forty-Five Thousand Six Hundred Seventy-Eight Only"
    assert inv.rupees(150847.46) == "₹1,50,847.46"


def test_a_review_cannot_target_someone_elses_sale(oc):
    crm, m, calls, mails = oc
    crm.store.put("sales", "SL-OTHER", {"id": "SL-OTHER", "submittedByUserId": "usr-9", "leadId": "L-X",
                                        "status": "E-Signed & Converted", "stage": "Deal Finalized & Active"})
    assert submit(crm, saleId="SL-OTHER", leadId="L-X").status_code == 403
    assert submit(crm, leadId="L-WRONG").status_code == 403  # own sale, but another lead


def test_approval_leaves_the_crm_alone_when_the_sale_is_not_the_submitters(oc):
    crm, m, calls, mails = oc
    crm.store.delete("sales", "SL-OC")  # not synced yet at submit time: allowed
    submit(crm)
    path = link_from(calls)
    # Before the decision a different, finished sale appears under that id
    crm.store.put("sales", "SL-OC", {"id": "SL-OC", "submittedByUserId": "usr-9", "leadId": "L-OC", "status": "E-Signed & Converted"})
    crm.client.post(f"{path}/approve", data={"reviewer": "Srinivas"})
    assert len(mails) == 1  # the reviewer approved what they saw
    assert crm.store.get("sales", "SL-OC")["status"] == "E-Signed & Converted"
    assert crm.store.get("leads", "L-OC")["disposition"] == "Under Review (Old Client)"


def test_invoice_prints_the_company_state(crm, monkeypatch):
    from datetime import datetime
    inv, lines = crm.invoice, []
    real_para = inv._para
    monkeypatch.setattr(inv, "_para", lambda text, style: lines.append(text) or real_para(text, style))
    crm.store.put("companyProfile", "companyName", {"id": "companyName", "value": "Unite Tech"})
    crm.store.put("companyProfile", "state", {"id": "state", "value": "Gujarat"})
    crm.store.put("companyProfile", "registeredAddress", {"id": "registeredAddress", "value": "219, Sai Vittorio, Surat"})
    pdf = inv.build_pdf({"clientName": "A", "clientState": "Maharashtra", "grossSales": "1180", "netSales": "1000",
                         "gst": "180", "serviceName": "Stock Cash"}, "INV-1", datetime(2026, 11, 19))
    assert pdf.startswith(b"%PDF")
    assert "Gujarat" in lines and "Place Of Supply: Maharashtra (27)" in lines
