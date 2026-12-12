"""Audit Logs: who did what, when, from where, on which record, with every field's old and new value.

Seen only by the hidden dev-super-admin (everyone else gets 404, so the screen's existence is not revealed).
Append-only: there is no endpoint that edits or deletes an entry; entries older than RETENTION_DAYS are removed
by a daily clean-up.

What is recorded:
- Every saved change to any record (create / update / delete), field by field. This hooks into store.put_pairs and
  store.delete_many inside the same transaction, so whatever screen, endpoint or background job saved it, it is
  logged, and a save that was rolled back is never logged.
- Sign-in, failed sign-in, blocked sign-in, sign-out.
- Every non-GET request (path and result), every download / export, and every refused (403) request.
- Screens opened and downloads made in the browser (POST /api/audit/event).

Never recorded: passwords, password hashes, tokens, API keys, OTPs, file contents (their size is shown instead).
"""
import csv
import io
import json
import re
import threading
import time
import uuid
import contextvars
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

try:
    from backend import store
    from backend.auth import get_current_user, is_dev_owner, SECRET_KEY, ALGORITHM
except ImportError:
    import store
    from auth import get_current_user, is_dev_owner, SECRET_KEY, ALGORITHM

RETENTION_DAYS = 365
BULK_CREATE_SUMMARY = 500   # this many new records in one write (a bulk upload) are logged as one entry
MAX_VALUE_CHARS = 1500          # one old / new value in an entry
MAX_CHANGES_CHARS = 40_000      # all of an entry's changes
BIG_TEXT_CHARS = 4000           # longer strings are file contents / images: shown as their size
MAX_PAGE = 500
MAX_EXPORT = 100_000

# Never logged: login counters, the log itself
SKIPPED_COLLECTIONS = {"login_failures", "login_known_addresses"}
# Internal values the server updates on its own all day (counters, poller offsets, delivery logs)
NOISE_VALUES = {"dailyCreateCounts", "panDetailsLookups", "telegramOffsets", "telegramPollerStatus",
                "broadcastGroupOffset", "broadcastGroupStatus", "saleReviewOffset", "saleReviewOutbox",
                "emailBounceScan", "upstoxLoginStates", "welcomeKitLog", "serviceExpiryLog", "emailFailureLog",
                "researchRecoCaptured", "pollerRole", "broadcastPollerRole"}
# Values whose whole content is a secret: the change is logged, the value never is
SECRET_VALUES = {"cvlKraToken", "upstoxAnalyticsToken", "upstoxSession"}
# Collections the server fills on its own; logged only when a person's request did it
SYSTEM_ONLY = {"notifications"}
# Fields that change on every save and say nothing by themselves
IGNORED_FIELDS = {"updatedAt", "updated_at", "lastModified", "lastSyncedAt", "_rev", "seq"}
SECRET_FIELD = re.compile(r"password|passwd|passcode|secret|token|api_?key|hash|private_?key|cookie|^otp|otp$", re.IGNORECASE)
LABEL_FIELDS = ("name", "clientName", "fullName", "title", "leadName", "subject", "email", "mobile", "phone", "id")

ACTION_LABELS = {
    "create": "Created", "update": "Updated", "delete": "Deleted", "settings": "Changed setting",
    "login": "Signed in", "login_failed": "Failed sign-in", "login_blocked": "Blocked sign-in", "logout": "Signed out",
    "request": "Action", "download": "Download", "denied": "Refused", "view": "Opened screen", "client": "Browser action",
}

router = APIRouter(tags=["audit"])


# ==========================================
# Who is doing it (request context)
# ==========================================
class _Context:
    __slots__ = ("ip", "user_agent", "method", "path", "request_id", "token", "_actor", "actor_override")

    def __init__(self, ip="", user_agent="", method="", path="", token=""):
        self.ip, self.user_agent, self.method, self.path, self.token = ip, user_agent, method, path, token
        self.request_id = uuid.uuid4().hex[:12]
        self._actor = None
        self.actor_override = None

    def actor(self) -> dict:
        if self.actor_override is not None:
            return self.actor_override
        if self._actor is None:
            self._actor = _actor_from_token(self.token)
        return self._actor


_ctx: contextvars.ContextVar = contextvars.ContextVar("crm_audit_ctx", default=None)
SYSTEM_ACTOR = {"id": "system", "name": "System", "role": "Background job", "email": ""}
ANONYMOUS = {"id": "", "name": "Not signed in", "role": "", "email": ""}


def _actor_of(user: Optional[dict]) -> dict:
    if not user:
        return dict(ANONYMOUS)
    return {"id": user.get("id") or "", "name": user.get("name") or "", "role": user.get("role") or "",
            "email": user.get("email") or ""}


def _actor_from_token(token: str) -> dict:
    """The signed-in user of a request. The signature is checked; expiry is not (an expired session's request is
    still attributed to the person who sent it, and it was refused anyway)."""
    if not token:
        return dict(ANONYMOUS)
    try:
        import jwt
        payload = jwt.decode(token, SECRET_KEY, algorithms=[ALGORITHM], options={"verify_exp": False})
        return _actor_of(store.get("users", payload.get("sub") or "")) if payload.get("sub") else dict(ANONYMOUS)
    except Exception:
        return dict(ANONYMOUS)


def _client_ip(headers: dict, client) -> str:
    return headers.get("x-real-ip") or (headers.get("x-forwarded-for") or "").split(",")[0].strip() \
        or (client[0] if client else "")


def set_actor(user: Optional[dict]) -> None:
    """Attribute the rest of this request to `user` (sign-in, where there is no token yet)."""
    ctx = _ctx.get()
    if ctx is not None:
        ctx.actor_override = _actor_of(user)


# ==========================================
# Turning a save into readable entries
# ==========================================
_secret_keys: dict = {}


def _is_secret(key: str) -> bool:
    hit = _secret_keys.get(key)
    if hit is None:
        hit = bool(SECRET_FIELD.search(key))
        if len(_secret_keys) < 50_000:
            _secret_keys[key] = hit
    return hit


def _redact(value, key: str = ""):
    if key and _is_secret(key):
        return "[hidden]" if value not in (None, "") else value
    if isinstance(value, dict):
        return {k: _redact(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact(v) for v in value]
    if isinstance(value, str) and len(value) > BIG_TEXT_CHARS:
        return f"[file or long text, {len(value) // 1024} KB]"
    return value


def _clip(value):
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= MAX_VALUE_CHARS else value[:MAX_VALUE_CHARS] + "…"
    text = json.dumps(value, ensure_ascii=False, default=str)
    return value if len(text) <= MAX_VALUE_CHARS else text[:MAX_VALUE_CHARS] + "…"


_MISSING = object()


def _diff(old: dict, new: dict, prefix: str = "", depth: int = 0) -> list:
    changes = []
    for key in list(dict.fromkeys([*old.keys(), *new.keys()])):
        if key in IGNORED_FIELDS:
            continue
        o, n = old.get(key, _MISSING), new.get(key, _MISSING)
        if o == n:
            continue
        field = f"{prefix}{key}"
        if _is_secret(key):
            # never the value itself, only that it changed
            changes.append({"field": field, "old": "[hidden]" if o not in (_MISSING, None, "") else None,
                            "new": "[hidden, changed]" if n not in (_MISSING, None, "") else None})
        elif isinstance(o, dict) and isinstance(n, dict) and depth < 2:
            changes += _diff(o, n, f"{field}.", depth + 1)
        elif isinstance(o, list) and isinstance(n, list) and len(n) > len(o) and n[:len(o)] == o:
            changes.append({"field": field, "added": _clip(_redact(n[len(o):]))})   # history lines appended
        else:
            changes.append({"field": field,
                            "old": None if o is _MISSING else _clip(_redact(o)),
                            "new": None if n is _MISSING else _clip(_redact(n))})
    return changes


def _filled(doc: dict, side: str) -> list:
    """Every filled field of a created (side "new") or deleted (side "old") record."""
    return [{"field": k, side: _clip(v)} for k, v in doc.items()
            if k not in IGNORED_FIELDS and v not in (None, "", [], {})]


def _label(doc: Optional[dict], rid: str) -> str:
    for key in LABEL_FIELDS:
        value = (doc or {}).get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()[:80]
    return rid


def _fit(changes: list) -> str:
    text = json.dumps(changes, ensure_ascii=False, default=str)
    if len(text) <= MAX_CHANGES_CHARS:
        return text
    kept = []
    for change in changes:
        kept.append(change)
        if len(json.dumps(kept, ensure_ascii=False, default=str)) > MAX_CHANGES_CHARS - 200:
            kept.pop()
            break
    kept.append({"field": "…", "note": f"{len(changes) - len(kept)} more fields changed (too long to keep)"})
    return json.dumps(kept, ensure_ascii=False, default=str)


def _is_file_collection(collection: str) -> bool:
    low = collection.lower()
    return low.endswith("files") or low.endswith("pdfs") or low.endswith("outbox")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


_COLUMNS = ("at", "actor_id", "actor_name", "actor_role", "ip", "user_agent", "method", "path", "action",
            "collection", "record_id", "summary", "changes", "status", "request_id")
_INSERT = f"INSERT INTO audit_log ({', '.join(_COLUMNS)}) VALUES ({', '.join('?' for _ in _COLUMNS)})"


def _row(action: str, summary: str, *, collection=None, record_id=None, changes=None, status=None,
         actor: Optional[dict] = None, ctx: Optional[_Context] = None) -> tuple:
    ctx = ctx if ctx is not None else _ctx.get()
    who = actor or (ctx.actor() if ctx is not None else SYSTEM_ACTOR)
    if ctx is None and not actor:
        path = f"background: {threading.current_thread().name}"
    else:
        path = ctx.path if ctx is not None else ""
    return (_now(), who.get("id"), who.get("name"), who.get("role"), ctx.ip if ctx else "",
            (ctx.user_agent if ctx else "")[:300], ctx.method if ctx else "", path[:300], action,
            collection, record_id, (summary or "")[:1000], changes, status, ctx.request_id if ctx else None)


class _Listener:
    """Called by store inside every save's transaction."""

    def wants(self, collection: str) -> bool:
        if collection in SKIPPED_COLLECTIONS:
            return False
        if collection in SYSTEM_ONLY and _ctx.get() is None:
            return False
        return True

    def wants_old(self, collection: str) -> bool:
        return not _is_file_collection(collection)

    def written(self, conn, db, collection: str, changes: list) -> None:
        rows = []
        created = [(rid, new) for rid, old, new in changes if old is None and new is not None]
        if len(created) >= BULK_CREATE_SUMMARY and not _is_file_collection(collection) and collection != "kv":
            # A bulk upload (100,000+ new leads): one entry per batch, not one per record. Each record keeps its
            # own source (file, uploader); edits and deletes are still logged record by record below.
            rows.append(self._bulk_entry(collection, created))
            changes = [c for c in changes if not (c[1] is None and c[2] is not None)]
        for rid, old, new in changes:
            entry = self._entry(collection, rid, old, new)
            if entry is not None:
                rows.append(entry)
        if rows:
            conn.cursor().executemany(db.sql(_INSERT), rows)

    def _bulk_entry(self, collection, created):
        files = {str(d.get("sourceFileName") or "") for _, d in created if isinstance(d, dict)} - {""}
        source = f" from file '{next(iter(files))}'" if len(files) == 1 else (f" from {len(files)} files" if files else "")
        ids = [rid for rid, _ in created]
        details = [{"field": "records added", "new": len(ids)},
                   {"field": "first record", "new": _label(_redact(created[0][1]), ids[0])},
                   {"field": "ids", "new": _clip(", ".join(ids[:200]) + (f" … +{len(ids) - 200} more" if len(ids) > 200 else ""))}]
        if files:
            details.append({"field": "source files", "new": _clip(", ".join(sorted(files)))})
        return _row("create", f"Added {len(ids):,} {collection} records in one batch{source}", collection=collection,
                    record_id=ids[0], changes=_fit(details))

    def _entry(self, collection, rid, old, new):
        if collection == "kv":
            if rid in NOISE_VALUES:
                return None
            if rid in SECRET_VALUES:
                return _row("settings", f"Changed {rid} (secret value not shown)", collection="kv", record_id=rid)
            o = _redact((old or {}).get("value"), rid)
            n = _redact((new or {}).get("value"), rid) if new is not None else None
            if o == n:
                return None
            if isinstance(o, dict) and isinstance(n, dict):
                diff = _diff(o, n)
            else:
                diff = [{"field": rid, "old": _clip(o), "new": _clip(n)}]
            if not diff:
                return None
            return _row("settings", f"Changed setting {rid}: " + ", ".join(c["field"] for c in diff[:6]),
                        collection="kv", record_id=rid, changes=_fit(diff))
        if _is_file_collection(collection):
            size = len(json.dumps(new, default=str)) // 1024 if new is not None else 0
            if new is None:
                return _row("delete", f"Deleted file {rid} from {collection}", collection=collection, record_id=rid)
            return _row("create" if old is None else "update", f"Saved file {rid} in {collection} ({size} KB)",
                        collection=collection, record_id=rid)
        if new is None:
            o = _redact(old or {})
            return _row("delete", f"Deleted {collection} '{_label(o, rid)}'", collection=collection, record_id=rid,
                        changes=_fit(_filled(o, "old")) if o else None)
        if old is None:
            n = _redact(new)
            return _row("create", f"Created {collection} '{_label(n, rid)}'", collection=collection, record_id=rid,
                        changes=_fit(_filled(n, "new")))
        n = new
        diff = _diff(old, new)
        if not diff:
            return None
        fields = ", ".join(c["field"] for c in diff[:5]) + (f" +{len(diff) - 5} more" if len(diff) > 5 else "")
        return _row("update", f"Updated {collection} '{_label(n, rid)}': {fields}", collection=collection,
                    record_id=rid, changes=_fit(diff))


store.set_write_listener(_Listener())


def record(action: str, summary: str, *, actor: Optional[dict] = None, collection=None, record_id=None,
           changes=None, status=None, ctx: Optional[_Context] = None) -> None:
    """Write one entry on its own (sign-in, sign-out, a request, a browser event). Never raises."""
    try:
        row = _row(action, summary, collection=collection, record_id=record_id,
                   changes=_fit(changes) if changes else None, status=status, actor=actor, ctx=ctx)
        db = store.backend()
        with store.transaction():
            with store._conn() as conn:
                conn.execute(db.sql(_INSERT), row)
    except Exception as exc:   # the log must never break the action being logged
        print(f"Audit log write failed: {exc}")


# ==========================================
# Request middleware (pure ASGI, so the context reaches the endpoint's thread)
# ==========================================
# Logged by their own explicit entries (or by the per-record entries of what they saved)
_REQUEST_SKIP = {"/api/sync", "/api/audit/event", "/api/auth/login", "/api/auth/logout", "/api/health"}
_DOWNLOAD = re.compile(r"(/pdf|/signed-pdf|/export|/download|\.csv|\.xlsx|\.pdf)(/|$|\?)", re.IGNORECASE)


class AuditMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") == "OPTIONS":
            return await self.app(scope, receive, send)
        headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in scope.get("headers") or []}
        auth = headers.get("authorization", "")
        token = auth.split(" ", 1)[1].strip() if auth.lower().startswith("bearer ") else ""
        path = scope.get("path") or ""
        query = (scope.get("query_string") or b"").decode("latin-1")
        ctx = _Context(ip=_client_ip(headers, scope.get("client")), user_agent=headers.get("user-agent", ""),
                       method=scope.get("method", ""), path=path + (f"?{query}" if query else ""), token=token)
        state = {"status": 0}

        async def capture(message):
            if message.get("type") == "http.response.start":
                state["status"] = message.get("status", 0)
            await send(message)

        reset = _ctx.set(ctx)
        try:
            await self.app(scope, receive, capture)
        finally:
            _ctx.reset(reset)
            status = state["status"]
            method = ctx.method
            if path.startswith("/api/") and path not in _REQUEST_SKIP and not path.startswith("/api/audit-logs/access"):
                action = None
                if status == 403:
                    action = "denied"
                elif method == "GET" and _DOWNLOAD.search(path):
                    action = "download"
                elif method != "GET":
                    action = "request"
                if action:
                    import anyio
                    await anyio.to_thread.run_sync(
                        lambda: record(action, f"{method} {path} → {status}", status=status, ctx=ctx))


# ==========================================
# Retention
# ==========================================
def prune(days: int = RETENTION_DAYS) -> int:
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="milliseconds")
    db = store.backend()
    with store.transaction():
        with store._conn() as conn:
            cur = conn.execute(db.sql("DELETE FROM audit_log WHERE at < ?"), (cutoff,))
            return cur.rowcount or 0


_pruner_started = False


def start_pruner() -> None:
    global _pruner_started
    if _pruner_started:
        return
    _pruner_started = True

    def loop():
        while True:
            try:
                removed = prune()
                if removed:
                    print(f"Audit log: removed {removed} entries older than {RETENTION_DAYS} days")
            except Exception as exc:
                print(f"Audit log clean-up failed: {exc}")
            time.sleep(24 * 3600)

    threading.Thread(target=loop, name="audit-log-retention", daemon=True).start()


# ==========================================
# Viewer API (dev-super-admin only; 404 for everyone else)
# ==========================================
def require_dev_owner(current_user: dict = Depends(get_current_user)) -> dict:
    if not is_dev_owner(current_user):
        raise HTTPException(status_code=404, detail="Not Found")
    return current_user


def _filters(start, end, actor, action, collection, record, q, ip, request_id=None):
    where, params = [], []
    if start:
        where.append("at >= ?"); params.append(start)
    if end:
        where.append("at <= ?"); params.append(end)
    if actor:
        where.append("actor_id = ?"); params.append(actor)
    if action:
        where.append("action = ?"); params.append(action)
    if collection:
        where.append("collection = ?"); params.append(collection)
    if record:
        where.append("record_id = ?"); params.append(record)
    if ip:
        where.append("ip = ?"); params.append(ip)
    if request_id:
        where.append("request_id = ?"); params.append(request_id)
    if q:
        like = f"%{q.lower()}%"
        where.append("(LOWER(summary) LIKE ? OR LOWER(COALESCE(changes, '')) LIKE ? OR LOWER(COALESCE(actor_name, '')) LIKE ?"
                     " OR LOWER(COALESCE(record_id, '')) LIKE ? OR LOWER(COALESCE(path, '')) LIKE ?)")
        params += [like] * 5
    return where, params


def _query(where: list, params: list, before_id: Optional[int], limit: int) -> list:
    if before_id:
        where = [*where, "id < ?"]; params = [*params, before_id]
    sql = f"SELECT id, {', '.join(_COLUMNS)} FROM audit_log"
    if where:
        sql += " WHERE " + " AND ".join(where)
    sql += " ORDER BY id DESC LIMIT ?"
    rows = store._rows(sql, [*params, limit])
    out = []
    for r in rows:
        item = dict(zip(("id", *_COLUMNS), r))
        try:
            item["changes"] = json.loads(item["changes"]) if item["changes"] else []
        except ValueError:
            item["changes"] = []
        out.append(item)
    return out


@router.get("/api/audit-logs/access")
def audit_access(_: dict = Depends(require_dev_owner)):
    return {"ok": True, "retentionDays": RETENTION_DAYS}


@router.get("/api/audit-logs")
def list_audit_logs(start: Optional[str] = None, end: Optional[str] = None, actor: Optional[str] = None,
                    action: Optional[str] = None, collection: Optional[str] = None, record: Optional[str] = None,
                    q: Optional[str] = Query(None, max_length=200), ip: Optional[str] = None,
                    request_id: Optional[str] = None, before_id: Optional[int] = None, limit: int = Query(200, ge=1, le=MAX_PAGE),
                    _: dict = Depends(require_dev_owner)):
    where, params = _filters(start, end, actor, action, collection, record, q, ip, request_id)
    items = _query(where, params, before_id, limit + 1)
    return {"items": items[:limit], "more": len(items) > limit}


@router.get("/api/audit-logs/options")
def audit_options(_: dict = Depends(require_dev_owner)):
    """Choices for the filters: people (from the user list), areas and actions seen in the log."""
    users = sorted(({"id": u["id"], "name": u.get("name") or u["id"], "role": u.get("role") or ""}
                    for u in store.all("users")), key=lambda u: u["name"].lower())
    collections = [r[0] for r in store._rows("SELECT DISTINCT collection FROM audit_log WHERE collection IS NOT NULL")]
    return {"users": users, "collections": sorted(collections),
            "actions": [{"id": k, "label": v} for k, v in ACTION_LABELS.items()]}


@router.get("/api/audit-logs/export.csv")
def export_audit_logs(start: Optional[str] = None, end: Optional[str] = None, actor: Optional[str] = None,
                      action: Optional[str] = None, collection: Optional[str] = None, record: Optional[str] = None,
                      q: Optional[str] = Query(None, max_length=200), ip: Optional[str] = None,
                      request_id: Optional[str] = None, _: dict = Depends(require_dev_owner)):
    where, params = _filters(start, end, actor, action, collection, record, q, ip, request_id)
    items = _query(where, params, None, MAX_EXPORT)
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["Time (UTC)", "Who", "Role", "Action", "Area", "Record", "What happened", "Changes",
                     "IP address", "Device / browser", "Request", "Result", "Request id"])
    for i in items:
        writer.writerow([i["at"], i["actor_name"], i["actor_role"], ACTION_LABELS.get(i["action"], i["action"]),
                         i["collection"] or "", i["record_id"] or "", i["summary"],
                         json.dumps(i["changes"], ensure_ascii=False) if i["changes"] else "",
                         i["ip"], i["user_agent"], f"{i['method']} {i['path']}".strip(), i["status"] or "",
                         i["request_id"] or ""])
    name = f"audit-log-{datetime.now(timezone.utc).strftime('%Y%m%d-%H%M')}.csv"
    return StreamingResponse(iter([buf.getvalue()]), media_type="text/csv",
                             headers={"Content-Disposition": f'attachment; filename="{name}"'})


class AuditEvent(BaseModel):
    action: str = Field(..., pattern="^(view|download|client)$")
    screen: str = Field("", max_length=120)
    detail: str = Field("", max_length=500)


@router.post("/api/audit/event")
def audit_event(event: AuditEvent, current_user: dict = Depends(get_current_user)):
    """Screens opened and downloads made in the browser (they never reach the server otherwise)."""
    verb = {"view": "Opened", "download": "Downloaded from", "client": "In"}[event.action]
    summary = f"{verb} {event.screen or 'a screen'}" + (f": {event.detail}" if event.detail else "")
    record(event.action, summary, actor=_actor_of(current_user))
    return {"ok": True}


@router.post("/api/auth/logout")
def logout(current_user: dict = Depends(get_current_user)):
    record("logout", f"{current_user.get('name') or current_user.get('id')} signed out", actor=_actor_of(current_user))
    return {"ok": True}
