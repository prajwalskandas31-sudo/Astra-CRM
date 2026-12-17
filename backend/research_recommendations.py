"""Records for Research Recommendations: every trade call posted in any of the Telegram bots is captured as a
record, line for line like the Reco Register of the RA Monthly Compliance Tracker (ra_compliance.reco_row).

A call is captured once, when it is posted (broadcasts.handle_update), and older calls are picked up at start-up
and from the "Capture from Telegram" button. Its details come from the call's research report once that report
is Ready (the report's parsed call: instrument, side, entry, targets, stop loss, expiry); until then they are read
from the call text itself. A line nobody has edited is refreshed when its report becomes Ready; a line an Admin
has edited is left as they made it. A deleted line is not captured again.
"""
import logging
import re
import threading
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends

try:
    from backend import store, broadcasts
    from backend.auth import require_roles, ADMIN_ROLES
except ImportError:
    import store
    import broadcasts
    from auth import require_roles, ADMIN_ROLES

log = logging.getLogger("research_recommendations")
router = APIRouter(prefix="/api/research-recommendations", tags=["research-recommendations"])

COLLECTION = "researchRecommendations"   # shared with the block (sync.POLICIES)
CAPTURED = "researchRecoCaptured"        # {broadcastId: recordId}: captured once, so a deleted line stays deleted
REPORTS = "researchReports"              # reports.REPORTS
SOURCE = "Telegram"
# Fields only the server sets (sync._research_recommendation_check keeps them as they are)
SERVER_FIELDS = ("source", "broadcastId", "segment", "callText", "sentBy", "reportId", "autoFilled", "capturedAt")
NOT_SENT = "Not sent"
RATE_MAX = 100_000_000
_lock = threading.Lock()


# ==========================================
# Reading a call
# ==========================================
_NUM = r"(\d+(?:\.\d+)?)"


def _first_number(value) -> str:
    m = re.search(_NUM, str(value or "").replace(",", ""))
    if not m:
        return ""
    return m.group(1) if float(m.group(1)) <= RATE_MAX else ""


def parse_call_text(text: str) -> dict:
    """Best effort, from the posted text alone: side, symbol, option strike / type, entry, targets, stop loss."""
    t = " ".join(str(text or "").upper().replace(",", " ").split())
    side = "buy" if re.search(r"\bBUY\b", t) else ("sell" if re.search(r"\bSELL\b", t) else "")
    option = re.search(r"\b(\d{2,6}(?:\.\d+)?)\s*(CE|PE|CALL|PUT)\b", t)
    symbol = re.search(r"\b(?:BUY|SELL)\s+([A-Z][A-Z0-9&\-]*)", t)
    if not symbol:
        symbol = re.search(r"\b([A-Z][A-Z0-9&\-]{2,})\b(?=\s+\d{2,6}\s*(?:CE|PE)\b)", t)
    entry = re.search(r"\b(?:ABOVE|BELOW|AT|NEAR|AROUND|ENTRY|CMP|RANGE|@)\s*:?\s*-?\s*" + _NUM, t) or re.search(r"@\s*" + _NUM, t)
    if not entry:
        # "NIFTY 25900 CE BUY 40 SL 10 TGT 111": the price right after BUY / SELL (not a strike, lot or quantity)
        entry = re.search(r"\b(?:BUY|SELL)\s*[:\-]?\s*" + _NUM + r"\b(?!\s*(?:CE|PE|CALL|PUT|LOTS?|QTY|SHARES?)\b)", t)
    targets = re.search(r"\b(?:TGT|TGTS|TARGETS?|TG|TP|TRGT)\b\s*:?\s*-?\s*(\d+(?:\.\d+)?(?:\s*[/&-]\s*\d+(?:\.\d+)?)*)", t)
    sl = re.search(r"\b(?:SL|S/L|STOP\s*LOSS|STOPLOSS)\b\s*:?\s*-?\s*" + _NUM, t)
    future = bool(re.search(r"\bFUT(?:URES?)?\b", t))
    out = {
        "side": side,
        "symbol": symbol.group(1) if symbol and symbol.group(1) not in ("ABOVE", "BELOW", "AT", "NEAR") else "",
        "instrument": "option" if option else ("future" if future else ("equity" if side else "")),
        "strike": option.group(1) if option else "",
        "optionType": {"CALL": "CE", "PUT": "PE"}.get(option.group(2), option.group(2)) if option else "",
        "entry": entry.group(1) if entry else "",
        "targets": [x for x in re.split(r"\s*[/&-]\s*", targets.group(1)) if x] if targets else [],
        "stopLoss": sl.group(1) if sl else "",
    }
    if "INTRADAY" in t:
        out["period"] = "Intraday"
    elif "BTST" in t or "STBT" in t:
        out["period"] = "BTST / STBT"
    elif "POSITIONAL" in t:
        out["period"] = "Positional"
    return out


def _report_for(broadcast_id: str) -> Optional[dict]:
    return next((r for r in store.all(REPORTS) if r.get("broadcastId") == broadcast_id and not r.get("test")), None)


def _ist_day(iso: str) -> str:
    try:
        return datetime.fromisoformat(iso or "").astimezone(broadcasts.IST).date().isoformat()
    except ValueError:
        return ""


def details_for(call: dict, report: Optional[dict]) -> dict:
    """The register columns for one call, the way the Reco Register words them."""
    try:
        from backend import ra_compliance
    except ImportError:
        import ra_compliance
    ready = bool(report and report.get("status") == "Ready" and report.get("details"))
    if ready:
        reco = ra_compliance.reco_row(report)
        period = reco.get("period", "")
    else:
        parsed = parse_call_text(call.get("call"))
        fake = {"id": call["id"], "details": parsed, "segment": call.get("segment") or "", "day": _ist_day(call.get("createdAt"))}
        reco = ra_compliance.reco_row(fake)
        period = parsed.get("period", "")
    nature = reco.get("nature") or ""
    if nature.startswith("(") and nature.endswith(")"):  # no instrument read: just the bot's segment
        nature = nature[1:-1]
    nature = nature or (call.get("segment") or "")
    m = re.fullmatch(r"(.+) \((.+)\)", nature)
    if m and m.group(1).strip().lower() == m.group(2).strip().lower():  # "Equity (Equity)" -> "Equity"
        nature = m.group(1)
    product = reco.get("security") or " ".join(str(call.get("call") or "").split())[:200]
    return {
        "date": _ist_day(call.get("createdAt")),
        "nature": nature[:200],
        "product": product[:200],
        "strikePrice": str(reco.get("strike") or "")[:60],
        "period": period[:100],
        "callPutHold": reco.get("callPut") or "",
        "buyRate": _first_number(reco.get("buyRate")),
        "sellRate": _first_number(reco.get("sellRate")),
        "sl": str(reco.get("sl") or "")[:60],
        "rationaleMaintained": "Yes" if ready else "No",
        "reportId": report["id"] if ready else "",
    }


def _telegram_calls() -> list:
    """Every call posted in a Telegram bot (test SMS from the CRM have no Telegram sender), oldest first."""
    calls = [b for b in store.all(broadcasts.BROADCASTS)
             if (b.get("postedBy") or {}).get("telegramUserId") and b.get("status") != NOT_SENT and b.get("call")]
    return sorted(calls, key=lambda b: b.get("createdAt") or "")


def _fy(day: str) -> str:
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day or ""):
        return ""
    year = int(day[:4])
    start = year if int(day[5:7]) >= 4 else year - 1
    return f"{start}-{(start + 1) % 100:02d}"


def _next_sr_no(day: str) -> int:
    fy = _fy(day)
    numbers = [int(r["srNo"]) for r in store.all(COLLECTION)
               if _fy(r.get("date") or "") == fy and str(r.get("srNo") or "").isdigit()]
    return max(numbers, default=0) + 1


def _new_record(call: dict, report: Optional[dict], sr_no: int) -> dict:
    fields = details_for(call, report)
    poster = call.get("postedBy") or {}
    return {
        "id": f"tg-{call['id']}", "srNo": sr_no, **fields,
        "source": SOURCE, "broadcastId": call["id"], "segment": call.get("segment") or "",
        "callText": str(call.get("call") or "")[:1000], "sentBy": poster.get("name") or "",
        "autoFilled": True, "capturedAt": datetime.now(timezone.utc).isoformat(),
        "createdAt": call.get("createdAt") or "",
    }


def _is_call(call: dict) -> bool:
    return bool((call.get("postedBy") or {}).get("telegramUserId") and call.get("status") != NOT_SENT and call.get("call"))


def capture(call: dict) -> Optional[dict]:
    """Capture one Telegram call (once), as it is posted. Returns the new record, or None when captured before."""
    if not _is_call(call):
        return None
    with _lock, store.transaction():
        captured = store.get_value(CAPTURED, {}) or {}
        if call["id"] in captured:
            return None
        record = _new_record(call, _report_for(call["id"]), _next_sr_no(_ist_day(call.get("createdAt"))))
        store.put(COLLECTION, record["id"], record)
        captured[call["id"]] = record["id"]
        store.set_value(CAPTURED, captured)
        return record


def refresh_from_report(report: dict) -> None:
    """A report became Ready: fill its line from the report, unless an Admin has edited that line."""
    broadcast_id = report.get("broadcastId")
    if not broadcast_id or report.get("test"):
        return
    with _lock, store.transaction():
        record = store.get(COLLECTION, f"tg-{broadcast_id}")
        call = store.get(broadcasts.BROADCASTS, broadcast_id)
        if not record or not call or not record.get("autoFilled"):
            return
        store.put(COLLECTION, record["id"], {**record, **details_for(call, report)})


def capture_all() -> dict:
    """Capture every Telegram call not captured yet, and refresh the untouched lines whose report is now Ready.
    Reads each collection once, so a long history costs one pass (the server is small)."""
    with _lock, store.transaction():
        captured = store.get_value(CAPTURED, {}) or {}
        calls = [c for c in _telegram_calls() if c["id"] not in captured]
        reports = {r["broadcastId"]: r for r in store.all(REPORTS) if r.get("broadcastId") and not r.get("test")}
        records = {r["id"]: r for r in store.all(COLLECTION)}
        top = {}
        for r in records.values():
            fy = _fy(r.get("date") or "")
            if str(r.get("srNo") or "").isdigit():
                top[fy] = max(top.get(fy, 0), int(r["srNo"]))
        for call in calls:
            fy = _fy(_ist_day(call.get("createdAt")))
            top[fy] = top.get(fy, 0) + 1
            record = _new_record(call, reports.get(call["id"]), top[fy])
            store.put(COLLECTION, record["id"], record)
            captured[call["id"]] = record["id"]
        if calls:
            store.set_value(CAPTURED, captured)
        # Lines nobody edited follow their report once it is Ready
        refreshed = 0
        by_id = {b["id"]: b for b in store.all(broadcasts.BROADCASTS)} if reports else {}
        for broadcast_id, report in reports.items():
            record = records.get(f"tg-{broadcast_id}")
            if (record and record.get("autoFilled") and report.get("status") == "Ready" and report.get("details")
                    and record.get("reportId") != report["id"] and broadcast_id in by_id):
                store.put(COLLECTION, record["id"], {**record, **details_for(by_id[broadcast_id], report)})
                refreshed += 1
        # Lines nobody edited and still read from the call text alone: read again, so a better reading of the text
        # (17 Dec 2026: "BUY 40" was not taken as the Buy Rate) reaches the lines captured before it
        ready = {b for b, r in reports.items() if r.get("status") == "Ready" and r.get("details")}
        for record in records.values():
            broadcast_id = record.get("broadcastId")
            if not record.get("autoFilled") or not broadcast_id or broadcast_id in ready:
                continue
            call = store.get(broadcasts.BROADCASTS, broadcast_id)
            if not call:
                continue
            fields = details_for(call, None)
            if any(record.get(k) != v for k, v in fields.items() if k in ("buyRate", "sellRate", "sl", "strikePrice")):
                store.put(COLLECTION, record["id"], {**record, **fields})
                refreshed += 1
    return {"added": len(calls), "refreshed": refreshed, "telegramCalls": len(captured)}


def capture_in_background() -> None:
    """At start-up: never hold the server up over this."""
    def run():
        try:
            result = capture_all()
            if result["added"]:
                log.info("Captured %s Telegram call(s) into Records for Research Recommendations", result["added"])
        except Exception:
            log.exception("Could not capture the Telegram calls into Records for Research Recommendations")
    threading.Thread(target=run, name="research-reco-capture", daemon=True).start()


@router.post("/capture")
def capture_now(current_user: dict = Depends(require_roles(ADMIN_ROLES))):
    """The block's "Capture from Telegram" button."""
    return capture_all()
