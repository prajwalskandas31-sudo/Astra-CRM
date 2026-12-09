"""KRA Block: fetch a client's KYC record from CVL KRA and keep the printout on the server.

KRA is done ONCE per client (per PAN), when they are onboarded as a New Client:
  1. On the Client Information Page (New Client), a complete PAN is sent to CVL KRA (lookup_pan). The
     client's Name from the KRA record fills the page's Client Name, so every later step uses it.
  2. The KRA details become a PDF (the same details the CVL portal shows under KYC Inquiry > Print), saved in
     the CRM database (part of the nightly backups) and downloadable from the KRA Block as "<Name>_<PAN>.pdf".
  3. The KRA Block shows "KRA Not Triggered" for a client without one; "Trigger KRA" there covers a client
     whose lookup did not run at submission. Once a PAN has a KRA record and file, it is never triggered again,
     and an Old Client never is (their KRA was done when they were onboarded).
When a KRA comes back with a Name, that Name is written to the client's records (sales, leads, Paid block,
e-Sign records) so every downstream step shows the name as held by the KRA.

Who may use the block follows the Feature Access block ('kra-block'); a user only sees and triggers KRA for
the clients they can see anyway (their own team's sales, every sale for Admins).

CVL connection (CVL "KYC Status API" v2.6): GetToken (api_key header, encrypted username/poscode/password)
gives a session token; GetPanStatus (Token header, encrypted pan/poscode) gives the KYC details. Every body is
AES/CBC/PKCS5 encrypted with the key CVL shares. CVL only answers the IP address it has whitelisted. Without
the credentials in backend/.env, or when CVL refuses, KRA answers 503 with a clear message and saves nothing.
"""
import base64
import io
import json
import os
import re
import urllib.parse
import uuid
from datetime import datetime, timedelta, timezone
from typing import List, Optional, Tuple
from xml.sax.saxutils import escape

from fastapi import APIRouter, Depends, HTTPException, Response
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

try:
    from backend import report_style, store
    from backend.auth import get_current_user, is_admin, ensure_can_download, granted_features
    from backend.sync import team_ids, pan_check as pan_on_file
except ImportError:
    import report_style
    import store
    from auth import get_current_user, is_admin, ensure_can_download, granted_features
    from sync import team_ids, pan_check as pan_on_file


router = APIRouter(prefix="/api/kra", tags=["kra"])

FEATURE_ID = "kra-block"
# Same defaults as the 'kra-block' entry in CRM_FEATURES (src/context/CRMContext.jsx); Feature Access overrides them
DEFAULT_ROLES = {"Super Admin", "Admin"}
RECORDS = "kraRecords"   # one per Trigger KRA: who, when, the KYC status, the file name
FILES = "kraFiles"       # the PDF of each record, base64, same id
IST = timezone(timedelta(hours=5, minutes=30))
PAN_PATTERN = re.compile(r"^[A-Z]{5}[0-9]{4}[A-Z]$")

# backend/.env keys for the CVL KRA API. CVL_KRA_API_URL picks which of CVL's two APIs is used:
#   JSON "KYC Status API" v2.6 (AES + API key), the base without the method name:
#     UAT  https://krapancheck.cvlindia.com/V3/api      LIVE  https://api.kracvl.com/int/api
#   SOAP "Intermediaries Web Services" v6.0 (username / POS code / password only), the .svc address:
#     UAT  https://krapancheck.cvlindia.com/CVLPanInquiry.svc   LIVE  https://pancheck.www.kracvl.com/CVLPanInquiry.svc
ENV_KEYS = ("CVL_KRA_API_URL", "CVL_KRA_USERNAME", "CVL_KRA_POS_CODE", "CVL_KRA_PASSWORD",
            "CVL_KRA_AES_KEY", "CVL_KRA_API_KEY")
SOAP_KEYS = ENV_KEYS[:4]   # the SOAP API needs no AES key or API key
USER_AGENT = "CustomUsrAgnt"   # the value CVL's document gives for the user-agent header
TIMEOUT = 30


class KraNotAvailable(Exception):
    """CVL KRA cannot be asked right now (not set up, or CVL refused); the message is shown to the user.
    `code` is CVL's error code (e.g. WEBERR-028) when CVL gave one."""

    def __init__(self, message: str, code: str = ""):
        super().__init__(message)
        self.code = code


# ==========================================
# CVL KRA connection
# ==========================================
def cvl_settings() -> dict:
    return {key: (os.environ.get(key) or "").strip() for key in ENV_KEYS}


def uses_soap(settings: Optional[dict] = None) -> bool:
    """True when CVL_KRA_API_URL is a SOAP (.svc) address rather than the JSON API base."""
    url = (settings or cvl_settings())["CVL_KRA_API_URL"].lower().rstrip("/")
    return url.endswith(".svc")


def connector_ready() -> bool:
    """True once every credential the chosen CVL API needs is in backend/.env."""
    s = cvl_settings()
    return all(s[k] for k in (SOAP_KEYS if uses_soap(s) else ENV_KEYS))


# --- Encryption (CVL "KYC Status API" v2.6, section 3): AES/CBC/PKCS5 with a random IV per message. The AES key
# CVL gives is base64url text; the message is "<base64url IV>:<base64url ciphertext>", sent as a JSON string.
def _b64url_decode(text: str) -> bytes:
    text = text.strip()
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def encrypt(aes_key: str, plaintext: str) -> str:
    from cryptography.hazmat.primitives import padding
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    iv = os.urandom(16)
    padder = padding.PKCS7(128).padder()
    data = padder.update(plaintext.encode("utf-8")) + padder.finalize()
    enc = Cipher(algorithms.AES(_b64url_decode(aes_key)), modes.CBC(iv)).encryptor()
    return f"{_b64url_encode(iv)}:{_b64url_encode(enc.update(data) + enc.finalize())}"


def decrypt(aes_key: str, message: str) -> str:
    from cryptography.hazmat.primitives import padding
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes
    iv, _, body = message.strip().strip('"').partition(":")
    dec = Cipher(algorithms.AES(_b64url_decode(aes_key)), modes.CBC(_b64url_decode(iv))).decryptor()
    raw = dec.update(_b64url_decode(body)) + dec.finalize()
    unpadder = padding.PKCS7(128).unpadder()
    return (unpadder.update(raw) + unpadder.finalize()).decode("utf-8", errors="ignore")


# CVL's error codes worth explaining in the CRM's words (section 5 of the document)
CVL_ERRORS = {
    "WEBERR-001": "CVL refused the login (User ID / POS code / password, access not set, or password expired).",
    "WEBERR-015": "CVL's access limit is exceeded for today.",
    "WEBERR-020": "CVL refused the session token.",
    "WEBERR-022": "CVL did not receive the encrypted request.",
    "WEBERR-023": "CVL could not decrypt the request: the AES key / API key are not valid for this CVL address "
                  "(for example test keys used on the live address).",
    "WEBERR-026": "CVL refused the API key.",
    "WEBERR-027": "CVL says the PAN format is invalid.",
    "WEBERR-028": "CVL already has a live session token from an earlier login (one at a time, valid up to a day).",
    "WEBERR-029": "CVL refused the request because the CRM server's IP address is not whitelisted with CVL KRA.",
}

# CVL issues ONE session token per login at a time (valid 1 day) and refuses another GetToken while it is valid
# (WEBERR-028 "Duplicate request"), with no way to fetch the live one again. So the token is kept in the database
# (kv, server-only: never synced to browsers), shared by every backend worker and the server's test script, and
# only one worker at a time may log in (a dedicated lock, not the CRM's write lock).
TOKEN_VALUE = "cvlKraToken"
_TOKEN_LOCK_KEY = 7_340_003   # any constant (7_340_001 = store writes, 7_340_002 = Telegram poller)
LOCKED_OUT_RETRY = timedelta(minutes=30)   # after a WEBERR-028, do not ask CVL for a token again before this


def _call(method: str, payload: dict, headers: dict) -> dict:
    """POST one encrypted request to CVL and return the decrypted JSON answer."""
    import httpx
    s = cvl_settings()
    url = f"{s['CVL_KRA_API_URL'].rstrip('/')}/{method}"
    body = json.dumps(encrypt(s["CVL_KRA_AES_KEY"], json.dumps(payload)))
    try:
        res = httpx.post(url, content=body, timeout=TIMEOUT,
                         headers={"Content-Type": "application/json", "User-Agent": USER_AGENT, **headers})
    except httpx.HTTPError as err:
        raise KraNotAvailable(f"CVL KRA could not be reached ({type(err).__name__}). Please try again.") from None
    answer = None
    try:
        answer = json.loads(decrypt(s["CVL_KRA_AES_KEY"], res.text))
    except Exception:   # noqa: BLE001 - CVL sends refusals unencrypted: a JSON string holding the JSON answer
        try:
            plain = json.loads(res.text)
            answer = json.loads(plain) if isinstance(plain, str) else plain
        except Exception:   # noqa: BLE001 - neither (e.g. an HTML error page)
            answer = None
    if not isinstance(answer, dict):
        raise KraNotAvailable(f"CVL KRA answered {method} with HTTP {res.status_code} and no readable data.")
    code = str(answer.get("error_code") or "").strip()
    if code:
        detail = CVL_ERRORS.get(code) or answer.get("error_message") or "Unknown error."
        raise KraNotAvailable(f"CVL KRA ({code}): {detail}", code)
    return answer


def _login_id(s: dict) -> str:
    """Which CVL login a saved token belongs to: new credentials or a new address never reuse an old token."""
    import hashlib
    raw = "|".join(s[k] for k in ("CVL_KRA_API_URL", "CVL_KRA_USERNAME", "CVL_KRA_POS_CODE", "CVL_KRA_API_KEY"))
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def _when(text) -> Optional[datetime]:
    try:
        return datetime.fromisoformat(str(text))
    except (TypeError, ValueError):
        return None


def _saved_token(s: dict, now: datetime) -> dict:
    """The shared token state for the current login: {"token", "expires"} or {"lockedUntil"}; {} if none."""
    saved = store.get_value(TOKEN_VALUE) or {}
    if not isinstance(saved, dict) or saved.get("login") != _login_id(s):
        return {}
    expires, locked = _when(saved.get("expires")), _when(saved.get("lockedUntil"))
    if saved.get("token") and expires and now < expires:
        return saved
    if locked and now < locked:
        return saved
    return {}


def _locked_out_message(until: datetime) -> str:
    return ("CVL KRA is busy with an earlier login session (CVL allows one at a time, for up to a day). The CRM "
            f"will try again after {until.astimezone(IST).strftime('%d %b %Y, %I:%M %p')} IST; until then enter the "
            "Client Name exactly as on the PAN card.")


def _token(stale: str = "") -> str:
    """The shared CVL session token, from the database; a new GetToken only when there is none (or `stale`, the
    token CVL just refused, is still the saved one). One worker logs in at a time; the rest then reuse its token."""
    s = cvl_settings()
    now = datetime.now(timezone.utc)
    saved = _saved_token(s, now)
    if saved.get("token") and saved["token"] != stale:
        return saved["token"]
    with store.named_lock(_TOKEN_LOCK_KEY):
        now = datetime.now(timezone.utc)
        saved = _saved_token(s, now)   # another worker may have logged in while this one waited
        if saved.get("token") and saved["token"] != stale:
            return saved["token"]
        if saved.get("lockedUntil") and not saved.get("token"):
            raise KraNotAvailable(_locked_out_message(_when(saved["lockedUntil"])), "WEBERR-028")
        try:
            answer = _call("GetToken", {"username": s["CVL_KRA_USERNAME"], "poscode": s["CVL_KRA_POS_CODE"],
                                        "password": s["CVL_KRA_PASSWORD"]}, {"api_key": s["CVL_KRA_API_KEY"]})
        except KraNotAvailable as err:
            if err.code != "WEBERR-028":
                raise
            # A token from an earlier login is still live at CVL and cannot be fetched again: wait, do not hammer
            until = now + LOCKED_OUT_RETRY
            store.set_value(TOKEN_VALUE, {"login": _login_id(s), "lockedUntil": until.isoformat()})
            raise KraNotAvailable(_locked_out_message(until), err.code) from None
        if str(answer.get("success")) != "1" or not answer.get("token"):
            raise KraNotAvailable("CVL KRA did not issue a session token: "
                                  + str(answer.get("error_message") or "no reason given"))
        try:
            expires = datetime.strptime(str(answer.get("validity")), "%Y%m%d%H%M%S").replace(tzinfo=IST)
        except ValueError:
            expires = now + timedelta(hours=23)
        store.set_value(TOKEN_VALUE, {"login": _login_id(s), "token": answer["token"],
                                      "expires": (expires - timedelta(minutes=10)).isoformat(),
                                      "issuedAt": now.isoformat()})
        return answer["token"]


def _pan_status(pan: str) -> dict:
    """GetPanStatus with the shared token; if CVL refuses the token (WEBERR-020), log in again once and retry."""
    s = cvl_settings()
    token = _token()
    try:
        return _call("GetPanStatus", {"pan": pan, "poscode": s["CVL_KRA_POS_CODE"]}, {"Token": token})
    except KraNotAvailable as err:
        if err.code != "WEBERR-020":
            raise
    return _call("GetPanStatus", {"pan": pan, "poscode": s["CVL_KRA_POS_CODE"]}, {"Token": _token(stale=token)})


def check_login() -> str:
    """For the server's test script: makes sure the shared token works (logging in only if there is none), so a
    test never takes CVL's one token away from the CRM. Returns a short, value-free summary."""
    if not connector_ready():
        raise KraNotAvailable("The CVL KRA credentials are not on the server.")
    if uses_soap():
        return "SOAP address set; tested on the first lookup."
    _token()
    saved = store.get_value(TOKEN_VALUE) or {}
    until = _when(saved.get("expires"))
    return f"token ready until {until.astimezone(IST).strftime('%d %b %Y, %I:%M %p')} IST" if until else "token ready"


# APP_STATUS: the first digit is the KRA that holds the KYC, the last two the status (section 2.2.5)
KRA_BY_DIGIT = {"0": "CVL KRA", "1": "NDML KRA", "3": "CAMS KRA", "4": "KARVY KRA", "6": "KFIN KRA"}
KYC_STATUS = {"00": "Not Checked", "01": "Submitted", "02": "KRA Verified", "03": "Hold", "04": "Rejected",
              "05": "Not Available", "06": "Deactivated", "07": "KRA Validated", "11": "Existing KYC Submitted",
              "12": "Existing KYC Verified", "13": "Existing KYC Hold", "14": "Existing KYC Rejected",
              "22": "KYC Registered with CVLMF", "88": "Not Checked with Multiple KRA", "99": "Invalid PAN Format"}
UPDATE_STATUS = {"00": "Not Checked", "01": "Modification Under Process", "02": "Modification Registered",
                 "03": "Modification Hold", "04": "Modification Rejected", "05": "", "06": "Deactivated",
                 "07": "Modification Validated", "88": "Not Checked with Multiple KRA"}
KYC_MODE = {"0": "Normal KYC", "1": "e-KYC with OTP", "2": "e-KYC with Biometric", "3": "Online Data Entry and IPV",
            "4": "Offline KYC - Aadhaar", "5": "DigiLocker", "6": "Saral"}
IPV_FLAG = {"Y": "Yes", "N": "No", "E": "Exempted"}
UBO_FLAG = {"Y": "Yes", "N": "No"}
ADDRESS_PROOF = {"01": "Passport", "02": "Driving License", "03": "Bank Passbook", "04": "Bank Account Statement",
                 "05": "Demat Account Statement", "06": "Voter Identity Card", "07": "Ration Card",
                 "08": "Registered Lease / Sale Agreement", "09": "Land Line Telephone Bill", "10": "Electricity Bill",
                 "11": "Gas Bill", "12": "Shops and Establishments Registration", "13": "Flat Maintenance Bill",
                 "14": "Insurance Copy", "31": "Aadhaar", "32": "Any Other Proof of Address"}


def _status(code: str, names: dict) -> Tuple[str, str]:
    """(KRA, description) for a 3-digit APP_STATUS / APP_UPDT_STATUS code; blank means Not Available."""
    code = (code or "").strip()
    if code in ("888", "999"):
        return "", names.get(code[1:], code)
    if len(code) != 3:
        return "", names.get("05") or ("Not Available" if names is KYC_STATUS else "")
    return KRA_BY_DIGIT.get(code[0], ""), names.get(code[1:], code)


def pan_status_rows(inq: dict) -> List[Tuple[str, str]]:
    """GetPanStatus's APP_PAN_INQ as the rows the CVL portal shows on its KYC Inquiry page."""
    kra, status = _status(inq.get("APP_STATUS"), KYC_STATUS)
    _, mod_status = _status(inq.get("APP_UPDT_STATUS"), UPDATE_STATUS)
    delta = str(inq.get("APP_STATUS_DELTA") or "").strip()
    return [
        ("Name", str(inq.get("APP_NAME") or "").strip()),
        ("PAN", str(inq.get("APP_PAN_NO") or "").strip()),
        ("KRA Name", kra),
        ("KYC Date", str(inq.get("APP_ENTRYDT") or "")),
        ("KYC Status", status),
        ("KYC Status Date", str(inq.get("APP_STATUSDT") or "")),
        ("KYC Remarks", str(inq.get("APP_HOLD_DEACTIVE_RMKS") or "")),
        ("KYC Mode", KYC_MODE.get(str(inq.get("APP_KYC_MODE") or "0").strip() or "0", str(inq.get("APP_KYC_MODE") or ""))),
        ("Missing Details", "" if delta in ("", "00") else delta),
        ("Modification Status", mod_status),
        ("Modification Status Date", str(inq.get("APP_MODDT") or "")),
        ("Modification Remarks", str(inq.get("APP_UPDT_RMKS") or "")),
        ("IPV Flag", IPV_FLAG.get(str(inq.get("APP_IPV_FLAG") or "").strip(), str(inq.get("APP_IPV_FLAG") or ""))),
        ("UBO Details", UBO_FLAG.get(str(inq.get("APP_UBO_FLAG") or "").strip(), "")),
        ("PERM ADD Proof", ADDRESS_PROOF.get(str(inq.get("APP_PER_ADD_PROOF") or "").strip(), str(inq.get("APP_PER_ADD_PROOF") or ""))),
        ("CORR ADD Proof", ADDRESS_PROOF.get(str(inq.get("APP_COR_ADD_PROOF") or "").strip(), str(inq.get("APP_COR_ADD_PROOF") or ""))),
    ]


# --- SOAP API (CVL "Intermediaries (SEBI registered) Web Services" v6.0, CVLPanInquiry.svc): GetPassword turns
# the password into an encrypted one for a passKey we choose; GetPanStatus takes pan, userName, posCode, that
# encrypted password and the same passKey. The answer is XML (APP_RES_ROOT / APP_PAN_INQ, or ERROR).
_SOAP_TAG = re.compile(r"<([A-Z][A-Z_]*)\s*/>|<([A-Z][A-Z_]*)>([^<]*)</\2>")


def _soap_call(operation: str, fields: dict) -> str:
    """POST one SOAP request to CVL and return the answer's text with its inner XML unescaped."""
    import html
    import httpx
    s = cvl_settings()
    url = s["CVL_KRA_API_URL"].rstrip("/")
    parts = urllib.parse.urlsplit(url)
    ns = f"{parts.scheme}://{parts.netloc}"   # the service namespace is the host, as in CVL's WSDL
    inner = "".join(f"<tns:{k}>{escape(str(v))}</tns:{k}>" for k, v in fields.items())
    envelope = ('<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/" '
                f'xmlns:tns="{ns}"><soap:Body><tns:{operation}><tns:webApi>{inner}</tns:webApi>'
                f'</tns:{operation}></soap:Body></soap:Envelope>')
    try:
        res = httpx.post(url, content=envelope.encode("utf-8"), timeout=TIMEOUT,
                         headers={"Content-Type": "text/xml; charset=utf-8",
                                  "SOAPAction": f'"{ns}/ICVLPanInquiry/{operation}"'})
    except httpx.HTTPError as err:
        raise KraNotAvailable(f"CVL KRA could not be reached ({type(err).__name__}). Please try again.") from None
    text = html.unescape(res.text or "")
    errors = dict((m[1], m[2]) for m in _SOAP_TAG.findall(text) if m[1] in ("ERROR_CODE", "ERROR_MSG"))
    if errors.get("ERROR_CODE"):
        code = errors["ERROR_CODE"].strip()
        raise KraNotAvailable(f"CVL KRA ({code}): {CVL_ERRORS.get(code) or errors.get('ERROR_MSG') or 'Unknown error.'}")
    if res.status_code != 200:
        raise KraNotAvailable(f"CVL KRA answered {operation} with HTTP {res.status_code}.")
    return text


def _soap_tags(text: str) -> dict:
    """APP_* values of an XML answer as a dict (self-closing tags are blank)."""
    out = {}
    for empty, name, value in _SOAP_TAG.findall(text):
        if empty:
            out.setdefault(empty, "")
        elif name not in out:
            out[name] = value.strip()
    return out


def _fetch_soap(pan: str) -> dict:
    """GetPassword, then GetPanStatus: the APP_PAN_INQ details as a dict."""
    import secrets
    s = cvl_settings()
    pass_key = secrets.token_hex(8)
    encrypted = _soap_tags(_soap_call("GetPassword", {"password": s["CVL_KRA_PASSWORD"], "passKey": pass_key})).get("APP_GET_PASS")
    if not encrypted:
        raise KraNotAvailable("CVL KRA did not return the encrypted password (GetPassword).")
    text = _soap_call("GetPanStatus", {"pan": pan, "userName": s["CVL_KRA_USERNAME"], "posCode": s["CVL_KRA_POS_CODE"],
                                       "password": encrypted, "passKey": pass_key})
    block = re.search(r"<APP_PAN_INQ>(.*?)</APP_PAN_INQ>", text, re.S)
    return _soap_tags(block.group(1)) if block else {}


def fetch_from_cvl(pan: str) -> List[Tuple[str, str]]:
    """The KYC details CVL KRA holds for this PAN (GetPanStatus: the client's KYC across all KRAs), as
    (label, value) rows in the order the CVL portal's KYC Inquiry page shows them."""
    if not connector_ready():
        raise KraNotAvailable("The CVL KRA connection is not set up yet: the CVL credentials are not on the "
                              "server. Nothing was sent to CVL.")
    if uses_soap():
        inq = _fetch_soap(pan)
        if not inq:
            raise KraNotAvailable("CVL KRA returned no KYC details for this PAN.")
        return pan_status_rows(inq)
    answer = _pan_status(pan)
    details = answer.get("resdtls")
    if isinstance(details, str):
        try:
            details = json.loads(details)
        except ValueError:
            raise KraNotAvailable("CVL KRA's answer could not be read.") from None
    inq = (details or {}).get("APP_PAN_INQ") or {}
    if not inq:
        raise KraNotAvailable("CVL KRA returned no KYC details for this PAN.")
    return pan_status_rows(inq)


# ==========================================
# Access
# ==========================================
def can_use(user: dict) -> bool:
    """Feature Access first (the on/off for this user's role), then Super Admin, then the role defaults."""
    explicit = granted_features(user).get(FEATURE_ID)
    if isinstance(explicit, bool):
        return explicit
    return user.get("role") in DEFAULT_ROLES


def require_kra(current_user: dict = Depends(get_current_user)) -> dict:
    if not can_use(current_user):
        raise HTTPException(status_code=403, detail="You do not have access to the KRA Block. Ask the Super Admin to enable it in Feature Access.")
    return current_user


def _sale_owner(sale: dict) -> Optional[str]:
    return sale.get("submittedByUserId") or sale.get("employeeId")


def _can_see(user: dict, owner: Optional[str]) -> bool:
    return is_admin(user) or (owner is not None and owner in team_ids(user))


# ==========================================
# PDF
# ==========================================
def render_pdf(client_name: str, pan: str, rows: List[Tuple[str, str]], fetched_at: datetime, fetched_by: str) -> bytes:
    styles = getSampleStyleSheet()
    small = ParagraphStyle("kraSmall", parent=styles["Normal"], fontSize=8.5, textColor=report_style.NOTE)
    cell = ParagraphStyle("kraCell", parent=styles["Normal"], fontSize=9.5, leading=12, textColor=report_style.INK)
    label = ParagraphStyle("kraLabel", parent=cell, fontName="Helvetica-Bold")
    head = report_style.header_style(cell, "Helvetica-Bold")

    when = fetched_at.astimezone(IST).strftime("%d %b %Y %H:%M:%S IST")
    story = [
        report_style.banner("KYC Details - CVL KRA", 170 * mm, "Helvetica-Bold", "Helvetica",
                            [f"{client_name} | PAN {pan}", f"Fetched on {when} by {fetched_by} from CVL KRA (KYC Inquiry)"]),
        Spacer(1, 6 * mm),
    ]
    data = [[Paragraph("Field", head), Paragraph("Value", head)]]
    data += [[Paragraph(escape(str(k)), label), Paragraph(escape(str(v if v not in (None, "") else "-")), cell)]
             for k, v in rows]
    table = Table(data, colWidths=[60 * mm, 110 * mm], repeatRows=1)
    table.setStyle(TableStyle(report_style.table_commands(1) + [
        ("BACKGROUND", (0, 1), (0, -1), report_style.LABEL),
        ("TOPPADDING", (0, 1), (-1, -1), 5), ("BOTTOMPADDING", (0, 1), (-1, -1), 5),
    ]))
    story += [table, Spacer(1, 8 * mm),
              Paragraph("Disclaimer: these details are as held by the KRA on the date above and are for the "
                        "intermediary's KYC records only.", small)]

    buf = io.BytesIO()
    SimpleDocTemplate(buf, pagesize=A4, leftMargin=18 * mm, rightMargin=18 * mm, topMargin=16 * mm,
                      bottomMargin=16 * mm, title=f"KRA {pan}", author="Astra CRM").build(story)
    return buf.getvalue()


def file_name(client_name: str, pan: str) -> str:
    """The download is saved as the client's Name and PAN, e.g. SINGH_SAURAV_SANJAY_HQAPS3584N.pdf."""
    safe = re.sub(r"[^A-Za-z0-9]+", "_", client_name or "Client").strip("_") or "Client"
    return f"{safe}_{pan}.pdf"


def _find_value(rows: List[Tuple[str, str]], wanted: str) -> str:
    for k, v in rows:
        if str(k).strip().lower() == wanted:
            return str(v or "")
    return ""


# ==========================================
# API
# ==========================================
def _public(record: dict) -> dict:
    return {k: v for k, v in record.items() if k != "ownerId"}


def _pan_of(doc: dict) -> str:
    info = doc.get("fullClientInfo") or doc.get("clientInfo") or {}
    return str(doc.get("panNumber") or info.get("panNumber") or "").strip().upper()


def existing_record(pan: str) -> Optional[dict]:
    """The KRA already done for this PAN (a record with its file), if any: KRA is done once per client."""
    for record in sorted(store.all(RECORDS), key=lambda r: r.get("fetchedAt") or ""):
        if record.get("pan") == pan and store.get(FILES, record["id"]):
            return record
    return None


def _already_done(record: dict) -> str:
    when = (record.get("fetchedAt") or "")[:10]
    return (f"KRA is already done for this client (PAN {record.get('pan')}, on {when} by "
            f"{record.get('fetchedByName') or 'a user'}). KRA is done only once, when the client is onboarded "
            f"as a New Client; download the saved KRA file from the KRA Block.")


def _is_old_client(sale: dict) -> bool:
    return "Old Client" in (sale.get("clientType"), (sale.get("fullClientInfo") or {}).get("clientType"))


def sync_client_name(pan: str, name: str, only_lead: Optional[str] = None) -> int:
    """Write the KRA's Name for this PAN into every record that carries the client's name, so the Client
    Information Page and every step after it (Sale Approvals, e-Sign, Paid block, invoices, reports) use it.
    A Non-Individual's firm name stays as it is. With only_lead, only that lead and its sales change (the
    Client Information Page lookup). Returns how many records changed."""
    name = (name or "").strip()
    if not name:
        return 0
    if only_lead:
        lead = store.get("leads", only_lead)
        changed = 0
        for sale in store.all("sales"):
            if sale.get("leadId") == only_lead and _pan_of(sale) == pan:
                info = dict(sale.get("fullClientInfo") or {})
                if info:
                    info["clientName"] = name
                new = {**sale, "contactPerson": name, **({"fullClientInfo": info} if info else {})}
                if not info.get("firmName") or info.get("clientCategory") != "Non-Individual":
                    new["clientName"] = name
                if new != sale:
                    store.put("sales", sale["id"], new)
                    changed += 1
        if lead and lead.get("contactPerson") != name:
            store.put("leads", lead["id"], {**lead, "contactPerson": name})
            changed += 1
        return changed
    changed = 0

    def put_if_changed(collection: str, old: dict, new: dict):
        nonlocal changed
        if new != old:
            store.put(collection, new["id"], new)
            changed += 1

    lead_ids = set()
    for sale in store.all("sales"):
        if _pan_of(sale) != pan:
            continue
        info = dict(sale.get("fullClientInfo") or {})
        new = {**sale, "contactPerson": name}
        if info:
            info["clientName"] = name
            new["fullClientInfo"] = info
        if not info.get("firmName") or info.get("clientCategory") != "Non-Individual":
            new["clientName"] = name
        if sale.get("leadId"):
            lead_ids.add(sale["leadId"])
        put_if_changed("sales", sale, new)
    for lead in store.all("leads"):
        if lead.get("id") not in lead_ids and _pan_of(lead) != pan:
            continue
        info = dict(lead.get("clientInfo") or {})
        new = {**lead, "contactPerson": name}
        if info:
            info["clientName"] = name
            new["clientInfo"] = info
        put_if_changed("leads", lead, new)
    for collection in ("paidClients", "eSignRecords"):
        for doc in store.all(collection):
            if str(doc.get("panNumber") or "").strip().upper() == pan and doc.get("clientName") != name:
                put_if_changed(collection, doc, {**doc, "clientName": name})
    return changed


def _save_kra(pan: str, rows: List[Tuple[str, str]], fallback_name: str, user: dict, owner: Optional[str],
              sale_id: Optional[str] = None, lead_id: Optional[str] = None, only_lead: Optional[str] = None) -> dict:
    """Store the KRA record and its PDF, and sync the KRA's Name to the client's records."""
    kra_name = _find_value(rows, "name").strip()
    client_name = kra_name or fallback_name
    now = datetime.now(timezone.utc)
    fetched_by = user.get("name") or user.get("email") or user["id"]
    pdf = render_pdf(client_name, pan, rows, now, fetched_by)
    record_id = f"kra-{uuid.uuid4().hex[:12]}"
    record = {
        "id": record_id, "saleId": sale_id, "leadId": lead_id, "pan": pan,
        "clientName": client_name, "kraClientName": kra_name,
        "kycStatus": _find_value(rows, "kyc status"), "kraName": _find_value(rows, "kra name"),
        "fetchedAt": now.isoformat(), "fetchedById": user["id"], "fetchedByName": fetched_by,
        "fileName": file_name(client_name, pan), "ownerId": owner,
    }
    with store.transaction():
        done = existing_record(pan)
        if done:   # someone else finished first: still only one KRA per client
            raise HTTPException(status_code=409, detail=_already_done(done))
        store.put(FILES, record_id, {"id": record_id, "pdf": base64.b64encode(pdf).decode()})
        store.put(RECORDS, record_id, record)
        record["namesUpdated"] = sync_client_name(pan, kra_name, only_lead=only_lead)
    return record


@router.get("/records")
def list_records(current_user: dict = Depends(require_kra)):
    """Every saved KRA the user may see, newest first, and whether Trigger KRA works yet."""
    records = [r for r in store.all(RECORDS) if _can_see(current_user, r.get("ownerId"))]
    records.sort(key=lambda r: r.get("fetchedAt") or "", reverse=True)
    return {"connectorReady": connector_ready(), "records": [_public(r) for r in records]}


@router.post("/sales/{sale_id}/trigger")
def trigger_kra(sale_id: str, current_user: dict = Depends(require_kra)):
    sale = store.get("sales", sale_id)
    if not sale or not _can_see(current_user, _sale_owner(sale)):
        raise HTTPException(status_code=404, detail="That client was not found.")
    info = sale.get("fullClientInfo") or {}
    pan = _pan_of(sale)
    if not PAN_PATTERN.match(pan):
        raise HTTPException(status_code=400, detail="This client has no valid PAN on the Client Information page.")
    done = existing_record(pan)
    if done:
        raise HTTPException(status_code=409, detail=_already_done(done))
    if _is_old_client(sale):
        raise HTTPException(status_code=400, detail="KRA is done only when a client is onboarded as a New Client; "
                                                    "this is an Old Client sale.")
    client_name = info.get("clientName") or sale.get("contactPerson") or sale.get("clientName") or ""

    try:
        rows = fetch_from_cvl(pan)
    except KraNotAvailable as err:
        raise HTTPException(status_code=503, detail=str(err))
    return _public(_save_kra(pan, rows, client_name, current_user, _sale_owner(sale), sale_id=sale_id,
                             lead_id=sale.get("leadId")))


LOOKUPS_PER_USER_PER_DAY = 30
_lookups: dict = {}   # (user id, IST day) -> CVL lookups made from the Client Information Page


def _count_lookup(user_id: str) -> None:
    day = datetime.now(IST).strftime("%Y-%m-%d")
    for key in [k for k in _lookups if k[1] != day]:
        del _lookups[key]
    used = _lookups.get((user_id, day), 0)
    if used >= LOOKUPS_PER_USER_PER_DAY:
        raise HTTPException(status_code=429, detail="Too many CVL KRA lookups today. Enter the Client Name by hand, "
                                                    "or ask an Admin to use Trigger KRA in the KRA Block.")
    _lookups[(user_id, day)] = used + 1


@router.post("/pan/{pan}/lookup")
def lookup_pan(pan: str, leadId: str = "", current_user: dict = Depends(get_current_user)):
    """Client Information Page (New Client): send the PAN to CVL KRA and return the client's Name as the KRA
    holds it, to fill in the page.

    Only for a lead the user can see, and only for a PAN that is not already on another client's record (the
    page's own duplicate check), so a lookup never reads or renames anyone else's client. A PAN that already
    has a KRA is never sent again; its saved Name is returned only to someone who can see that client."""
    pan = (pan or "").strip().upper()
    if not PAN_PATTERN.match(pan):
        raise HTTPException(status_code=400, detail="Enter a valid 10-character PAN.")
    lead = store.get("leads", leadId) if leadId else None
    owner = store.owner_of("leads", lead) if lead else None
    if not lead or not _can_see(current_user, owner):
        raise HTTPException(status_code=404, detail="That lead was not found.")
    if pan_on_file(pan=pan, leadId=leadId, current_user=current_user).get("exists"):
        raise HTTPException(status_code=409, detail="This PAN is already on another client's record.")
    done = existing_record(pan)
    if done:
        visible = done.get("leadId") == leadId or _can_see(current_user, done.get("ownerId"))
        return {"pan": pan, "name": (done.get("kraClientName") or done.get("clientName") or "") if visible else "",
                "kycStatus": (done.get("kycStatus") or "") if visible else "", "alreadyDone": True}
    _count_lookup(current_user["id"])
    try:
        rows = fetch_from_cvl(pan)
    except KraNotAvailable as err:
        raise HTTPException(status_code=503, detail=str(err))
    record = _save_kra(pan, rows, "", current_user, owner, lead_id=leadId, only_lead=leadId)
    return {"pan": pan, "name": record["kraClientName"], "kycStatus": record["kycStatus"], "alreadyDone": False}


@router.get("/records/{record_id}/pdf")
def download_pdf(record_id: str, current_user: dict = Depends(require_kra)):
    ensure_can_download(current_user)
    record, file = store.get(RECORDS, record_id), store.get(FILES, record_id)
    if not record or not file or not _can_see(current_user, record.get("ownerId")):
        raise HTTPException(status_code=404, detail="That KRA file was not found.")
    name = record.get("fileName") or f"KRA_{record.get('pan', '')}.pdf"
    return Response(base64.b64decode(file["pdf"]), media_type="application/pdf",
                    headers={"Content-Disposition": f"attachment; filename=\"{name}\"; filename*=UTF-8''{urllib.parse.quote(name)}"})
