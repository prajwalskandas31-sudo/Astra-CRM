"""Trade Call Broadcasts: a Telegram bot per trading segment relays each posted call as SMS, through
the wappie SMS gateway, to the active Paid clients who have that segment ticked in the Telegram
Control Block (NSE DERIVATIVES, MCX DERIVATIVES, BSE DERIVATIVES, NSE BSE Equity).

The Paid block is shared through the database (collection "paidClients", ticked segments in each
client's "segments" list); that copy is what the always-on Telegram pollers read when a call comes in.

Only Telegram accounts whose phone number is listed in TELEGRAM_ALLOWED_PHONES can post: the
sender proves the number once by tapping "Share my number", and their Telegram user id is stored.
"""
import json
import logging
import os
import re
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from typing import List, Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

try:
    from backend import store
    from backend.auth import require_roles, require_feature, ADMIN_ROLES
except ImportError:
    import store
    from auth import require_roles, require_feature, ADMIN_ROLES


BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
ENV_PATH = os.path.join(BACKEND_DIR, ".env")
# Database names (see store.py): collections hold one record each, values one JSON document
PAID_CLIENTS = "paidClients"
BROADCASTS = "broadcasts"
DELETED_PAID = "paidClientsDeleted"  # ids deleted from the Paid block; a stale browser can never re-add one
SENDERS = "telegramSenders"
OFFSETS = "telegramOffsets"
POLLER_STATUS = "telegramPollerStatus"
STATUS_HEARTBEAT_SECONDS = 60
_POLLER_LOCK_KEY = 7_340_002

ENV_KEYS = ("TELEGRAM_BOTS", "TELEGRAM_ALLOWED_PHONES", "SMS_ACCESS_TOKEN", "SMS_SENDER", "SMS_SERVICE",
            "SMS_COUNTRY_CODE", "SMS_API_URL", "SMS_MESSAGE_FORMAT", "SMS_MAX_CHARS", "SMS_TEST_RECIPIENT", "SMS_DRY_RUN", "SMS_BLOCKED_HOURS")
DEFAULT_SMS_API_URL = "https://apis.wappie.shop/v1/sms/messages"
TELEGRAM_API = "https://api.telegram.org"
IST = timezone(timedelta(hours=5, minutes=30))
PAID_STATUS_EXPIRED = "Service Expired"
MAX_PAID_CLIENTS = 20_000
MAX_LOGGED_BROADCASTS = 200
# Calls older than this when they reach the server (e.g. queued while it was down) are not sent:
# a stale trade call is worse than none.
MAX_CALL_AGE_SECONDS = 300
SEND_WORKERS = 8
PAID_FIELDS = ("id", "saleId", "leadId", "clientPrefix", "clientName", "phone", "email", "serviceName", "serviceTenure",
               "serviceStartDate", "serviceEndDate", "status", "expiredAt", "segments")

router = APIRouter(tags=["broadcasts"])
# The wappie gateway (GET only) and Telegram both carry their tokens in the URL, and httpx logs full
# request URLs at INFO, so keep its logger quiet; our own errors record only the exception type.
logging.getLogger("httpx").setLevel(logging.WARNING)
_stop = threading.Event()
_poller_lock_conn = None
_pollers: dict = {}  # segment -> {"username", "error", "thread"}


# ==========================================
# Configuration and storage
# ==========================================
def _load_env() -> dict:
    values = {}
    if os.path.exists(ENV_PATH):
        with open(ENV_PATH, encoding="utf-8") as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, val = line.split("=", 1)
                values[key.strip()] = val.strip()
    # Real environment variables win over the .env file (for hosted deployments)
    for key in ENV_KEYS:
        if os.environ.get(key):
            values[key] = os.environ[key]
    return values


def settings() -> dict:
    env = _load_env()
    try:
        bots = json.loads(env.get("TELEGRAM_BOTS") or "{}")
    except json.JSONDecodeError:
        bots = {}
    return {
        "bots": {str(k).strip(): str(v).strip() for k, v in bots.items() if str(v).strip()},
        "allowed_phones": {p for p in (normalize_phone(x) for x in env.get("TELEGRAM_ALLOWED_PHONES", "").split(",")) if p},
        "access_token": env.get("SMS_ACCESS_TOKEN", ""),
        "sender": env.get("SMS_SENDER", ""),
        "service": env.get("SMS_SERVICE", ""),
        "country_code": env.get("SMS_COUNTRY_CODE", "+91"),
        "api_url": env.get("SMS_API_URL", DEFAULT_SMS_API_URL),
        # {call} is the text posted in Telegram, {segment} the bot's segment; must match the DLT template
        "message_format": env.get("SMS_MESSAGE_FORMAT", "{call}"),
        "max_chars": int(env.get("SMS_MAX_CHARS") or 480),
        # Comma-separated; while set, every call goes only to these numbers
        "test_recipients": [p for p in dict.fromkeys(normalize_phone(x) for x in env.get("SMS_TEST_RECIPIENT", "").split(",")) if p],
        "dry_run": env.get("SMS_DRY_RUN", "").lower() in ("1", "true", "yes"),
        # Carriers drop Promotional and Service Explicit SMS from 9 PM to 10 AM IST; "21-10", or "off"
        "blocked_hours": _parse_hours(env.get("SMS_BLOCKED_HOURS")
                                      or ("21-10" if env.get("SMS_SERVICE", "").upper() in ("SE", "PR") else "off")),
    }


def _parse_hours(value: str) -> Optional[tuple]:
    match = re.fullmatch(r"\s*(\d{1,2})\s*-\s*(\d{1,2})\s*", value or "")
    return (int(match.group(1)), int(match.group(2))) if match else None


def in_blocked_hours(cfg: dict, now: Optional[datetime] = None) -> bool:
    if not cfg["blocked_hours"]:
        return False
    start, end = cfg["blocked_hours"]
    hour = (now or datetime.now(IST)).hour
    return start <= hour < end if start < end else hour >= start or hour < end


def normalize_phone(value) -> Optional[str]:
    """A 10-digit Indian mobile number, or None."""
    digits = re.sub(r"\D", "", str(value or ""))
    if len(digits) == 12 and digits.startswith("91"):
        digits = digits[2:]
    elif len(digits) == 11 and digits.startswith("0"):
        digits = digits[1:]
    return digits if re.fullmatch(r"[6-9]\d{9}", digits) else None


def mask_phone(phone: str) -> str:
    return phone[:2] + "xxxxx" + phone[-3:] if phone and len(phone) == 10 else "invalid"


def _same_segment(a, b) -> bool:
    return " ".join(str(a or "").split()).lower() == " ".join(str(b or "").split()).lower()


def has_segment(client: dict, segment: str) -> bool:
    """Whether the client's box for this segment is ticked in the Telegram Control Block."""
    ticked = client.get("segments")
    return isinstance(ticked, list) and any(_same_segment(s, segment) for s in ticked)


def is_active(client: dict, today: Optional[str] = None) -> bool:
    """Active until the day the tenure ends, judged on the server (IST) so it never depends on a browser."""
    if client.get("status") == PAID_STATUS_EXPIRED:
        return False
    today = today or datetime.now(IST).strftime("%Y-%m-%d")
    end = client.get("serviceEndDate")
    return not end or today < end


def active_recipients(segment: str) -> List[dict]:
    """Active Paid clients with this segment ticked, one entry per phone number."""
    recipients, seen = [], set()
    for client in store.all(PAID_CLIENTS):
        phone = normalize_phone(client.get("phone"))
        if phone and phone not in seen and has_segment(client, segment) and is_active(client):
            seen.add(phone)
            recipients.append({"clientName": client.get("clientName") or "", "phone": phone})
    return recipients


# ==========================================
# Who each bot sends to (Telegram Control Block > Target Scope)
# ==========================================
TARGETS = "broadcastTargets"  # kv: {segment: {"scope", "service", "clients": [{"kind": "paid"|"lead", "id"}]}}
DEMO_DISPOSITION = "Give Demo Call"
MAX_SELECTED_CLIENTS = 5_000
SCOPES = {
    "selected": "Selected Clients",
    "all_clients": "All Clients / All Services (every active client)",
    "service": "One Service for All Clients",
    "selected_service": "Selected Clients + One Service",
    "ticked": "Segment ticks (previous setup)",
}


def bot4_segment(cfg: Optional[dict] = None) -> Optional[str]:
    """The segment of Bot 4 (@Srin_vas_4_bot): TELEGRAM_BOT4_SEGMENT, else the 4th bot in TELEGRAM_BOTS."""
    cfg = cfg or settings()
    named = (_load_env().get("TELEGRAM_BOT4_SEGMENT") or "").strip()
    if named:
        return next((s for s in cfg["bots"] if _same_segment(s, named)), named)
    bots = list(cfg["bots"])
    return bots[3] if len(bots) >= 4 else None


def _ticked_refs(segment: str) -> list:
    return [{"kind": "paid", "id": c["id"]} for c in store.all(PAID_CLIENTS)
            if c.get("id") and has_segment(c, segment) and is_active(c)]


def target_for(segment: str, cfg: Optional[dict] = None) -> dict:
    """The saved target of a bot. Until one is saved, Bot 4 sends to its currently ticked clients as its
    selection, and the other bots keep using their segment ticks, so nothing changes on deploy."""
    saved = (store.get_value(TARGETS) or {}).get(segment)
    if isinstance(saved, dict) and saved.get("scope") in SCOPES:
        return {"scope": saved["scope"], "service": saved.get("service") or "", "clients": list(saved.get("clients") or [])}
    if segment == bot4_segment(cfg):
        return {"scope": "selected", "service": "", "clients": _ticked_refs(segment)}
    return {"scope": "ticked", "service": "", "clients": []}


def demo_clients() -> List[dict]:
    """Leads whose disposition is "Give Demo Call" (the Demo Clients sub-block), one entry per phone number."""
    out, seen = [], set()
    for lead in store.all("leads"):
        if _same_segment(lead.get("disposition"), DEMO_DISPOSITION):
            phone = normalize_phone(lead.get("phone"))
            if phone and phone not in seen:
                seen.add(phone)
                out.append({"clientName": lead.get("contactPerson") or lead.get("clientName") or "", "phone": phone,
                            "leadId": lead.get("id"), "demo": True})
    return out


def _resolve(ref: dict) -> Optional[dict]:
    """A selected client: an active Paid client (an expired one gets no calls), or a lead from the CRM."""
    if not isinstance(ref, dict) or not ref.get("id"):
        return None
    if ref.get("kind") == "lead":
        lead = store.get("leads", str(ref["id"]))
        phone = normalize_phone((lead or {}).get("phone"))
        return {"clientName": lead.get("contactPerson") or lead.get("clientName") or "", "phone": phone} if phone else None
    client = store.get(PAID_CLIENTS, str(ref["id"]))
    phone = normalize_phone((client or {}).get("phone"))
    return {"clientName": client.get("clientName") or "", "phone": phone} if phone and is_active(client) else None


def recipients(segment: str, cfg: Optional[dict] = None) -> List[dict]:
    """Everyone a call posted to this segment's bot goes to, one entry per phone number: the bot's target
    scope, plus (for Bot 4) the Demo Clients."""
    cfg = cfg or settings()
    target = target_for(segment, cfg)
    scope = target["scope"]
    found: List[dict] = []
    if scope == "ticked":
        found += active_recipients(segment)
    if scope in ("all_clients", "service", "selected_service"):
        for client in store.all(PAID_CLIENTS):
            phone = normalize_phone(client.get("phone"))
            if not phone or not is_active(client):
                continue
            if scope == "all_clients" or _same_segment(client.get("serviceName"), target["service"]):
                found.append({"clientName": client.get("clientName") or "", "phone": phone})
    if scope in ("selected", "selected_service"):
        found += [r for r in (_resolve(ref) for ref in target["clients"]) if r]
    if segment == bot4_segment(cfg):
        found += demo_clients()
    out, seen = [], set()
    for r in found:
        if r["phone"] not in seen:
            seen.add(r["phone"])
            out.append(r)
    return out


# ==========================================
# SMS gateway
# ==========================================
DLT_VAR = re.compile(r"\{\{(\d+)\}\}")
# DLT operators cap each {{n}} value at 30 characters
MAX_VAR_CHARS = 30


def call_pattern(message_format: str) -> Optional[re.Pattern]:
    """For a DLT format with {{n}} slots, a pattern that reads the slot values from a posted call.

    The call is the format's text up to the last slot, e.g. "NIFTY 24500 CE Buy 120 SL 100 Tgt 150"
    for "FNO ALERT: {{1}} Buy {{2}} SL {{3}} Tgt {{4}} <footer>". The words before the first slot and
    the footer after the last are optional (so the full template text works too), words are
    case-insensitive, and spaces and line breaks are interchangeable. One extra word before the
    opening words is dropped too: senders were told to type "InvestEQ FNO ALERT: ...", but the
    registered DLT text starts at "FNO ALERT:" and any other wording is rejected by the operator.
    """
    slots = list(DLT_VAR.finditer(message_format))
    if not slots:
        return None
    lead = r"\s+".join(re.escape(w) for w in message_format[:slots[0].start()].split())
    parts = [rf"(?:(?:\w+\s+)?{lead}\s*)?" if lead else ""]
    for i, slot in enumerate(slots):
        parts.append(rf"(?P<v{slot.group(1)}>.+?)")
        if i < len(slots) - 1:
            words = message_format[slot.end():slots[i + 1].start()].split()
            parts.append(r"\s+" + r"\s+".join(re.escape(w) for w in words) + r"\s+" if words else r"\s+")
    footer = message_format[slots[-1].end():].split()
    if footer:
        parts.append(r"(?:\s+" + r"\s+".join(re.escape(w) for w in footer) + ")?")
    return re.compile(r"^\s*" + "".join(parts) + r"\s*$", re.I | re.S)


def call_example(message_format: str) -> str:
    slots = list(DLT_VAR.finditer(message_format))
    body = message_format[slots[0].start():slots[-1].end()] if slots else "{call}"
    samples = iter(["NIFTY 24500 CE", "120", "100", "150", "x", "y", "z", "w"])
    return " ".join(DLT_VAR.sub(lambda m: next(samples), body).split())


def compose_sms(cfg: dict, segment: str, call_text: str) -> tuple:
    """The SMS text for a call, and an error when the call does not fit the approved template."""
    fmt = cfg["message_format"].replace("\\n", "\n").replace("{segment}", segment).replace("{service}", segment)
    pattern = call_pattern(fmt)
    if not pattern:
        return fmt.replace("{call}", call_text.strip()), None
    match = pattern.match(call_text)
    if not match:
        return "", f"The call does not match the approved SMS template. Post it as: {call_example(fmt)}"
    values = {k[1:]: " ".join(v.split()) for k, v in match.groupdict().items()}
    bad = [v for v in values.values() if not v or len(v) > MAX_VAR_CHARS]
    if bad:
        return "", f"Each value must be 1-{MAX_VAR_CHARS} characters; too long: {bad[0]}"
    return DLT_VAR.sub(lambda m: values[m.group(1)], fmt), None


def send_sms(cfg: dict, phone: str, message: str) -> dict:
    """One SMS through the gateway. Retries once on a network error or 5xx."""
    if cfg["dry_run"]:
        return {"ok": True, "status": "dry-run"}
    params = {"access_token": cfg["access_token"], "to": phone, "country_code": cfg["country_code"],
              "sender": cfg["sender"], "service": cfg["service"], "message": message}
    error = ""
    for attempt in range(2):
        try:
            res = httpx.get(cfg["api_url"], params=params, timeout=20)
        except httpx.HTTPError as err:
            error = f"network error: {type(err).__name__}"
            continue
        body = res.text[:300]
        if res.status_code >= 500 and attempt == 0:
            error = f"HTTP {res.status_code}: {body}"
            continue
        ok = 200 <= res.status_code < 300 and not _body_reports_failure(res)
        return {"ok": ok, "status": res.status_code, "response": body}
    return {"ok": False, "status": "error", "response": error}


def _body_reports_failure(res: httpx.Response) -> bool:
    # Some gateways answer 200 with an error in the body
    try:
        body = res.json()
    except ValueError:
        return False
    if not isinstance(body, dict):
        return False
    status = str(body.get("status", "")).lower()
    return status in ("error", "failed", "failure", "false") or body.get("success") is False or bool(body.get("error"))


def config_problems(cfg: dict) -> List[str]:
    missing = [name for name, key in (("SMS_ACCESS_TOKEN", "access_token"), ("SMS_SENDER", "sender"), ("SMS_SERVICE", "service"))
               if not cfg[key]]
    return [f"{name} is not set in backend/.env" for name in missing]


def broadcast(segment: str, call_text: str, posted_by: dict, test_only: bool = False) -> dict:
    """Send one trade call to every active client with the segment ticked, and log the result.
    test_only sends it to the SMS_TEST_RECIPIENT numbers alone, whatever the mode."""
    cfg = settings()
    record = {
        "id": "bc-" + uuid.uuid4().hex[:12],
        "segment": segment,
        "call": call_text,
        "postedBy": posted_by,
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "testMode": bool(cfg["test_recipients"]) or test_only,
        "dryRun": cfg["dry_run"],
    }
    problems = config_problems(cfg) if not cfg["dry_run"] else []
    if not cfg["dry_run"] and in_blocked_hours(cfg):
        start, end = cfg["blocked_hours"]
        problems.append(f"Carriers do not deliver {cfg['service']} SMS between {start}:00 and {end}:00 IST, so nothing was sent "
                        f"(it would be charged and never arrive). Post the call again after {end}:00.")
    if test_only and not cfg["test_recipients"]:
        problems.append("SMS_TEST_RECIPIENT is not set in backend/.env.")
    message, template_error = compose_sms(cfg, segment, call_text)
    if template_error:
        problems.append(template_error)
    elif len(message) > cfg["max_chars"]:
        problems.append(f"Message is {len(message)} characters; the limit is {cfg['max_chars']}.")
    clients = recipients(segment, cfg)
    target = target_for(segment, cfg)
    record.update({"message": message, "activeClients": len(clients), "targetScope": SCOPES[target["scope"]],
                   "demoClients": sum(1 for c in clients if c.get("demo"))})

    if problems:
        record.update({"status": "Not sent", "error": " ".join(problems), "sent": 0, "failed": 0, "results": []})
    else:
        # Test mode sends the call once, to the test number, so the real wording can be checked safely
        targets = ([{"clientName": "Test recipient", "phone": p} for p in cfg["test_recipients"]]
                   if record["testMode"] else clients)
        with ThreadPoolExecutor(max_workers=SEND_WORKERS) as pool:
            outcomes = list(pool.map(lambda r: send_sms(cfg, r["phone"], message), targets))
        results = [{"clientName": r["clientName"], "phone": mask_phone(r["phone"]), **o} for r, o in zip(targets, outcomes)]
        sent = sum(1 for o in outcomes if o["ok"])
        record.update({
            "status": "Sent" if sent == len(targets) else ("Partly sent" if sent else "Failed"),
            "sent": sent,
            "failed": len(targets) - sent,
            "results": results,
        })

    store.put(BROADCASTS, record["id"], record)
    return record


# ==========================================
# Telegram bots
# ==========================================
def _telegram(token: str, method: str, timeout: float = 15, **payload) -> dict:
    res = httpx.post(f"{TELEGRAM_API}/bot{token}/{method}", json=payload, timeout=timeout)
    body = res.json()
    if not body.get("ok"):
        raise RuntimeError(body.get("description") or f"Telegram {method} failed")
    return body.get("result")


def _reply(token: str, chat_id: int, text: str, **extra) -> None:
    try:
        _telegram(token, "sendMessage", chat_id=chat_id, text=text, **extra)
    except Exception:
        pass  # the call itself is logged; a lost confirmation must not stop the poller


SHARE_NUMBER_KEYBOARD = {
    "keyboard": [[{"text": "Share my number", "request_contact": True}]],
    "resize_keyboard": True,
    "one_time_keyboard": True,
}


def _summary(record: dict) -> str:
    if record["status"] == "Not sent":
        return f"NOT SENT. {record['error']}"
    head = f"{record['status']}: {record['sent']} of {record['sent'] + record['failed']} SMS delivered to the gateway."
    if record["testMode"]:
        head = f"TEST MODE: sent only to the test number(s). It would have gone to {record['activeClients']} active client(s).\n" + head
    if record["dryRun"]:
        head = "DRY RUN: no SMS was sent.\n" + head
    failures = [r for r in record["results"] if not r["ok"]][:5]
    if failures:
        head += "\nFailed: " + ", ".join(f"{r['clientName']} ({r['phone']})" for r in failures)
    return head


def handle_update(segment: str, token: str, update: dict) -> None:
    msg = update.get("message")
    if not msg or (msg.get("chat") or {}).get("type") != "private":
        return
    chat_id = msg["chat"]["id"]
    sender = msg.get("from") or {}
    user_id = str(sender.get("id", ""))
    cfg = settings()

    contact = msg.get("contact")
    if contact:
        # Only the account's own number counts, not a forwarded contact card
        phone = normalize_phone(contact.get("phone_number"))
        if str(contact.get("user_id", "")) != user_id or phone not in cfg["allowed_phones"]:
            _reply(token, chat_id, "This number is not authorized to post trade calls.", reply_markup={"remove_keyboard": True})
            return
        with store.update_value(SENDERS, {}) as senders:
            senders[0][user_id] = {"phone": phone, "name": sender.get("first_name", ""), "authorizedAt": datetime.now(timezone.utc).isoformat()}
        _reply(token, chat_id, f"Verified. Messages you post here go out as SMS to active clients with {segment} ticked.",
               reply_markup={"remove_keyboard": True})
        return

    senders = store.get_value(SENDERS, {})
    authorized = user_id in senders and senders[user_id].get("phone") in cfg["allowed_phones"]
    if not authorized:
        _reply(token, chat_id, "Only authorized numbers can post trade calls. Tap \"Share my number\" to verify.",
               reply_markup=SHARE_NUMBER_KEYBOARD)
        return

    text = (msg.get("text") or "").strip()
    if not text:
        _reply(token, chat_id, "Only text messages can be sent as SMS.")
        return
    if text.startswith("/"):
        command = text.split()[0].split("@")[0].lower()
        if command == "/status":
            _reply(token, chat_id, f"{segment}: {len(active_recipients(segment))} active client(s) will receive the next call.")
        else:
            example = call_example(cfg["message_format"].replace("\\n", "\n"))
            _reply(token, chat_id, f"Post a trade call here and it is sent as SMS to every active client with {segment} ticked "
                                   f"in the CRM.\nFormat: {example}\n/status shows how many will receive it.")
        return
    if time.time() - msg.get("date", 0) > MAX_CALL_AGE_SECONDS:
        _reply(token, chat_id, "This call reached the server more than 5 minutes late and was NOT sent. Post it again if it is still valid.")
        return

    _reply(token, chat_id, f"Sending to {segment} clients...")
    posted_by = {"telegramUserId": user_id, "name": sender.get("first_name", ""), "phone": mask_phone(senders[user_id]["phone"])}
    # Logged in every case: Research Reports builds the day's reports from this log when the team asks
    record = broadcast(segment, text, posted_by)
    _reply(token, chat_id, _summary(record))


def _publish_status(segment: str) -> None:
    """Share this poller's state through the database, since only one backend worker runs the bots
    and the status request may reach any worker. Written on change, and as a heartbeat each minute."""
    state = _pollers[segment]
    now = time.time()
    current = (state.get("username"), state.get("error"))
    if current == state.get("published") and now - state.get("publishedAt", 0) < STATUS_HEARTBEAT_SECONDS:
        return
    try:
        with store.update_value(POLLER_STATUS, {}) as status:
            status[0][segment] = {"username": current[0], "error": current[1], "at": now}
        state["published"], state["publishedAt"] = current, now
    except Exception:
        pass  # status display only; never stop the poller over it


def _poll(segment: str, token: str) -> None:
    state = _pollers[segment]
    while not _stop.is_set():
        try:
            state["username"] = _telegram(token, "getMe")["username"]
            state["error"] = None
            break
        except Exception as err:
            state["error"] = f"Bot token rejected or Telegram unreachable: {err}"
            _publish_status(segment)
            _stop.wait(60)

    while not _stop.is_set():
        _publish_status(segment)
        try:
            offset = store.get_value(OFFSETS, {}).get(segment)
            # Long poll: Telegram holds the request up to 25 s until a message arrives
            res = httpx.post(f"{TELEGRAM_API}/bot{token}/getUpdates",
                             json={"offset": offset, "timeout": 25, "allowed_updates": ["message"]}, timeout=40)
            updates = res.json()
            if not updates.get("ok"):
                raise RuntimeError(updates.get("description"))
            state["error"] = None
            for update in updates["result"]:
                # Advance the offset first so a crash in one message can never re-send it
                with store.update_value(OFFSETS, {}) as offsets:
                    offsets[0][segment] = update["update_id"] + 1
                try:
                    handle_update(segment, token, update)
                except Exception as err:
                    state["error"] = f"Last message failed: {err}"
        except Exception as err:
            state["error"] = f"Polling: {err}"
            _stop.wait(10)


def claim_poller_role() -> bool:
    """True in exactly one backend worker: the one holding the database's poller lock.

    The lock lives as long as this worker's connection, so if that worker dies another one can
    take over on its next start. SQLite (local development) runs a single worker anyway.
    """
    global _poller_lock_conn
    db = store.backend()
    if db.name != "postgres":
        return True
    import psycopg
    conn = psycopg.connect(os.environ["DATABASE_URL"], autocommit=True)
    if conn.execute("SELECT pg_try_advisory_lock(%s)", (_POLLER_LOCK_KEY,)).fetchone()[0]:
        _poller_lock_conn = conn
        return True
    conn.close()
    return False


def start_pollers() -> None:
    for segment, token in settings()["bots"].items():
        if segment in _pollers:
            continue
        _pollers[segment] = {"username": None, "error": None}
        thread = threading.Thread(target=_poll, args=(segment, token), name=f"telegram-{segment}", daemon=True)
        _pollers[segment]["thread"] = thread
        thread.start()


def stop_pollers() -> None:
    _stop.set()


# ==========================================
# API: Paid client sync and broadcast log
# ==========================================
class PaidClientSync(BaseModel):
    clients: List[dict]


@router.get("/api/paid-clients")
def get_paid_clients(current_user: dict = Depends(require_feature("telegram-control"))):
    return {"clients": store.all(PAID_CLIENTS), "deletedIds": store.get_value(DELETED_PAID, [])}


@router.post("/api/paid-clients/sync")
def sync_paid_clients(req: PaidClientSync, current_user: dict = Depends(require_roles(ADMIN_ROLES))):
    """Upsert by id: browsers hold different subsets, so a sync never removes another browser's clients."""
    if len(req.clients) > MAX_PAID_CLIENTS:
        raise HTTPException(status_code=400, detail=f"At most {MAX_PAID_CLIENTS} paid clients can be synced.")
    incoming = {}
    for client in req.clients:
        if not isinstance(client.get("id"), str) or not client["id"]:
            raise HTTPException(status_code=400, detail="Every paid client needs an id.")
        incoming[client["id"]] = {k: client.get(k) for k in PAID_FIELDS if k != "segments" or k in client}
    with store.transaction():
        for deleted_id in store.get_value(DELETED_PAID, []):
            incoming.pop(deleted_id, None)
        for paid_id, client in incoming.items():
            existing = store.get(PAID_CLIENTS, paid_id)
            if existing is None or any(existing.get(k) != v for k, v in client.items()):
                store.put(PAID_CLIENTS, paid_id, {**(existing or {}), **client})
        return {"count": store.count(PAID_CLIENTS)}


def forget_paid_client(paid_id: str) -> None:
    """Delete a Paid client and remember the id, so no browser can bring it back."""
    with store.transaction():
        store.delete(PAID_CLIENTS, paid_id)
        with store.update_value(DELETED_PAID, []) as deleted:
            if paid_id not in deleted[0]:
                deleted[0] = [*deleted[0], paid_id]


@router.delete("/api/paid-clients/{paid_id}")
def delete_paid_client(paid_id: str, current_user: dict = Depends(require_roles(ADMIN_ROLES))):
    forget_paid_client(paid_id)
    return {"deleted": paid_id}


@router.get("/api/broadcasts")
def get_broadcasts(current_user: dict = Depends(require_feature("telegram-control"))):
    cfg = settings()
    segments = []
    shared = store.get_value(POLLER_STATUS, {})
    for segment in cfg["bots"]:
        if segment in _pollers:
            state, alive = _pollers[segment], not _stop.is_set()
        else:
            # The bots run in another worker: trust its status while the heartbeat is fresh
            state = shared.get(segment) or {}
            alive = time.time() - state.get("at", 0) < 2.5 * STATUS_HEARTBEAT_SECONDS
        segments.append({
            "segment": segment,
            "botUsername": state.get("username"),
            "running": bool(state.get("username")) and alive,
            "error": state.get("error") if alive or not state else "No status from the bot worker for over 2 minutes",
            "activeClients": len(recipients(segment, cfg)),
            "target": target_for(segment, cfg),
            "isBot4": segment == bot4_segment(cfg),
        })
    senders = store.get_value(SENDERS, {})
    return {
        "config": {
            "smsReady": not config_problems(cfg),
            "problems": config_problems(cfg),
            "sender": cfg["sender"],
            "service": cfg["service"],
            "messageFormat": cfg["message_format"],
            "testRecipients": [mask_phone(p) for p in cfg["test_recipients"]],
            "dryRun": cfg["dry_run"],
            "blockedHours": f"{cfg['blocked_hours'][0]}:00-{cfg['blocked_hours'][1]}:00 IST" if cfg["blocked_hours"] else None,
            "allowedPhones": [mask_phone(p) for p in sorted(cfg["allowed_phones"])],
        },
        "segments": segments,
        "scopes": SCOPES,
        "bot4Segment": bot4_segment(cfg),
        "demoClients": len(demo_clients()),
        "senders": [{"telegramUserId": uid, "name": s.get("name"), "phone": mask_phone(s.get("phone")),
                     "authorizedAt": s.get("authorizedAt"), "stillAllowed": s.get("phone") in cfg["allowed_phones"]}
                    for uid, s in senders.items()],
        "broadcasts": list(reversed(store.all(BROADCASTS)))[:MAX_LOGGED_BROADCASTS],
    }


class ClientRef(BaseModel):
    kind: str
    id: str


class BroadcastTarget(BaseModel):
    scope: str
    service: Optional[str] = ""
    clients: List[ClientRef] = []


@router.put("/api/broadcasts/targets/{segment}")
def save_target(segment: str, req: BroadcastTarget, current_user: dict = Depends(require_feature("telegram-control"))):
    """Who this segment's bot sends to: a target scope, the service for the service scopes, and the selected clients."""
    cfg = settings()
    bot = next((s for s in cfg["bots"] if _same_segment(s, segment)), None)
    if not bot:
        raise HTTPException(status_code=404, detail=f"No bot is configured for the segment '{segment}'.")
    if req.scope not in SCOPES:
        raise HTTPException(status_code=400, detail="Unknown target scope.")
    service = (req.service or "").strip()[:120]
    if req.scope in ("service", "selected_service") and not service:
        raise HTTPException(status_code=400, detail="Choose the service whose clients get the calls.")
    clients, seen = [], set()
    for ref in req.clients:
        key = (ref.kind, ref.id.strip())
        if ref.kind in ("paid", "lead") and key[1] and key not in seen:
            seen.add(key)
            clients.append({"kind": ref.kind, "id": key[1][:200]})
    if len(clients) > MAX_SELECTED_CLIENTS:
        raise HTTPException(status_code=400, detail=f"Select at most {MAX_SELECTED_CLIENTS} clients.")
    with store.update_value(TARGETS, {}) as box:
        box[0] = {**(box[0] or {}), bot: {"scope": req.scope, "service": service, "clients": clients,
                                          "updatedBy": current_user.get("name"),
                                          "updatedAt": datetime.now(timezone.utc).isoformat()}}
    return {"segment": bot, "target": target_for(bot, cfg), "recipients": len(recipients(bot, cfg))}


class TestCall(BaseModel):
    segment: str
    call: str


@router.post("/api/broadcasts/test")
def send_test_call(req: TestCall, current_user: dict = Depends(require_roles(["Super Admin"]))):
    """Send a call from the CRM to the test numbers only, to check the SMS wording before going live."""
    if not req.call.strip() or not req.segment.strip():
        raise HTTPException(status_code=400, detail="Enter a segment and the call text.")
    return broadcast(req.segment.strip(), req.call, {"name": f"{current_user['name']} (CRM test)", "phone": ""}, test_only=True)
