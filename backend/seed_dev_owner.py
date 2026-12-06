"""Create (or reset) the hidden dev-super-admin — the vendor's own kill-switch owner.

This role is NEVER creatable through the UI or API; it exists only because the vendor ran this
script on the server. It outranks Super Admin, has every power, is filtered out of all user
listings, and is presented to the client as "Super Admin" so a client's own Super Admin never
learns it exists (see backend/auth.py).

Run on the server (inside the backend container / venv):

    python -m backend.seed_dev_owner --email you@vendor.example --mobile 9000000000 --name "You"
    python -m backend.seed_dev_owner --email you@vendor.example --reset        # change the password

The password comes from CRM_DEV_OWNER_PASSWORD if set, else a hidden prompt (never on the command
line). Unset that env var again after seeding.
"""
import argparse
import getpass
import os
import sys
import uuid

try:
    from backend import store
    from backend.auth import DEV_SUPER_ADMIN, set_user_password, validate_password_strength
except ImportError:
    import store
    from auth import DEV_SUPER_ADMIN, set_user_password, validate_password_strength


def _digits(v: str) -> str:
    return "".join(c for c in (v or "") if c.isdigit())


def _find(email: str, mobile: str):
    email = (email or "").strip().lower()
    mob = _digits(mobile)
    for u in store.all("users"):
        if email and (u.get("email") or "").lower() == email:
            return u
        if mob and _digits(u.get("mobile")) == mob:
            return u
    return None


def _read_password() -> str:
    pw = os.environ.get("CRM_DEV_OWNER_PASSWORD")
    if not pw:
        pw = getpass.getpass("New dev-super-admin password: ")
        if pw != getpass.getpass("Confirm password: "):
            sys.exit("Passwords did not match.")
    validate_password_strength(pw)  # same strength rules as the rest of the CRM
    return pw


def main() -> None:
    p = argparse.ArgumentParser(description="Create or reset the hidden dev-super-admin owner.")
    p.add_argument("--email", required=True)
    p.add_argument("--mobile", default="")
    p.add_argument("--name", default="Dev Owner")
    p.add_argument("--reset", action="store_true", help="reset the password of the existing owner")
    args = p.parse_args()

    existing = _find(args.email, args.mobile)
    if existing and not args.reset:
        if existing.get("role") != DEV_SUPER_ADMIN:
            sys.exit("A user with this email/mobile already exists and is NOT the dev owner. Use a different identity.")
        sys.exit("The dev owner already exists. Use --reset to change its password.")
    if not existing and args.reset:
        sys.exit("No dev owner found for that email/mobile; run without --reset to create it.")

    password = _read_password()

    if args.reset:
        set_user_password(existing, password)
        existing["tokenVersion"] = existing.get("tokenVersion", 0) + 1  # sign out any old sessions
        store.put("users", existing["id"], existing)
        print(f"Password reset for dev-super-admin {existing['email']}.")
        return

    user = {
        "id": f"usr-{uuid.uuid4().hex[:12]}",
        "name": args.name,
        "mobile": _digits(args.mobile),
        "role": DEV_SUPER_ADMIN,
        "email": args.email.strip().lower(),
        "reportingTo": "",
        "employeeId": f"DEV-{uuid.uuid4().hex[:4].upper()}",
        "status": "Active",
        "tokenVersion": 0,
        "payType": None,
        "payDetails": {},
        "documents": [],
    }
    set_user_password(user, password)
    store.put("users", user["id"], user)
    print(f"Created hidden dev-super-admin {user['email']} (employeeId {user['employeeId']}).")
    print("It is filtered from all user lists and appears as 'Super Admin' to the client. Sign in as usual.")


if __name__ == "__main__":
    main()
