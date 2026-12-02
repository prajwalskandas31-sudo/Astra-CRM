"""Old Client "Send to Telegram Review" through the Client Information review bot (@Client_info_page_updates_bot):
every detail, marked OLD, with Approve / Reject buttons; Approve emails only the invoice and never starts e-Sign."""
import base64

import pytest

from backend.tests.conftest import bearer
from backend.tests.test_old_client_review import DETAILS

EXEC = "tajayvarma76@gmail.com"  # usr-3
GROUP = -1001234567890
PNG = "data:image/png;base64," + base64.b64encode(b"\x89PNG fake").decode()


@pytest.fixture
def ocb(crm, monkeypatch):
    from backend import sale_review as sr, old_client_review as m, email_kit as ek
    monkeypatch.setenv("SALE_REVIEW_BOT_TOKEN", "999:test")
    monkeypatch.setenv("SALE_REVIEW_CHAT_ID", str(GROUP))
    monkeypatch.delenv("TELEGRAM_CLIENT_INFO_BOT_TOKEN", raising=False)
    for key in (sr.OLD_FILES, sr.MIGRATED):
        crm.store.delete("kv", key)
    crm.store.delete("sales", "SL-OCB")  # the database is shared by the tests of this module
    calls, mails = [], []

    def fake(method, timeout=20, files=None, **payload):
        calls.append((method, payload, files))
        return {"message_id": 501} if method in ("sendMessage", "sendDocument") else True

    monkeypatch.setattr(sr, "_telegram", fake)
    monkeypatch.setattr(ek, "_smtp_send", lambda settings, msg: mails.append(msg))
    monkeypatch.setattr(ek, "_save_to_sent", lambda settings, msg: {"savedToSent": True})
    crm.store.set_value(ek.SETTINGS, {"senderEmail": "no-reply@example.com", "smtpHost": "smtp.example.com", "smtpPassword": "x"})
    crm.store.put("leads", "L-OCB", {"id": "L-OCB", "assignedToId": "usr-3", "disposition": "Under Review (Old Client)", "history": []})
    return crm, sr, m, calls, mails


def put_sale(crm, m, **extra):
    crm.store.put("sales", "SL-OCB", {"id": "SL-OCB", "submittedByUserId": "usr-3", "leadId": "L-OCB", "clientType": "Old Client",
                                      "status": m.STATUS_AWAITING, "stage": m.STAGE_AWAITING, "clientName": "Sree", **extra})


def submit(crm):
    res = crm.client.post("/api/client-info/old-client", json={"saleId": "SL-OCB", "leadId": "L-OCB", "details": DETAILS,
                                                               "attachmentNames": ["receipt.png"]},
                          headers=bearer(crm.token(EXEC)))
    assert res.status_code == 200, res.text
    return res.json()


def press(sr, calls, approve=True, chat_id=GROUP):
    key = next(b["callback_data"] for b in calls[0][1]["reply_markup"]["inline_keyboard"][0]
               if b["callback_data"].startswith("oca:" if approve else "ocr:"))
    sr.handle_update({"update_id": 9, "callback_query": {
        "id": "cb9", "data": key, "from": {"first_name": "Meena", "username": "meena_ops"},
        "message": {"message_id": 501, "chat": {"id": chat_id}, "text": "old"}}})


def test_posts_every_detail_marked_old_with_approve_and_reject(ocb):
    crm, sr, m, calls, _ = ocb
    put_sale(crm, m)
    assert submit(crm)["buttons"] is True
    method, sent, _ = calls[0]
    assert method == "sendMessage" and sent["chat_id"] == GROUP
    for text in ("<b>OLD</b> · Old Client", "no e-Sign", "DIXPS0140B", "client@example.com", "HDFC Bank", "Priya (E7)", "UPI"):
        assert text in sent["text"], text
    assert "/review/" not in sent["text"]  # no link: the buttons decide
    labels = [b["text"] for b in sent["reply_markup"]["inline_keyboard"][0]]
    assert labels == ["✅ Approve", "❌ Reject"]
    assert all(len(b["callback_data"].encode()) <= 64 for b in sent["reply_markup"]["inline_keyboard"][0])


def test_approve_emails_only_the_invoice_and_skips_esign(ocb):
    crm, sr, m, calls, mails = ocb
    put_sale(crm, m)
    submit(crm)
    press(sr, calls, approve=True)
    assert len(mails) == 1 and mails[0]["To"] == "client@example.com"
    sale = crm.store.get("sales", "SL-OCB")
    assert sale["status"] == m.STATUS_APPROVED and sale.get("invoiceNumber")
    assert not sale.get("eSignStatus") and "esign" not in sale["stage"].lower()
    assert crm.store.get("leads", "L-OCB")["disposition"] == "Paid / Converted"
    edited = [c for c in calls if c[0] == "editMessageText"][-1][1]
    assert "Approved" in edited["text"] and "reply_markup" not in edited  # buttons removed
    # A second press changes nothing and sends no second email
    press(sr, calls, approve=True)
    assert len(mails) == 1


def test_reject_sends_it_back(ocb):
    crm, sr, m, calls, mails = ocb
    put_sale(crm, m)
    submit(crm)
    press(sr, calls, approve=False)
    assert crm.store.get("sales", "SL-OCB")["status"] == m.STATUS_DECLINED
    assert crm.store.get("leads", "L-OCB")["disposition"] == "Old Client Review Declined"
    assert not mails
    press(sr, calls, approve=True)  # rejected already: approving later does nothing
    assert not mails and crm.store.get("sales", "SL-OCB")["status"] == m.STATUS_DECLINED


def test_failed_email_keeps_the_buttons_for_a_retry(ocb, monkeypatch):
    crm, sr, m, calls, mails = ocb
    from backend import email_kit as ek
    put_sale(crm, m)
    submit(crm)

    def down(settings, msg):
        raise OSError("SMTP down")
    monkeypatch.setattr(ek, "_smtp_send", down)
    press(sr, calls, approve=True)
    assert crm.store.get("sales", "SL-OCB")["status"] == m.STATUS_AWAITING
    assert not [c for c in calls if c[0] == "editMessageText"]
    assert any(c[0] == "answerCallbackQuery" and c[1].get("show_alert") for c in calls)
    monkeypatch.setattr(ek, "_smtp_send", lambda settings, msg: mails.append(msg))
    press(sr, calls, approve=True)
    assert crm.store.get("sales", "SL-OCB")["status"] == m.STATUS_APPROVED and len(mails) == 1


def test_buttons_from_another_chat_do_nothing(ocb):
    crm, sr, m, calls, mails = ocb
    put_sale(crm, m)
    submit(crm)
    press(sr, calls, approve=True, chat_id=-5)
    assert not mails and crm.store.get("sales", "SL-OCB")["status"] == m.STATUS_AWAITING


def test_transaction_proofs_follow_once_the_sale_has_synced(ocb):
    crm, sr, m, calls, _ = ocb
    submit(crm)  # the sale has not reached the server yet
    sr.flush_old_client_files()
    assert not [c for c in calls if c[0] == "sendDocument"]
    put_sale(crm, m, transactionAttachments=[{"name": "receipt.png", "type": "image/png", "dataUrl": PNG}])
    sr.flush_old_client_files()
    docs = [c for c in calls if c[0] == "sendDocument"]
    assert len(docs) == 1 and docs[0][1]["reply_parameters"]["message_id"] == 501
    sr.flush_old_client_files()
    assert len([c for c in calls if c[0] == "sendDocument"]) == 1  # sent once
