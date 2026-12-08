"""Fresh-database seeding on servers, and the server-side password reset tool."""
import secrets

import pytest

import backend.database as seed


def _seeded(monkeypatch, creds):
    import backend.db_init as db_init
    put = []
    monkeypatch.setattr(db_init, "read_credentials_file", lambda: creds)
    monkeypatch.setattr(db_init.store, "put", lambda collection, rid, doc: put.append(doc))
    db_init._seed_users()
    return put


def test_server_seed_creates_only_listed_accounts_and_the_super_admin(crm, monkeypatch):
    listed = next(u for u in seed.USERS_DB if u["role"] == "Executive")
    users = _seeded(monkeypatch, {listed["email"].lower(): "Listed-Pass-123"})
    assert {u["role"] for u in users} == {"Super Admin", "Executive"}
    assert len(users) == 1 + len([u for u in seed.USERS_DB if u["role"] == "Super Admin"])
    assert all("password" not in u for u in users)


def test_empty_credentials_file_seeds_only_the_super_admin_without_a_password(crm, monkeypatch):
    users = _seeded(monkeypatch, {})
    assert [u["role"] for u in users] == ["Super Admin"]
    assert users[0]["passwordHash"] is None  # cannot sign in until reset_password sets one


def test_local_development_without_credentials_file_seeds_every_sample_account(crm, monkeypatch):
    assert len(_seeded(monkeypatch, None)) == len(seed.USERS_DB)


def test_reset_password_changes_only_that_account(crm):
    from backend import reset_password as tool
    email = "superadmin@company.com"
    new_password = f"Reset-{secrets.token_hex(8)}"
    tool.reset_password(email, new_password)
    assert crm.login(email, new_password).status_code == 200
    assert crm.login(email, crm.creds[email]).status_code == 401
    other = "admin@company.com"
    assert crm.login(other).status_code == 200


def test_reset_password_rejects_unknown_accounts_and_weak_passwords(crm):
    from backend import reset_password as tool
    with pytest.raises(ValueError):
        tool.reset_password("nobody@example.invalid", f"Strong-{secrets.token_hex(8)}")
    with pytest.raises(Exception) as weak:
        tool.reset_password("admin@company.com", "short")
    assert "10 characters" in str(getattr(weak.value, "detail", weak.value))
