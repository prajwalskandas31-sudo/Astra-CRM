"""Telegram Control Block: who each bot's calls go to (target scope, selected clients) and the Demo Clients
that get every Bot 4 call by SMS."""
import json
from datetime import datetime, timedelta

import pytest

from backend.tests.conftest import bearer

SA = "superadmin@company.com"
EXEC = "tajayvarma76@gmail.com"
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
    b.store.set_value(b.TARGETS, {})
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


def test_nothing_changes_until_a_target_is_saved(bc):
    assert bc.bot4_segment() == BOT4
    assert phones(bc.recipients(BOT1)) == ["9000000001"]  # its ticked client, as before
    # Bot 4 starts with its ticked clients as the selection, plus the Demo Clients (one SMS per number)
    assert phones(bc.recipients(BOT4)) == ["9000000001", "9000000011"]


def test_demo_clients_are_the_give_demo_call_leads(bc):
    assert phones(bc.demo_clients()) == ["9000000001", "9000000011"]
    assert phones(bc.recipients(BOT1)) == ["9000000001"]  # Demo Clients only ride on Bot 4


def save(crm, segment, token=None, **body):
    return crm.client.put(f"/api/broadcasts/targets/{segment}", json=body, headers=bearer(token or crm.token(SA)))


def test_scopes(crm, bc):
    assert save(crm, BOT1, scope="all_clients").status_code == 200
    assert phones(bc.recipients(BOT1)) == ["9000000001", "9000000002"]  # never the expired p3

    assert save(crm, BOT1, scope="service", service="stock cash").status_code == 200
    assert phones(bc.recipients(BOT1)) == ["9000000002"]

    assert save(crm, BOT1, scope="selected", clients=[{"kind": "lead", "id": "l2"}, {"kind": "paid", "id": "p3"}]).status_code == 200
    assert phones(bc.recipients(BOT1)) == ["9000000012"]  # the lead; the expired client is skipped

    res = save(crm, BOT1, scope="selected_service", service="Index Options", clients=[{"kind": "lead", "id": "l2"}])
    assert res.status_code == 200 and res.json()["recipients"] == 2
    assert phones(bc.recipients(BOT1)) == ["9000000001", "9000000012"]


def test_bot4_sends_to_the_selected_clients_and_the_demo_clients(crm, bc):
    assert save(crm, BOT4, scope="selected", clients=[{"kind": "paid", "id": "p2"}, {"kind": "lead", "id": "l2"}]).status_code == 200
    assert phones(bc.recipients(BOT4)) == ["9000000001", "9000000002", "9000000011", "9000000012"]
    record = bc.broadcast(BOT4, "NIFTY 24500 CE Buy 120", {"name": "t", "phone": ""})
    assert record["activeClients"] == 4 and record["demoClients"] == 2 and record["targetScope"] == "Selected Clients"


def test_bad_requests(crm, bc):
    assert save(crm, "NO SUCH BOT", scope="all_clients").status_code == 404
    assert save(crm, BOT1, scope="everyone").status_code == 400
    assert save(crm, BOT1, scope="service").status_code == 400  # no service chosen
    assert save(crm, BOT1, token=crm.token(EXEC), scope="all_clients").status_code == 403
