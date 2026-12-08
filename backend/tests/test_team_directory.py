"""Teams come from a per-worker reporting map that is rebuilt only when the users collection changes."""


def test_team_follows_reporting_changes_immediately(crm):
    from backend import sync
    manager = next(u for u in crm.store.all("users") if u["role"] == "Manager")
    exec_ = next(u for u in crm.store.all("users") if u["role"] == "Executive")
    before = sync.team_ids(manager)

    moved = {**exec_, "reportingTo": manager["name"]}
    crm.store.put("users", exec_["id"], moved)
    assert exec_["id"] in sync.team_ids(manager)

    crm.store.put("users", exec_["id"], {**moved, "reportingTo": "Somebody Else"})
    assert exec_["id"] not in sync.team_ids(manager)
    crm.store.put("users", exec_["id"], exec_)
    assert sync.team_ids(manager) == before


def test_reporting_map_is_not_reloaded_while_users_are_unchanged(crm, monkeypatch):
    from backend import sync
    manager = next(u for u in crm.store.all("users") if u["role"] == "Manager")
    sync.team_ids(manager)
    loads = []
    real_all = crm.store.all
    monkeypatch.setattr(sync.store, "all", lambda c, *a, **k: loads.append(c) or real_all(c, *a, **k))
    for _ in range(50):
        sync.team_ids(manager)
    assert "users" not in loads
