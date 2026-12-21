"""The unassigned lead pool and the Master Data records, kept on the server.

Both grow with every bulk upload (100,000+ leads per dump), so browsers no longer download them:
- the pool's size per language comes from GET /api/leads/pool (an index count, not a read of every lead),
- bulk uploads go to POST /api/leads/bulk-upload in chunks, with the duplicate check done here against the
  phone index of every lead and every Master Data record,
- the Master Data list is read a page at a time (GET /api/master-records) and added to through
  POST /api/master-records.
Assigned leads still sync to browsers as before (/api/sync?skipPool=leads leaves the pool out).
"""
import json
import re
import time
import uuid
from datetime import datetime
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field

try:
    from backend import store, sync
    from backend.auth import get_current_user, has_feature
except ImportError:  # running from inside backend/
    import store
    import sync
    from auth import get_current_user, has_feature

router = APIRouter(tags=["lead-pool"])

UPLOAD_CHUNK_MAX = 5000          # rows per bulk-upload call; the browser sends a big file in several calls
_UPLOAD_LOCK_KEY = 7_340_005     # one upload at a time, so two files cannot both add the same new number
PAGE_MAX = 500


def _digits10(value) -> str:
    return sync._digits10(value)


def _clean(value, limit: int = 200) -> str:
    return str(value if value is not None else "").strip()[:limit]


# ==========================================
# Who may use what
# ==========================================
def _pool_viewer(current_user: dict = Depends(get_current_user)) -> dict:
    """Everyone who sees every lead (Admins, or Lead Summary / Lead Reassignment granted) and the lead upload blocks."""
    if (sync._Viewer(current_user).full(sync.POLICIES["leads"])
            or has_feature(current_user, "lead-summary", ("Super Admin",))
            or has_feature(current_user, "lead-upload-bulk", ("Super Admin",))
            or has_feature(current_user, "lead-upload-reports", ("Super Admin",))):
        return current_user
    raise HTTPException(status_code=403, detail="This block is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")


def _uploader(current_user: dict = Depends(get_current_user)) -> dict:
    if not has_feature(current_user, "lead-upload-bulk", ("Super Admin",)):
        raise HTTPException(status_code=403, detail="Bulk Upload is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
    return current_user


def _master_reader(current_user: dict = Depends(get_current_user)) -> dict:
    if not sync._Viewer(current_user).full(sync.POLICIES["masterRecords"]):
        raise HTTPException(status_code=403, detail="Master Data is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
    return current_user


# ==========================================
# Pool counts
# ==========================================
@router.get("/api/leads/pool")
def lead_pool(current_user: dict = Depends(_pool_viewer)):
    """Unassigned leads: the total and per language (lower-case language name -> count)."""
    counts = store.key_counts("leads", "pool")
    total = counts.pop("*", 0)
    return {"total": total, "newLeads": store.count_by_key("leads", "pool-new", "*"),
            "byLanguage": {lang: n for lang, n in sorted(counts.items())}, "at": int(time.time())}


def _pool_upload_values(file: str, start: str, end: str) -> list:
    """The ("pool-upload", "day|file") key values of one file within an upload-day range."""
    out = []
    for value in store.key_counts("leads", "pool-upload"):
        day, _, name = value.partition("|")
        if name != file:
            continue
        if (start or end) and (not day or (start and day < start) or (end and day > end)):
            continue
        out.append(value)
    return out


@router.get("/api/leads/pool/files")
def pool_files(current_user: dict = Depends(_pool_viewer)):
    """The pool's leads per uploaded file and upload day: [{name, day, count}]. The browser adds its assigned
    leads of each file to these for Lead Summary's Uploaded File list."""
    files = []
    for value, n in store.key_counts("leads", "pool-upload").items():
        day, _, name = value.partition("|")
        files.append({"name": name, "day": day, "count": n})
    return {"files": files}


def pool_file_values(file: str) -> list:
    """Every ("pool-upload", "day|file") key value of one uploaded file, whatever the upload day."""
    return _pool_upload_values(file, "", "")


@router.get("/api/leads/pool/file-languages")
def pool_file_languages(file: str = Query(..., min_length=1, max_length=300), current_user: dict = Depends(_pool_viewer)):
    """Unassigned leads of one uploaded file: the total and per language (lower-case language name -> count),
    for Assign Leads by Language when a Source File is picked."""
    counts = store.key_counts_among("leads", "pool-upload", pool_file_values(file), "pool")
    total = counts.pop("*", 0)
    return {"file": file, "total": total, "byLanguage": {lang: n for lang, n in sorted(counts.items())}}


@router.get("/api/leads/pool/leads")
def pool_file_leads(file: str = Query(..., min_length=1, max_length=300), start: str = Query("", max_length=10),
                    end: str = Query("", max_length=10), language: str = Query("ALL", max_length=60),
                    disposition: str = Query("ALL", max_length=100), q: str = Query("", max_length=100),
                    offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=PAGE_MAX),
                    idsOnly: bool = Query(False), current_user: dict = Depends(_pool_viewer)):
    """The unassigned leads of one uploaded file (upload days start..end), a page at a time, in id order.
    idsOnly=true returns every matching id (for "Select all")."""
    values = _pool_upload_values(file, start, end)
    lang = language.strip().lower()
    also = ("pool", lang) if lang and lang != "all" else None
    text = _SEARCH_SAFE.sub("", q.strip())
    disp = disposition.strip()
    if disp and disp != "ALL":
        # Pool leads are nearly all 'New Lead': filter on the stored text, then check the field itself
        found, _ = store.page_by_keys("leads", "pool-upload", values, text=_SEARCH_SAFE.sub("", disp), also=also, limit=None)
        found = [d for d in found if d.get("disposition") == disp and (not text or text.upper() in json.dumps(d, ensure_ascii=False).upper())]
        if idsOnly:
            return {"ids": [d["id"] for d in found], "total": len(found)}
        return {"items": found[offset:offset + limit], "total": len(found)}
    if idsOnly:
        ids, total = store.page_by_keys("leads", "pool-upload", values, text=text, also=also, limit=None, ids_only=True)
        return {"ids": ids, "total": total}
    items, total = store.page_by_keys("leads", "pool-upload", values, text=text, also=also, offset=offset, limit=limit)
    return {"items": items, "total": total}


# ==========================================
# Unassigned Leads sub-block (Leads > Unassigned Leads)
# ==========================================
_DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")
UNASSIGNED_PAGE_SIZES = (50, 100, 150)


def _unassigned_viewer(current_user: dict = Depends(get_current_user)) -> dict:
    """The Unassigned Leads block: the Super Admin, or anyone the Super Admin granted it in Feature Access."""
    if not has_feature(current_user, "unassigned-leads", ("Super Admin",)):
        raise HTTPException(status_code=403, detail="Unassigned Leads is not enabled for your account. Ask the Super Admin to grant it in Feature Access.")
    return current_user


def _day_or_400(value: str, label: str) -> str:
    value = (value or "").strip()
    if value and not _DAY.match(value):
        raise HTTPException(status_code=400, detail=f"{label} must be a date (YYYY-MM-DD).")
    return value


def _unassigned_values(file: str, start: str, end: str) -> list:
    """The ("pool-upload", "day|file") key values for one file (or every file when empty) within upload days start..end."""
    out = []
    for value in store.key_counts("leads", "pool-upload"):
        day, _, name = value.partition("|")
        if file and name != file:
            continue
        if (start or end) and (not day or (start and day < start) or (end and day > end)):
            continue
        out.append(value)
    return out


@router.get("/api/leads/unassigned")
def unassigned_leads(file: str = Query("", max_length=300), start: str = Query("", max_length=10),
                     end: str = Query("", max_length=10), q: str = Query("", max_length=100),
                     offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=PAGE_MAX),
                     idsOnly: bool = Query(False), current_user: dict = Depends(_unassigned_viewer)):
    """Unassigned leads, filtered by uploaded file and upload day (From / To), one page at a time (oldest first).
    `files` lists every uploaded file still holding unassigned leads, with its count and upload days, for the
    file filter and the file overview. idsOnly=true returns every matching id instead (for "Select all")."""
    start, end = _day_or_400(start, "From Date"), _day_or_400(end, "To Date")
    if start and end and start > end:
        raise HTTPException(status_code=400, detail="From Date must be on or before To Date.")
    values = _unassigned_values(file.strip(), start, end)
    text = _SEARCH_SAFE.sub("", q.strip())
    if idsOnly:
        ids, total = store.page_by_keys("leads", "pool-upload", values, text=text, limit=None, ids_only=True)
        return {"ids": ids, "total": total}
    items, total = store.page_by_keys("leads", "pool-upload", values, text=text, offset=offset, limit=limit)
    by_file: dict = {}
    for value, n in store.key_counts("leads", "pool-upload").items():
        day, _, name = value.partition("|")
        entry = by_file.setdefault(name, {"name": name, "count": 0, "firstDay": day, "lastDay": day})
        entry["count"] += n
        if day and (not entry["firstDay"] or day < entry["firstDay"]):
            entry["firstDay"] = day
        if day and day > (entry["lastDay"] or ""):
            entry["lastDay"] = day
    files = sorted(by_file.values(), key=lambda f: (f["lastDay"] or "", f["name"]), reverse=True)
    keep = ("id", "contactPerson", "clientName", "phone", "language", "sourceFileName", "sourceFile", "batchName",
            "uploadedAt", "disposition")
    return {"items": [{k: d.get(k) for k in keep} for d in items], "total": total, "files": files,
            "poolTotal": sum(f["count"] for f in files)}


@router.get("/api/leads/phone-exists")
def phone_exists(phone: str = Query(..., max_length=40), current_user: dict = Depends(get_current_user)):
    """Whether a number is already a lead or a Master Data record (the Single Upload duplicate check)."""
    key = _digits10(phone)
    if not key:
        return {"exists": False}
    return {"exists": bool(store.existing_key_values("leads", "phone", [key])
                           or store.existing_key_values("masterRecords", "phone", [key]))}


# ==========================================
# Bulk upload (unassigned leads)
# ==========================================
class UploadRow(BaseModel):
    contactPerson: Optional[str] = Field("", max_length=200)
    phone: Optional[str] = Field("", max_length=40)
    language: Optional[str] = Field("", max_length=60)


class BulkUploadRequest(BaseModel):
    fileName: str = Field(..., min_length=1, max_length=200)
    rows: List[UploadRow] = Field(..., max_length=UPLOAD_CHUNK_MAX)
    addToMaster: bool = True


@router.post("/api/leads/bulk-upload")
def bulk_upload(req: BulkUploadRequest, current_user: dict = Depends(_uploader)):
    """Add a chunk of a bulk-upload file as unassigned 'New Lead's.

    Each row is checked against every lead and Master Data record on the server (phone, last 10 digits) and
    against the rows before it in this chunk. Returns per-row results in the order sent:
    status "added" | "duplicate" | "failed", with the reason for the last two."""
    file_name = _clean(req.fileName)
    today = datetime.utcnow().strftime("%Y-%m-%d")
    base = int(time.time() * 1000)
    results, leads, masters = [], [], []
    with store.named_lock(_UPLOAD_LOCK_KEY):
        keys = [_digits10(r.phone) for r in req.rows]
        in_leads = store.existing_key_values("leads", "phone", keys)
        in_master = store.existing_key_values("masterRecords", "phone", keys)
        seen = set()
        for i, (row, key) in enumerate(zip(req.rows, keys)):
            name, phone, lang = _clean(row.contactPerson), _clean(row.phone, 40), _clean(row.language, 60)
            if not phone or not key:
                results.append({"status": "failed", "reason": "Missing CONTACT NUMBER"})
                continue
            if not lang:
                results.append({"status": "failed", "reason": "Missing LANGUAGE"})
                continue
            if key in in_master:
                results.append({"status": "duplicate", "reason": "Matched Master Data Record"})
                continue
            if key in in_leads:
                results.append({"status": "duplicate", "reason": "Matched Existing Lead"})
                continue
            if key in seen:
                results.append({"status": "duplicate", "reason": "Repeated in This File"})
                continue
            seen.add(key)
            lead_id = f"LD-{base}-{i}-{uuid.uuid4().hex[:8]}"
            leads.append({
                "id": lead_id,
                "clientName": f"{name} Org", "contactPerson": name, "phone": phone, "language": lang,
                "assignedToId": None, "assigned_user_id": None, "assignedToName": "Unassigned", "isUnassigned": True,
                "sourceFileName": file_name, "sourceFile": file_name, "batchName": file_name,
                "uploadedAt": today, "disposition": "New Lead", "dispositionScheduledAt": "", "value": "₹4,00,000",
                "uploadedByUserId": current_user["id"],
                "history": [{"date": today, "text": f"Bulk uploaded with default disposition [New Lead] from source file "
                                                    f"'{file_name}'. Marked Unassigned."}],
            })
            if req.addToMaster:
                masters.append({"id": f"mr-{uuid.uuid4().hex[:16]}", "contactPerson": name, "phone": phone, "language": lang})
            results.append({"status": "added", "id": lead_id})
        if leads:
            with store.transaction():   # the leads and their Master Data records are saved together or not at all
                store.put_many("leads", leads)
                if masters:
                    store.put_many("masterRecords", masters)
    return {"added": len(leads), "results": results}


# ==========================================
# Master Data records
# ==========================================
_SEARCH_SAFE = re.compile(r"[%_\\]")


@router.get("/api/master-records")
def master_records(q: str = Query("", max_length=100), offset: int = Query(0, ge=0),
                   limit: int = Query(100, ge=1, le=PAGE_MAX), current_user: dict = Depends(_master_reader)):
    """One page of Master Data records, newest first; `q` matches name, number or language."""
    items, total = store.page("masterRecords", _SEARCH_SAFE.sub("", q.strip()), offset, limit)
    return {"items": items, "total": total, "all": store.count("masterRecords") if q.strip() else total}


class MasterRow(BaseModel):
    contactPerson: str = Field(..., min_length=1, max_length=200)
    phone: str = Field(..., min_length=1, max_length=40)
    language: Optional[str] = Field("English", max_length=60)


class MasterUploadRequest(BaseModel):
    rows: List[MasterRow] = Field(..., min_length=1, max_length=UPLOAD_CHUNK_MAX)


@router.post("/api/master-records")
def add_master_records(req: MasterUploadRequest, current_user: dict = Depends(get_current_user)):
    """Add reference records (the Data Record Upload, and the record a Single Upload lead leaves behind)."""
    single = len(req.rows) == 1
    if not (has_feature(current_user, "lead-upload-bulk", ("Super Admin",)) or single):
        raise HTTPException(status_code=403, detail="Data Record Upload is not enabled for your account.")
    docs = [{"id": f"mr-{uuid.uuid4().hex[:16]}", "contactPerson": _clean(r.contactPerson), "phone": _clean(r.phone, 40),
             "language": _clean(r.language, 60) or "English"} for r in req.rows]
    store.put_many("masterRecords", docs)
    return {"added": len(docs)}
