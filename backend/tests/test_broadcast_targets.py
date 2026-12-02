"""Telegram Control Block: every bot's calls go to the active Paid clients with its segment ticked, and Bot 4's
also go to the Demo Clients by SMS."""
import json
from datetime import datetime, timedelta

import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
BOTS = {"NSE DERIVATIVES": "1:a", "MCX DERIVATIVES": "2:b", "BSE DERIVATIVES": "3:c", "NSE BSE EQUITY": "4:d"}
BOT1, BOT4 = "NSE DERIVATIVES", "NSE BSE EQUITY"


def day(offset):
    return (datetime.now() + timedelta(days=offset)).strftime("%Y-%m-%d")


def paid(cid, phone, service="Index Options", segments=(), end=None):
    return {"id": cid, "clientName": f"Client {cid}", "phone": phone, "serviceName": service, "status": "Active",
            "serviceStartDate": day(-10), "serviceEndDate": end or day(30), "segments": list(segments)}


@pytest.fixture
def bc(crm):
    b = crm.broadcasts
    with open(b.ENV_PATH, "w", encoding="utf-8") as f:
        f.write(f"TELEGRAM_BOTS={json.dumps(BOTS)}\nSMS_DRY_RUN=1\n")
    for name in (b.PAID_CLIENTS, "leads"):
        for rec in b.store.all(name):
            b.store.delete(name, rec["id"])
    b.store.put_many(b.PAID_CLIENTS, [
        paid("p1", "9000000001", segments=(BOT1, BOT4)),
        paid("p2", "9000000002", service="Stock Cash"),
        paid("p3", "9000000003", service="Stock Cash", end=day(-1)),  # expired: never gets calls
    ])
    b.store.put_many("leads", [
        {"id": "l1", "contactPerson": "Demo One", "phone": "9000000011", "disposition": "Give Demo Call"},
        {"id": "l2", "contactPerson": "Plain Lead", "phone": "9000000012", "disposition": "New Lead"},
        {"id": "l3", "contactPerson": "Demo Dup", "phone": "9000000001", "disposition": "give demo call"},
    ])
    return b


def phones(rows):
    return sorted(r["phone"] for r in rows)


def test_each_bot_sends_to_its_ticked_active_clients(bc):
    assert bc.bot4_segment() == BOT4
    assert phones(bc.recipients(BOT1)) == ["9000000001"]
    assert bc.recipients("MCX DERIVATIVES") == []
    # Ticking a segment for p2 routes that bot to p2; the expired p3 never gets calls, even when ticked
    bc.store.put(bc.PAID_CLIENTS, "p2", {**bc.store.get(bc.PAID_CLIENTS, "p2"), "segments": ["MCX DERIVATIVES"]})
    bc.store.put(bc.PAID_CLIENTS, "p3", {**bc.store.get(bc.PAID_CLIENTS, "p3"), "segments": ["MCX DERIVATIVES"]})
    assert phones(bc.recipients("MCX DERIVATIVES")) == ["9000000002"]


def test_bot4_also_sends_to_the_demo_clients(bc):
    assert phones(bc.demo_clients()) == ["9000000001", "9000000011"]
    assert phones(bc.recipients(BOT1)) == ["9000000001"]  # Demo Clients only ride on Bot 4
    assert phones(bc.recipients(BOT4)) == ["9000000001", "9000000011"]  # one SMS per number
    record = bc.broadcast(BOT4, "NIFTY 24500 CE Buy 120", {"name": "t", "phone": ""})
    assert record["activeClients"] == 2 and record["demoClients"] == 1 and record["targetScope"] == bc.TARGET_SCOPE


def test_old_target_scope_endpoint_is_gone(crm, bc):
    res = crm.client.put(f"/api/broadcasts/targets/{BOT1}", json={"scope": "all_clients"}, headers=bearer(crm.token(SA)))
    assert res.status_code in (404, 405)
