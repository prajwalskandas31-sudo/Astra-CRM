"""Set one account's password from the server, e.g. when the only Super Admin is locked out.

Run on the server (inside the backend container):

    docker compose exec backend python -m backend.reset_password --email superadmin@company.com

The password is typed at a hidden prompt (twice), never on the command line, and must meet the same
strength rules as the CRM. Every session of that account ends. The hidden dev-super-admin has its own
tool (backend/seed_dev_owner.py) and is not touched here.
"""
import argparse
import getpass
import sys

try:
    from backend import store
    from backend.auth import DEV_SUPER_ADMIN, set_user_password, validate_password_strength
except ImportError:
    import store
    from auth import DEV_SUPER_ADMIN, set_user_password, validate_password_strength


def find_user(email: str):
    email = (email or "").strip().lower()
    return next((u for u in store.all("users") if (u.get("email") or "").lower() == email), None)


def reset_password(email: str, password: str) -> dict:
    """Validate and store the new password; raises ValueError for an unknown or protected account."""
    user = find_user(email)
    if not user or user.get("role") == DEV_SUPER_ADMIN:
        raise ValueError(f"No account with the email {email!r}.")
    validate_password_strength(password)
    set_user_password(user, password)
    store.put("users", user["id"], user)
    return user


def main() -> None:
    ap = argparse.ArgumentParser(description="Set one account's password at a hidden prompt.")
    ap.add_argument("--email", required=True)
    args = ap.parse_args()
    if not find_user(args.email):
        sys.exit(f"No account with the email {args.email!r}.")
    password = getpass.getpass("New password: ")
    if password != getpass.getpass("Confirm password: "):
        sys.exit("The passwords do not match; nothing changed.")
    try:
        user = reset_password(args.email, password)
    except ValueError as e:
        sys.exit(str(e))
    except Exception as e:  # validate_password_strength raises HTTPException with a readable detail
        sys.exit(getattr(e, "detail", str(e)))
    print(f"Password set for {user['name']} ({user['email']}). Their other sessions have ended.")


if __name__ == "__main__":
    main()
