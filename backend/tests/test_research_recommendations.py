"""Records for Research Recommendations: every Telegram call captured like the Reco Register."""
from backend.tests.conftest import bearer
from backend.tests.test_broadcasts import bc, message, authorize, set_paid, client  # noqa: F401 (fixture)

SA = "superadmin@company.com"
COLLECTION = "researchRecommendations"


def _clean(crm):
    from backend import research_recommendations as rr
    for r in crm.store.all(COLLECTION):
        crm.store.delete(COLLECTION, r["id"])
    for r in crm.store.all(rr.REPORTS):
        crm.store.delete(rr.REPORTS, r["id"])
    crm.store.set_value(rr.CAPTURED, {})
    return rr


def _push(crm, upserts=(), deletes=()):
    res = crm.client.post("/api/sync", json={"collections": {COLLECTION: {"upserts": list(upserts), "deletes": list(deletes)}}},
                          headers=bearer(crm.token(SA)))
    assert res.status_code == 200, res.text
    return res.json()


def test_parse_call_text():
    from backend.research_recommendations import parse_call_text
    p = parse_call_text("BUY NIFTY 24500 CE @ 120 SL 100 TGT 150/180")
    assert (p["side"], p["symbol"], p["instrument"], p["strike"], p["optionType"]) == ("buy", "NIFTY", "option", "24500", "CE")
    assert (p["entry"], p["targets"], p["stopLoss"]) == ("120", ["150", "180"], "100")
    q = parse_call_text("Sell RELIANCE above 2450 target 2400 stop loss 2480 intraday")
    assert (q["side"], q["symbol"], q["instrument"], q["entry"], q["targets"], q["stopLoss"], q["period"]) == \
        ("sell", "RELIANCE", "equity", "2450", ["2400"], "2480", "Intraday")
    # The price right after BUY / SELL (the way the desk posts on Telegram, 17 Dec 2026)
    r = parse_call_text("NIFTY 25900 CE BUY 40 SL 10 TGT 111")
    assert (r["side"], r["symbol"], r["strike"], r["entry"], r["targets"], r["stopLoss"]) == \
        ("buy", "NIFTY", "25900", "40", ["111"], "10")
    # ...but never a strike, lot count or quantity
    assert parse_call_text("BUY 25900 CE SL 10 TGT 111")["entry"] == ""
    assert parse_call_text("BUY 2 LOTS NIFTY 25900 CE")["entry"] == ""


def test_lines_read_from_the_text_are_read_again_when_the_reading_improves(crm, bc):
    rr = _clean(crm)
    set_paid(bc, [client("a", "9876500001")])
    authorize(bc)
    message(bc, text="NIFTY 25900 CE BUY 40 SL 10 TGT 111")
    row = crm.store.all(COLLECTION)[0]
    assert (row["buyRate"], row["sellRate"], row["sl"]) == ("40", "111", "10")
    # A line captured before the fix (Buy Rate empty) is filled by the next capture; an edited line is left alone
    crm.store.put(COLLECTION, row["id"], {**row, "buyRate": ""})
    assert rr.capture_all()["refreshed"] == 1
    assert crm.store.get(COLLECTION, row["id"])["buyRate"] == "40"
    _push(crm, upserts=[{**crm.store.get(COLLECTION, row["id"]), "buyRate": "45"}])
    assert rr.capture_all()["refreshed"] == 0
    assert crm.store.get(COLLECTION, row["id"])["buyRate"] == "45"


def test_every_telegram_call_is_captured_once_like_the_reco_register(crm, bc):
    rr = _clean(crm)
    set_paid(bc, [client("a", "9876500001")])
    authorize(bc)
    message(bc, text="BUY NIFTY 24500 CE @ 120 SL 100 TGT 150/180")
    message(bc, text="SELL RELIANCE ABOVE 2450 TGT 2400 SL 2480")
    rows = sorted(crm.store.all(COLLECTION), key=lambda r: r["srNo"])
    assert len(rows) == 2
    first, second = rows
    assert first["source"] == "Telegram" and first["segment"] and first["sentBy"] == "Sender" and first["autoFilled"]
    assert (first["srNo"], second["srNo"]) == (1, 2)
    assert first["product"] == "NIFTY 24500 CE" and first["callPutHold"] == "Call" and first["strikePrice"] == "24500"
    assert (first["buyRate"], first["sellRate"], first["sl"]) == ("120", "150", "100")
    assert first["rationaleMaintained"] == "No"  # no research report yet
    assert second["product"] == "RELIANCE" and second["callPutHold"] == "Put"
    assert (second["buyRate"], second["sellRate"], second["sl"]) == ("2400", "2450", "2480")

    # Captured once: the button finds nothing new, and a deleted line is not brought back
    res = crm.client.post("/api/research-recommendations/capture", headers=bearer(crm.token(SA)))
    assert res.status_code == 200 and res.json()["added"] == 0
    _push(crm, deletes=[second["id"]])
    assert rr.capture_all()["added"] == 0 and crm.store.get(COLLECTION, second["id"]) is None


def test_ready_report_fills_the_line_until_an_admin_edits_it(crm, bc):
    rr = _clean(crm)
    set_paid(bc, [client("a", "9876500001")])
    authorize(bc)
    message(bc, text="BUY BANKNIFTY 52000 PE @ 300 SL 250 TGT 400")
    line = crm.store.all(COLLECTION)[0]
    report = {"id": "rr-x", "broadcastId": line["broadcastId"], "status": "Ready", "segment": "NSE DERIVATIVES", "day": line["date"],
              "expiry": "2026-12-31", "fileName": "r.pdf",
              "details": {"instrument": "option", "side": "Buy", "symbol": "BANKNIFTY", "strike": "52000", "optionType": "PE",
                          "entry": "300", "targets": ["400", "450"], "stopLoss": "250"}}
    crm.store.put(rr.REPORTS, report["id"], report)
    rr.refresh_from_report(report)
    line = crm.store.get(COLLECTION, line["id"])
    assert line["rationaleMaintained"] == "Yes" and line["reportId"] == "rr-x"
    assert line["product"] == "BANKNIFTY 52000 PE (expiry 2026-12-31)" and line["callPutHold"] == "Put"
    assert line["period"] == "Till expiry (2026-12-31)" and line["nature"] == "Options (NSE DERIVATIVES)"

    # An Admin's edit stands: the line stops following the report, and the source fields cannot be changed
    edited = {**line, "period": "2 days", "source": "Manual", "broadcastId": "forged"}
    assert not _push(crm, [edited])["rejected"][COLLECTION]
    saved = crm.store.get(COLLECTION, line["id"])
    assert saved["period"] == "2 days" and saved["autoFilled"] is False
    assert saved["source"] == "Telegram" and saved["broadcastId"] == line["broadcastId"]
    rr.refresh_from_report({**report, "expiry": "2027-01-31"})
    assert crm.store.get(COLLECTION, line["id"])["period"] == "2 days"


def test_test_sms_and_unsent_calls_are_not_recommendations(crm, bc):
    rr = _clean(crm)
    crm.store.put(bc.BROADCASTS, "bc-crm", {"id": "bc-crm", "call": "BUY X", "postedBy": {"name": "CRM"}, "status": "Sent",
                                            "createdAt": "2026-11-20T05:00:00+00:00"})
    crm.store.put(bc.BROADCASTS, "bc-ns", {"id": "bc-ns", "call": "BUY Y", "postedBy": {"telegramUserId": "1"}, "status": "Not sent",
                                           "createdAt": "2026-11-20T05:00:00+00:00"})
    assert rr.capture_all()["added"] == 0


def test_older_calls_are_backfilled_in_order_with_their_reports(crm, bc):
    rr = _clean(crm)
    crm.store.put(COLLECTION, "rr-manual", {"id": "rr-manual", "srNo": 4, "date": "2026-11-01", "product": "TCS"})
    for i, when in enumerate(("2026-11-20T04:00:00+00:00", "2026-11-21T04:00:00+00:00")):
        crm.store.put(bc.BROADCASTS, f"bc-old{i}", {"id": f"bc-old{i}", "call": f"BUY INFY ABOVE 150{i} TGT 1600 SL 1450",
                                                    "postedBy": {"telegramUserId": "9", "name": "Analyst"}, "status": "Sent",
                                                    "segment": "Equity", "createdAt": when})
    crm.store.put(rr.REPORTS, "rr-old1", {"id": "rr-old1", "broadcastId": "bc-old1", "status": "Ready", "segment": "Equity",
                                          "details": {"instrument": "equity", "side": "Buy", "symbol": "INFY", "entry": "1501",
                                                      "targets": ["1600"], "stopLoss": "1450"}})
    assert rr.capture_all()["added"] == 2
    a, b = crm.store.get(COLLECTION, "tg-bc-old0"), crm.store.get(COLLECTION, "tg-bc-old1")
    assert (a["srNo"], b["srNo"]) == (5, 6) and a["date"] == "2026-11-20"
    assert a["rationaleMaintained"] == "No" and b["rationaleMaintained"] == "Yes" and b["reportId"] == "rr-old1"
    assert b["nature"] == "Equity" and b["buyRate"] == "1501" and b["sellRate"] == "1600"
