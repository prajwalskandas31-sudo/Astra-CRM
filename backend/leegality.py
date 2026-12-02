"""
Leegality e-KYC & E-Sign integration (template kFWn7uC "RA Terms and Conditions - UTFS").

Mirrors the dashboard's Create > New Document > Templates journey: Date 1, the
Service Tenure checkbox and both stamped signatures are filled from the CRM, the
sender does not sign, and the client is invited by name, email and phone.

All Leegality traffic goes through this backend so the auth token and private
salt never reach the browser, and requests leave from a whitelisted IP.
Nothing here is simulated: every value returned to the CRM comes from Leegality.
"""
import base64
import hashlib
import hmac
import io
import json
import os
import re
from datetime import datetime, timedelta, timezone
from typing import Optional

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel
from PIL import Image, ImageDraw, ImageFont

try:
    from backend import store
    from backend.auth import require_roles
    from backend.signatures import stored_primary_signature
    from backend import client_lock
except ImportError:
    import store
    from auth import require_roles
    from signatures import stored_primary_signature
    import client_lock


BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
ENV_PATH = os.path.join(BACKEND_DIR, ".env")
TEMPLATE_MAP_PATH = os.path.join(BACKEND_DIR, "leegality_template_map.json")
RECORDS = "leegalityDocuments"  # one database value: {documentId: record}

router = APIRouter(prefix="/api/leegality", tags=["leegality"])


# ==========================================
# Configuration
# ==========================================
def _load_env():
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
    for key in ("LEEGALITY_AUTH_TOKEN", "LEEGALITY_PRIVATE_SALT", "LEEGALITY_BASE_URL"):
        if os.environ.get(key):
            values[key] = os.environ[key]
    return values


def _settings():
    env = _load_env()
    token = env.get("LEEGALITY_AUTH_TOKEN")
    if not token:
        raise HTTPException(status_code=500, detail="LEEGALITY_AUTH_TOKEN is not set in backend/.env")
    return {
        "token": token,
        "salt": env.get("LEEGALITY_PRIVATE_SALT", ""),
        "base_url": env.get("LEEGALITY_BASE_URL", "https://app1.leegality.com/api").rstrip("/"),
    }


def _template_map():
    with open(TEMPLATE_MAP_PATH, encoding="utf-8") as f:
        return json.load(f)


def _now(tmap):
    return datetime.now(timezone(timedelta(minutes=tmap.get("timezoneOffsetMinutes", 330))))


# ==========================================
# Dispatch records (kept in the database)
# ==========================================
def _read_records():
    return store.get_value(RECORDS, {})


def _update_record(document_id, patch):
    with store.update_value(RECORDS, {}) as records:
        records[0][document_id] = {**records[0].get(document_id, {}), **patch}
        return records[0][document_id]


# ==========================================
# Leegality HTTP
# ==========================================
def _leegality(method, path, settings, **kwargs):
    url = f"{settings['base_url']}{path}"
    try:
        res = httpx.request(method, url, headers={"X-Auth-Token": settings["token"]}, timeout=45, **kwargs)
    except httpx.HTTPError as err:
        raise HTTPException(status_code=502, detail=f"Could not reach Leegality: {err}")
    try:
        body = res.json()
    except ValueError:
        raise HTTPException(status_code=502, detail=f"Leegality returned HTTP {res.status_code} with a non-JSON body: {res.text[:300]}")
    return res.status_code, body


def _messages(body):
    return " | ".join(m.get("message") or m.get("code") or "" for m in (body.get("messages") or [])) or "No message returned"


# ==========================================
# Payload building
# ==========================================
def _tenure_option(tmap, tenure):
    cfg = tmap["tenureCheckbox"]
    normalized = (tenure or "").strip().lower()
    for idx, opt in enumerate(cfg["options"]):
        if normalized in [t.lower() for t in opt["tenures"]]:
            return idx
    allowed = ", ".join(f"{o['label']} = {'/'.join(o['tenures'])}" for o in cfg["options"])
    raise HTTPException(
        status_code=400,
        detail=f"Service Tenure '{tenure}' has no matching option in the agreement's Checkbox 1 ({allowed}). "
               f"Update tenureCheckbox in backend/leegality_template_map.json to map it."
    )


def _field(cfg, **extra):
    field = {"name": cfg["name"], **extra}
    if cfg.get("id"):
        field["id"] = cfg["id"]
    return field


def _decode_image(data_url):
    if not data_url:
        raise HTTPException(
            status_code=400,
            detail="No signature image found. Upload the Primary Signatory signature in the Digital Signature Storage Block first."
        )
    raw = data_url.split(",", 1)[1] if data_url.startswith("data:") else data_url
    try:
        return Image.open(io.BytesIO(base64.b64decode(raw))).convert("RGBA")
    except Exception:
        raise HTTPException(status_code=400, detail="The stored signature could not be read as an image (expected PNG/JPG).")


def _font(size):
    for name in ("arial.ttf", "DejaVuSans.ttf", "LiberationSans-Regular.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    # The server image ships no system fonts; Pillow's bundled font scales only when given the size
    return ImageFont.load_default(size=size)


def _stamp_signature(signature, stamp_lines, width_px, height_px):
    """Render the stored signature with its execution date and time beside it, at the template box's shape.

    Leegality stretches the image to fill the box (about 5:1 in kFWn7uC), so the canvas must have the box's
    aspect ratio or the signature is squashed and the stamp pushed out of view. On a box that wide the stamp
    goes to the right of the signature, one line per part, as large as the column allows."""
    scale = 4  # render at higher resolution so the stamp stays crisp when Leegality scales it
    w, h = int(width_px) * scale, int(height_px) * scale
    pad = scale * 2
    canvas = Image.new("RGBA", (w, h), (255, 255, 255, 0))
    draw = ImageDraw.Draw(canvas)

    # Largest font at which every stamp line fits a column of up to 36% of the width
    col_w, line_h = int(w * 0.36) - pad, (h - 2 * pad) / len(stamp_lines)
    size = int(line_h * 0.62)
    while size > 6 and max(draw.textlength(t, font=_font(size)) for t in stamp_lines) > col_w:
        size -= 2
    font = _font(size)
    text_w = int(max(draw.textlength(t, font=font) for t in stamp_lines))

    sig = signature.copy()
    sig.thumbnail((w - text_w - 3 * pad, h - 2 * pad), Image.LANCZOS)
    canvas.alpha_composite(sig, (pad, (h - sig.height) // 2))

    x = w - text_w - pad
    for i, line in enumerate(stamp_lines):
        y = pad + i * line_h + (line_h - size) / 2
        draw.text((x, y), line, fill=(15, 23, 42, 255), font=font)

    out = io.BytesIO()
    canvas.save(out, format="PNG")
    return base64.b64encode(out.getvalue()).decode("ascii")


def _check_signature_ids(tmap):
    """Both signature boxes in kFWn7uC are named "Image 1", so only their ids tell Leegality which is which.
    Sending them by name would leave one box empty on a real client's agreement, so refuse instead."""
    names = [f["name"] for f in tmap["signatureImageFields"]]
    shared = {n for n in names if names.count(n) > 1}
    unidentified = [f["name"] for f in tmap["signatureImageFields"] if f["name"] in shared and not f.get("id")]
    if unidentified:
        raise HTTPException(
            status_code=409,
            detail=f"The {len(names)} signature boxes share the name '{', '.join(sorted(shared))}' and have no field ids yet, "
                   f"so Leegality cannot fill both. Download the template's form fields (Leegality > Templates > "
                   f"{tmap['templateId']} > Download Form Fields) and run deploy/import_leegality_fields.py on it."
        )


def _signature_fields(tmap, signature_data_url):
    _check_signature_ids(tmap)
    signature = _decode_image(signature_data_url)
    fields, stamps = [], []
    for cfg in tmap["signatureImageFields"]:
        # Timestamp taken at the moment each placement is generated (24-hour clock)
        stamped_at = _now(tmap)
        label = f"Signed: {stamped_at.strftime(tmap['timestampFormat'])} {tmap.get('timezoneLabel', '')}".strip()
        stamp_lines = [stamped_at.strftime(tmap["stampDateFormat"]),
                       f"{stamped_at.strftime(tmap['stampTimeFormat'])} {tmap.get('timezoneLabel', '')}".strip()]
        b64 = _stamp_signature(signature, stamp_lines, cfg["width"], cfg["height"])
        value = f"data:image/png;base64,{b64}" if tmap.get("signatureImageValue") == "dataUrl" else b64
        fields.append(_field(cfg, type=cfg.get("type", "files"), value=value, width=str(cfg["width"]), height=str(cfg["height"])))
        stamps.append({"field": cfg["name"], "timestamp": stamped_at.isoformat(), "label": label})
    return fields, stamps


def _missing_field_ids(tmap):
    missing = []
    if not tmap["dateField"].get("id"):
        missing.append(tmap["dateField"]["name"])
    missing += [f"{tmap['tenureCheckbox']['name']} / {o['name']}" for o in tmap["tenureCheckbox"]["options"] if not o.get("id")]
    missing += [f["name"] for f in tmap["signatureImageFields"] if not f.get("id")]
    return missing


# ==========================================
# Schemas
# ==========================================
OLD_CLIENT_ESIGN_BLOCKED = ("E-Sign is blocked for an Old Client: their details are already in the CRM. "
                            "Only the invoice is emailed once approved.")


def is_old_client_sale(sale: dict) -> bool:
    """An Old Client's sale (client already in the database) never goes to e-KYC / E-Sign."""
    kinds = [sale.get("clientType")] + [(sale.get(k) or {}).get("clientType") for k in ("fullClientInfo", "clientInfo")
                                        if isinstance(sale.get(k), dict)]
    return "Old Client" in kinds


class ESignDispatchRequest(BaseModel):
    saleId: str
    clientName: str
    email: Optional[str] = ""
    phone: Optional[str] = ""
    serviceTenure: str
    signatureDataUrl: Optional[str] = None
    signatoryName: Optional[str] = None
    # Per-client choice from the Sale Approval queue: exactly one of "aadhaar" / "virtualSign".
    # Absent = the E-Sign Block's default toggles.
    signatureType: Optional[str] = None


# ==========================================
# Client signature types (Aadhaar eSign / Virtual Sign)
# ==========================================
# Leegality's create API has no field for signature types: they are fixed on the workflow
# (Invite > Signature Type). So each on/off combination is sent through its own workflow,
# and every dispatch reads back the types Leegality applied and cancels the document on a mismatch.
SIGN_TYPES = "leegalitySignatureTypes"
SIGN_TYPE_LABELS = {"aadhaar": "Aadhaar", "virtualSign": "Virtual Sign"}
COMBO_LABELS = {"aadhaar": "Aadhaar only", "virtualSign": "Virtual Sign only", "both": "Aadhaar + Virtual Sign"}
_PROFILE_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_DOC_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _default_sign_types():
    # Workflow KKliSJp is configured with Aadhaar off and Virtual Sign on (Leegality dashboard, Nov 2026)
    return {"aadhaar": False, "virtualSign": True,
            "workflows": {"aadhaar": "", "virtualSign": _template_map()["profileId"], "both": ""}}


def _sign_types():
    saved = store.get_value(SIGN_TYPES, None) or {}
    cfg = _default_sign_types()
    cfg.update({k: bool(saved[k]) for k in ("aadhaar", "virtualSign") if k in saved})
    cfg["workflows"].update({k: v for k, v in (saved.get("workflows") or {}).items() if k in COMBO_LABELS})
    return cfg


def _sign_types_for(signature_type):
    """The E-Sign Block settings, narrowed to one signature type when the sale picked one (never both)."""
    cfg = _sign_types()
    if not signature_type:
        return cfg
    if signature_type not in SIGN_TYPE_LABELS:
        raise HTTPException(status_code=400, detail=f"Unknown signature type '{signature_type}'; use 'aadhaar' or 'virtualSign'.")
    return {**cfg, **{k: k == signature_type for k in SIGN_TYPE_LABELS}}


def _combo(cfg):
    if cfg["aadhaar"] and cfg["virtualSign"]:
        return "both"
    if cfg["aadhaar"]:
        return "aadhaar"
    if cfg["virtualSign"]:
        return "virtualSign"
    return None


def _active_workflow(cfg):
    combo = _combo(cfg)
    if combo is None:
        raise HTTPException(status_code=400, detail="Both Aadhaar and Virtual Sign are turned off in the E-Sign Block; turn at least one on.")
    profile_id = (cfg["workflows"].get(combo) or "").strip()
    if not profile_id:
        raise HTTPException(status_code=400, detail=f"No Leegality workflow is set for '{COMBO_LABELS[combo]}'. Enter its workflow ID "
                                                    f"in E-Sign Block > Client Signature Types.")
    return combo, profile_id


def _signature_kinds(allowed):
    """Leegality's allowedSignatures values ('AADHAAR', 'Aadhaar eSign', 'VIRTUAL_SIGN', ...) as the CRM's two keys."""
    kinds = set()
    for value in allowed or []:
        text = (value if isinstance(value, str) else (value or {}).get("type") or (value or {}).get("name") or "").lower()
        if "aadhaar" in text or "aadhar" in text:
            kinds.add("aadhaar")
        elif "virtual" in text:
            kinds.add("virtualSign")
    return kinds


def _signature_type_check(delivery, invitee, cfg):
    """Compare the client's allowed signature types on the new document with the CRM toggles.
    Returns (status, message): status is 'matched', 'mismatch' or 'unverified'."""
    wanted = {k for k in SIGN_TYPE_LABELS if cfg[k]}
    signer = next((i for i in delivery.get("invitees") or []
                   if _contact_key(i.get("name"), i.get("email"), i.get("phone")) == _contact_key(**invitee)), None)
    allowed = (signer or {}).get("allowedSignatures") or []
    if delivery.get("error") or not allowed:
        return "unverified", f"Leegality did not report the client's signature types ({delivery.get('error') or 'none returned'})."
    got = _signature_kinds(allowed)
    if got == wanted:
        return "matched", f"Leegality allows: {', '.join(allowed)}"
    names = lambda kinds: " + ".join(SIGN_TYPE_LABELS[k] for k in SIGN_TYPE_LABELS if k in kinds) or "neither"
    return "mismatch", f"the CRM asked for {names(wanted)} but the workflow allows {names(got)} ({', '.join(allowed)})"


class SignatureTypesRequest(BaseModel):
    aadhaar: bool
    virtualSign: bool
    workflows: dict = {}


def _wallet(settings):
    """eSign credit balance straight from Leegality (unused / reserved / consumed / expired / total)."""
    _, body = _leegality("GET", "/v3.0/wallet/balance/details", settings)
    if body.get("status") != 1:
        return {"error": _messages(body)}
    return body.get("data") or {}


# ==========================================
# Endpoints
# ==========================================
@router.get("/status")
def leegality_status(current_user: dict = Depends(require_roles(["Super Admin"]))):
    """Read-only connectivity check: token validity, workflow config and outbound IP."""
    settings = _settings()
    tmap = _template_map()
    # A lookup of a non-existent document costs nothing; 'no.document.found' proves the token + IP are accepted.
    _, body = _leegality("GET", "/v3.1/document/details", settings, params={"documentId": "CRM-CONNECTIVITY-CHECK"})
    codes = [m.get("code") for m in body.get("messages") or []]
    try:
        outbound_ip = httpx.get("https://api.ipify.org", timeout=10).text.strip()
    except httpx.HTTPError:
        outbound_ip = None
    return {
        "tokenAccepted": "no.document.found" in codes,
        "leegalityResponse": _messages(body),
        "outboundIp": outbound_ip,
        "profileId": tmap["profileId"],
        "templateId": tmap["templateId"],
        "fieldsWithoutIds": _missing_field_ids(tmap),
        "webhookSaltConfigured": bool(settings["salt"]),
        "wallet": _wallet(settings),
    }


@router.get("/wallet")
def leegality_wallet(current_user: dict = Depends(require_roles(["Super Admin"]))):
    return _wallet(_settings())


def _sign_types_view(cfg):
    combo = _combo(cfg)
    return {**cfg, "activeCombo": combo, "activeWorkflow": (cfg["workflows"].get(combo) or "") if combo else "",
            "comboLabels": COMBO_LABELS}


@router.get("/signature-types")
def get_signature_types(current_user: dict = Depends(require_roles(["Super Admin"]))):
    return _sign_types_view(_sign_types())


@router.put("/signature-types")
def save_signature_types(req: SignatureTypesRequest, current_user: dict = Depends(require_roles(["Super Admin"]))):
    workflows = {}
    for combo, value in (req.workflows or {}).items():
        if combo not in COMBO_LABELS:
            continue
        value = str(value or "").strip()
        if value and not _PROFILE_ID.match(value):
            raise HTTPException(status_code=400, detail=f"'{value}' is not a Leegality workflow ID (letters, digits, - and _ only, "
                                                        f"e.g. KKliSJp from the workflow's profileId in its URL).")
        workflows[combo] = value
    cfg = {**_sign_types(), "aadhaar": req.aadhaar, "virtualSign": req.virtualSign}
    cfg["workflows"] = {**cfg["workflows"], **workflows}
    _active_workflow(cfg)  # refuse a setting that could not be sent
    store.set_value(SIGN_TYPES, {**cfg, "updatedBy": current_user.get("name"), "updatedAt": datetime.now(timezone.utc).isoformat()})
    return _sign_types_view(_sign_types())


def _delivery_config(document_id, settings, expected_template_id):
    """What Leegality actually configured on the new document: template, notification channels and allowed
    signature types. These come from the workflow, and the create API cannot override them, so read them back after every send."""
    params = {"documentId": document_id, "invitations_inviteeConfigs": "true", "template": "true", "template_name": "true"}
    _, body = _leegality("GET", "/v3.3/document/details", settings, params=params)
    if body.get("status") != 1:
        return {"error": _messages(body)}
    template = (body.get("data") or {}).get("template") or {}
    invitees = []
    for inv in (body.get("data") or {}).get("invitations") or []:
        cfg = inv.get("inviteeConfigs") or {}
        invitees.append({
            "name": inv.get("name"),
            "email": inv.get("email"),
            "phone": inv.get("phone"),
            "emailNotification": bool(cfg.get("emailNotification")),
            "smsNotification": bool(cfg.get("phoneNotification")),
            "whatsAppNotification": bool(cfg.get("whatsAppNotification")),
            "allowedSignatures": inv.get("allowedSignatures") or [],
        })
    return {
        "templateId": template.get("id"),
        "templateName": template.get("name"),
        "templateMatches": template.get("id") == expected_template_id,
        "invitees": invitees,
    }


def _contact_key(name, email, phone):
    return (" ".join((name or "").split()).casefold(), (email or "").strip().lower(), "".join(ch for ch in (phone or "") if ch.isdigit())[-10:])


def _cancel(document_id, settings):
    _, body = _leegality("DELETE", "/v3.0/sign/request", settings, params={"documentId": document_id})
    return "cancelled" if body.get("status") == 1 else f"NOT cancelled ({_messages(body)}); cancel it in Leegality"


def _reject_substituted_signer(data, invitee, settings, profile_id):
    """A workflow with a saved signer ignores the invitee in the request and sends to its own contact instead.
    Then the agreement would reach someone other than the client, so delete it before it can be signed."""
    used = (data.get("invitees") or [{}])[0]
    if _contact_key(used.get("name"), used.get("email"), used.get("phone")) == _contact_key(**invitee):
        return
    cancelled = _cancel(data["documentId"], settings)
    raise HTTPException(
        status_code=409,
        detail=f"Leegality sent the agreement to the workflow's saved signer ({used.get('name')}, {used.get('email')}, "
               f"{used.get('phone')}) instead of the client ({invitee['name']}, {invitee['email']}, {invitee['phone']}). "
               f"Document {data['documentId']} was {cancelled}. Fix: in Leegality, edit workflow {profile_id} and remove the "
               f"signer's saved name, email and phone so they come from the CRM."
    )


@router.post("/esign/dispatch")
def dispatch_esign(req: ESignDispatchRequest, current_user: dict = Depends(require_roles(["Super Admin"]))):
    sale = store.get("sales", req.saleId) or {}
    if is_old_client_sale(sale):
        raise HTTPException(status_code=409, detail=OLD_CLIENT_ESIGN_BLOCKED)
    # Already in the Paid block with a running service: no second e-Sign until the tenure ends
    blocked = client_lock.esign_error({**sale, "id": req.saleId}) if sale else None
    if blocked:
        raise HTTPException(status_code=409, detail=blocked)
    settings = _settings()
    tmap = _template_map()

    email = (req.email or "").strip()
    phone = "".join(ch for ch in (req.phone or "") if ch.isdigit())[-10:]
    # The signer is invited with "Enter both": name, email and phone all go to Leegality
    missing = [label for label, value in (("Email ID", email), ("Phone Number 1", phone)) if not value]
    if missing:
        raise HTTPException(status_code=400, detail=f"{' and '.join(missing)} missing on the Client Information Page; Leegality needs both email and phone.")

    option_idx = _tenure_option(tmap, req.serviceTenure)
    sign_cfg = _sign_types_for(req.signatureType)
    combo, profile_id = _active_workflow(sign_cfg)
    executed_at = _now(tmap)

    fields = [_field(tmap["dateField"], type=tmap["dateField"].get("type", "text"), value=executed_at.strftime(tmap["dateField"]["format"]))]
    for idx, opt in enumerate(tmap["tenureCheckbox"]["options"]):
        # Every option is a field named "Checkbox 1"; its value ("Option 1".."Option 13") says which, not the tenure label
        fields.append(_field({**opt, "name": tmap["tenureCheckbox"]["name"]}, type="checkbox", value=opt["name"], checked=idx == option_idx))
    # The server-stored Primary Signatory wins; the browser's copy is only a fallback until one is stored
    sig_fields, stamps = _signature_fields(tmap, stored_primary_signature() or req.signatureDataUrl)
    fields += sig_fields

    invitee = {"name": req.clientName.strip(), "email": email, "phone": phone}

    payload = {
        "profileId": profile_id,
        "irn": f"CRM-{req.saleId}"[:255],
        "file": {"name": f"RA Terms & Conditions - {req.clientName.strip()}"[:255], "fields": fields},
        "invitees": [invitee],
    }

    http_status, body = _leegality("POST", "/v3.0/sign/request", settings, json=payload)
    if body.get("status") != 1 or not (body.get("data") or {}).get("documentId"):
        raise HTTPException(status_code=422, detail=f"Leegality rejected the request: {_messages(body)}")

    data = body["data"]
    _reject_substituted_signer(data, invitee, settings, profile_id)
    delivery = _delivery_config(data["documentId"], settings, tmap["templateId"])
    check_status, check_message = _signature_type_check(delivery, invitee, sign_cfg)
    if check_status == "mismatch":
        cancelled = _cancel(data["documentId"], settings)
        raise HTTPException(
            status_code=409,
            detail=f"Signature types do not match: {check_message}. Document {data['documentId']} was {cancelled}. "
                   f"Fix: in Leegality, open workflow {profile_id} > Invite > Signature Type and set it to "
                   f"{COMBO_LABELS[combo]}, or enter the right workflow for '{COMBO_LABELS[combo]}' in E-Sign Block > Client Signature Types."
        )
    record = _update_record(data["documentId"], {
        "documentId": data["documentId"],
        "saleId": req.saleId,
        "irn": data.get("irn"),
        "profileId": profile_id,
        "signatureTypes": {
            "requested": [SIGN_TYPE_LABELS[k] for k in SIGN_TYPE_LABELS if sign_cfg[k]],
            "combo": combo,
            "source": "sale" if req.signatureType else "default",
            "check": check_status,
            "message": check_message,
        },
        "clientName": req.clientName,
        "serviceTenure": req.serviceTenure,
        "tenureOption": tmap["tenureCheckbox"]["options"][option_idx]["label"],
        "date1": executed_at.strftime(tmap["dateField"]["format"]),
        "signatureStamps": stamps,
        "invitees": data.get("invitees") or [],
        "messages": body.get("messages") or [],
        "dispatchedAt": executed_at.isoformat(),
        "dispatchedBy": current_user.get("name"),
        "documentStatus": "SENT",
        "webhookEvents": [],
        "walletAfterDispatch": _wallet(settings),
        "templateId": tmap["templateId"],
        "deliveryConfig": delivery,
        "sentContact": {"email": email, "phone": phone},
    })
    return record


def _normalize_details(body):
    data = body.get("data") or {}
    doc = data.get("document") or {}
    invitations = []
    for inv in data.get("invitations") or []:
        st = inv.get("invitationStatus") or {}
        invitations.append({
            "name": inv.get("name"),
            "email": inv.get("email"),
            "phone": inv.get("phone"),
            "inviteeType": inv.get("inviteeType"),
            "signUrl": inv.get("invitationUrl"),
            "active": st.get("active"),
            "signed": st.get("signed"),
            "rejected": st.get("rejected"),
            "expired": st.get("expired"),
            "signDate": st.get("signDate"),
            "expiryDate": st.get("expiryDate"),
            "failureReason": st.get("failureReason"),
            "signRejectionMessage": st.get("signRejectionMessage"),
            "usedSignatureType": inv.get("usedSignatureType"),
        })
    return {
        "documentId": doc.get("id"),
        "documentName": doc.get("name"),
        "documentStatus": doc.get("status"),
        "creationDate": doc.get("creationDate"),
        "completionDate": doc.get("completionDate"),
        "invitations": invitations,
    }


@router.get("/esign/{document_id}")
def esign_details(document_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    settings = _settings()
    params = {
        "documentId": document_id,
        "invitations_invitationStatus_failureReason": "true",
        "invitations_invitationStatus_signRejectionMessage": "true",
    }
    _, body = _leegality("GET", "/v3.3/document/details", settings, params=params)
    if body.get("status") != 1:
        raise HTTPException(status_code=404, detail=f"Leegality: {_messages(body)}")
    details = _normalize_details(body)
    record = _read_records().get(document_id)
    if record is not None:
        record = _update_record(document_id, {
            "documentStatus": details["documentStatus"],
            "completionDate": details["completionDate"],
            "lastCheckedAt": datetime.now(timezone.utc).isoformat(),
        })
    return {**details, "crmRecord": record}


@router.delete("/esign/{document_id}")
def delete_esign(document_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    """Sale Approvals > Delete: withdraw an e-sign link already sent, so it can no longer be signed.
    Leegality deletes the sign request; a document the client has already signed is never deleted."""
    if not _DOC_ID.fullmatch(document_id or ""):
        raise HTTPException(status_code=404, detail="Unknown Leegality document.")
    settings = _settings()
    _, details = _leegality("GET", "/v3.3/document/details", settings, params={"documentId": document_id})
    status = ((details.get("data") or {}).get("document") or {}).get("status") if details.get("status") == 1 else None
    if status == "COMPLETED":
        raise HTTPException(status_code=409, detail="The client has already signed this document, so the e-sign link cannot be deleted.")
    _, body = _leegality("DELETE", "/v3.0/sign/request", settings, params={"documentId": document_id})
    if body.get("status") != 1:
        raise HTTPException(status_code=422, detail=f"Leegality did not delete the e-sign link: {_messages(body)}")
    deleted_at = datetime.now(timezone.utc).isoformat()
    if document_id in _read_records():
        _update_record(document_id, {"documentStatus": "DELETED", "deletedAt": deleted_at,
                                     "deletedBy": current_user.get("name")})
    return {"documentId": document_id, "deleted": True, "deletedAt": deleted_at, "deletedBy": current_user.get("name"),
            "message": _messages(body)}


def fetch_completed_pdf(document_id, kind="file"):
    """(document status, PDF bytes) for a document; the bytes are None unless Leegality reports it COMPLETED.
    Raises when Leegality cannot be asked or the PDF cannot be downloaded."""
    settings = _settings()
    params = {"documentId": document_id, kind: "true"}
    _, body = _leegality("GET", "/v3.3/document/details", settings, params=params)
    if body.get("status") != 1:
        raise HTTPException(status_code=404, detail=f"Leegality: {_messages(body)}")
    doc_status = ((body.get("data") or {}).get("document") or {}).get("status")
    if doc_status != "COMPLETED":
        # Leegality also returns the unsigned PDF for drafts/in-progress documents; never pass that off as signed.
        return doc_status, None
    cdn_url = (body.get("data") or {}).get(kind)
    if not cdn_url:
        raise HTTPException(status_code=409, detail=f"Leegality has no {kind} for this document yet (it is only available once signing is complete).")
    # The CDN link is valid for ~15 seconds, so fetch it immediately.
    try:
        pdf = httpx.get(cdn_url, timeout=60)
    except httpx.HTTPError as err:
        raise HTTPException(status_code=502, detail=f"Downloading the {kind} from Leegality's CDN failed: {err}")
    if pdf.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Downloading the {kind} from Leegality's CDN failed (HTTP {pdf.status_code}).")
    return doc_status, pdf.content


# ==========================================
# e-KYC documents (attached to the Welcome Kit)
# ==========================================
_CERTIFICATE_LABELS = {
    "name": "Name (as per Aadhaar)",
    "yob": "Year of Birth",
    "gender": "Gender",
    "state": "State",
    "pincode": "PIN Code",
    "title": "Aadhaar (last 4 digits)",
    "serialNumber": "Certificate Serial Number",
}
_SKIP_CERTIFICATE_FIELDS = {"photoHash", "uid"}
_VERIFICATION_LABELS = {
    "nameVerification": "Name match",
    "yobVerification": "Year of birth match",
    "genderVerification": "Gender match",
    "stateVerification": "State match",
    "pincodeVerification": "PIN code match",
    "titleVerification": "Aadhaar last 4 digits match",
}


def _cdn_get(url, what):
    try:
        res = httpx.get(url, timeout=60)
    except httpx.HTTPError as err:
        raise HTTPException(status_code=502, detail=f"Downloading {what} from Leegality failed: {err}")
    if res.status_code != 200:
        raise HTTPException(status_code=502, detail=f"Downloading {what} from Leegality failed (HTTP {res.status_code}).")
    return res


def _supporting_document(document_id, invitation, item, index, settings):
    """One file the signer uploaded while signing. Leegality's details response may carry a short-lived
    link to it directly; otherwise it is fetched with fetchDocument (SUPPORTING_DOCUMENT)."""
    name = (item.get("name") or f"KYC Document {index + 1}") if isinstance(item, dict) else f"KYC Document {index + 1}"
    url = item.get("file") if isinstance(item, dict) else None
    if not (isinstance(url, str) and url.startswith("http")):
        ref = invitation.get("invitationUrl") or ""
        body = {}
        # Leegality's docs do not say whether the index starts at 0 or 1, so try 0 first
        for idx in (index, index + 1):
            _, body = _leegality("GET", "/v3.3/document/fetchDocument", settings, params={
                "documentId": document_id, "documentDownloadType": "SUPPORTING_DOCUMENT",
                "supportDocumentUrl": ref, "index": idx})
            url = (body.get("data") or {}).get("file") if body.get("status") == 1 else None
            if url:
                break
        if not url:
            raise HTTPException(status_code=502, detail=f"Leegality listed the client's KYC upload '{name}' but would not "
                                                        f"return the file: {_messages(body)}. The Welcome Kit was not sent.")
    res = _cdn_get(url, f"the client's KYC upload '{name}'")
    content_type = (res.headers.get("content-type") or "").split(";")[0].strip().lower() or "application/octet-stream"
    return name, content_type, res.content


def _certificate_pdf(client_name, document_id, certificate, verification, signed_at):
    """A one-page record of the Aadhaar e-KYC details Leegality returned. Only Leegality's values are printed."""
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import getSampleStyleSheet
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    from xml.sax.saxutils import escape

    def rows_of(data, labels=None):
        rows = []
        for key, value in data.items():
            if key in _SKIP_CERTIFICATE_FIELDS or value in (None, "", [], {}) or isinstance(value, (dict, list)):
                continue
            label = (labels or {}).get(key) or re.sub(r"(?<!^)(?=[A-Z])", " ", key).capitalize()
            if isinstance(value, bool):
                value = "Matched" if value else "Did not match"
            rows.append([label, str(value)])
        return rows

    styles = getSampleStyleSheet()
    out = io.BytesIO()
    doc = SimpleDocTemplate(out, pagesize=A4, title=f"Aadhaar e-KYC Certificate - {client_name}")
    table_style = TableStyle([
        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
        ("BACKGROUND", (0, 0), (0, -1), colors.HexColor("#f1f5f9")),
        ("FONTNAME", (0, 0), (0, -1), "Helvetica-Bold"),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
        ("PADDING", (0, 0), (-1, -1), 6),
    ])
    story = [
        Paragraph("Aadhaar e-KYC Certificate", styles["Title"]),
        # Paragraph text is markup, so every value is escaped (a client name must never become a tag)
        Paragraph(f"Client: {escape(str(client_name))}<br/>Leegality document: {escape(str(document_id))}<br/>"
                  f"Signed: {escape(str(signed_at or 'not returned'))}", styles["Normal"]),
        Spacer(1, 14),
        Paragraph("Details from the Aadhaar eSign certificate", styles["Heading3"]),
        Table(rows_of(certificate, _CERTIFICATE_LABELS), colWidths=[170, 300], style=table_style),
    ]
    checks = rows_of(verification or {}, _VERIFICATION_LABELS)
    if checks:
        story += [Spacer(1, 14), Paragraph("Verification results", styles["Heading3"]),
                  Table(checks, colWidths=[170, 300], style=table_style)]
    story += [Spacer(1, 18), Paragraph(
        "These details were returned by Leegality from the client's Aadhaar eSign of the document above. "
        "The full signing record is in the attached Leegality audit trail.", styles["Italic"])]
    doc.build(story)
    return out.getvalue()


def kyc_documents(document_id, client_name, signer_email):
    """The client's e-KYC files for a COMPLETED document, as (filename, content type, bytes):
    the audit trail always, the Aadhaar e-KYC certificate when the client signed with Aadhaar eSign,
    and every KYC document the client uploaded while signing. Raises rather than returning a partial set.
    Only the signer whose email is `signer_email` (the Welcome Kit's recipient) is read; other invitees are skipped."""
    safe = "".join(ch if ch.isalnum() or ch in " .-_" else "_" for ch in (client_name or "Client")).strip() or "Client"
    status, audit = fetch_completed_pdf(document_id, "auditTrail")
    if audit is None:
        raise HTTPException(status_code=409, detail=f"Document is {status}; its e-KYC record is available only once it is COMPLETED.")
    files = [(f"e-KYC Audit Trail - {safe}.pdf", "application/pdf", audit)]

    settings = _settings()
    _, body = _leegality("GET", "/v3.3/document/details", settings, params={
        "documentId": document_id, "invitations_certificateData": "true",
        "invitations_verificationResponse": "true", "invitations_supportingDocuments": "true"})
    if body.get("status") != 1:
        raise HTTPException(status_code=502, detail=f"Leegality: {_messages(body)}")
    for invitation in (body.get("data") or {}).get("invitations") or []:
        if (invitation.get("inviteeType") or "").upper() != "SIGNER":
            continue
        if (invitation.get("email") or "").strip().lower() != (signer_email or "").strip().lower():
            continue
        certificate = invitation.get("certificateData")
        # Virtual Sign also returns certificateData, holding only the typed name; that is no e-KYC
        aadhaar = "aadhaar" in (invitation.get("usedSignatureType") or "").lower()
        if aadhaar and isinstance(certificate, dict) and any(v for k, v in certificate.items() if k not in _SKIP_CERTIFICATE_FIELDS):
            signed_at = (invitation.get("invitationStatus") or {}).get("signDate")
            files.append((f"Aadhaar e-KYC Certificate - {safe}.pdf", "application/pdf",
                          _certificate_pdf(client_name, document_id, certificate, invitation.get("verificationResponse"), signed_at)))
        for index, item in enumerate(invitation.get("supportingDocuments") or []):
            name, content_type, content = _supporting_document(document_id, invitation, item, index, settings)
            files.append((f"KYC - {name}", content_type, content))
    return files


def documents_for_sale(sale_id):
    """Leegality documents dispatched for a sale, newest first."""
    docs = [r for r in _read_records().values() if r.get("saleId") == sale_id and r.get("documentId")]
    return sorted(docs, key=lambda r: r.get("dispatchedAt") or "", reverse=True)


def _download(document_id, kind):
    doc_status, content = fetch_completed_pdf(document_id, kind)
    if content is None:
        raise HTTPException(status_code=409, detail=f"Document is {doc_status or 'unknown'}; the signed copy is available only once it is COMPLETED.")
    filename = f"{document_id}_{'signed' if kind == 'file' else 'audit_trail'}.pdf"
    return Response(content=content, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@router.get("/esign/{document_id}/signed-pdf")
def esign_signed_pdf(document_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    return _download(document_id, "file")


@router.get("/esign/{document_id}/audit-trail")
def esign_audit_trail(document_id: str, current_user: dict = Depends(require_roles(["Super Admin"]))):
    return _download(document_id, "auditTrail")


@router.post("/webhook")
async def leegality_webhook(request: Request):
    """Receives Leegality signer events. Requires a public HTTPS URL configured on the workflow's invitee."""
    payload = await request.json()
    document_id = payload.get("documentId") or ""
    settings = _settings()
    expected = hmac.new(settings["salt"].encode(), document_id.encode(), hashlib.sha1).hexdigest()
    if not settings["salt"] or not hmac.compare_digest(expected, payload.get("mac") or ""):
        raise HTTPException(status_code=401, detail="Webhook MAC verification failed")

    record = _read_records().get(document_id, {"documentId": document_id})
    events = record.get("webhookEvents", []) + [{"receivedAt": datetime.now(timezone.utc).isoformat(), **payload}]
    _update_record(document_id, {
        "documentStatus": (payload.get("documentStatus") or "").upper() or record.get("documentStatus"),
        "webhookEvents": events[-20:],
    })
    return {"received": True}
