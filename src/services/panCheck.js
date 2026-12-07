/**
 * PAN duplicate check for the Client Information form.
 *
 * With the backend on, the server searches every lead, sale, e-sign record and paid client
 * (not just the ones this user's team can see) and answers only whether the PAN is on file.
 * Offline/demo builds fall back to the records already loaded in the browser.
 */
import { API_BASE_URL, isBackendEnabled, readErrorDetail } from './backendConfig';

export const PAN_PATTERN = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export const normalizePan = (pan) => String(pan || '').replace(/\s+/g, '').toUpperCase();

const pansOf = (doc) => [doc?.panNumber, doc?.clientInfo?.panNumber, doc?.fullClientInfo?.panNumber]
  .filter(Boolean)
  .map(normalizePan);

const isTurnedDown = (sale) => /reject|declin/i.test(`${sale?.status || ''} ${sale?.stage || ''}`);
// Sales still with the submitter (awaiting review or sent back); kept in step with OPEN_SALE_STATUSES in CRMContext.jsx
const OPEN_SALE_STATUSES = ['Pending Super Admin Review', 'Pending Super Admin Approval', 'Rejected by Super Admin', 'Rejected',
  'Awaiting Telegram Approval', 'Rejected in Telegram Review', 'Old Client - Awaiting Approval', 'Old Client - Declined'];

const checkLocally = (pan, leadId, { leads = [], sales = [], eSignRecords = [], paidClients = [] }) => {
  const sources = [
    [paidClients, 'an existing paid client', d => d.leadId],
    [eSignRecords, 'an e-signed client', d => d.leadId],
    [sales.filter(s => !isTurnedDown(s)), 'a submitted sale', d => d.leadId],
    [leads, "another lead's client information", d => d.id]
  ];
  for (const [records, source, leadOf] of sources) {
    const hit = (records || []).some(d => !(leadId && leadOf(d) === leadId) && pansOf(d).includes(pan));
    if (hit) return { exists: true, source };
  }
  return { exists: false };
};

/** Resolves to { exists, source? }. Throws only when the server could not be asked. */
export const checkPanExists = async (rawPan, leadId, localData) => {
  const pan = normalizePan(rawPan);
  if (!PAN_PATTERN.test(pan)) return { exists: false };
  if (!isBackendEnabled()) return checkLocally(pan, leadId, localData || {});

  const token = localStorage.getItem('crm_token') || '';
  const params = new URLSearchParams({ pan, leadId: leadId || '' });
  const res = await fetch(`${API_BASE_URL}/sync/pan-check?${params}`, {
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (!res.ok) throw new Error(await readErrorDetail(res, `PAN check failed (${res.status})`));
  return res.json();
};

export const panDuplicateMessage = (source) =>
  `PAN number already exists in the system (${source || 'existing record'}).`;

/** New Client with a PAN already on file: the rest of the page is locked. */
export const PAN_BLOCKED_MESSAGE = 'Details already exists, contact super admin.';

// ─── Transaction / UTR numbers ────────────────────────────────────────────────
export const TXN_DUPLICATE_MESSAGE = 'UTR number already exists, please contact Super Admin';

export const normalizeTxn = (txn) => String(txn || '').replace(/\s+/g, '').toUpperCase();

const txnsOf = (doc) => [doc, doc?.clientInfo, doc?.fullClientInfo]
  .filter(Boolean)
  .flatMap(src => [...(Array.isArray(src.transactionNumbers) ? src.transactionNumbers : []), src.transactionId])
  .map(normalizeTxn)
  .filter(t => t && t !== 'N/A');

const authGet = async (path, fallbackError) => {
  const token = localStorage.getItem('crm_token') || '';
  const res = await fetch(`${API_BASE_URL}${path}`, { headers: { 'Authorization': `Bearer ${token}` } });
  if (!res.ok) throw new Error(await readErrorDetail(res, fallbackError));
  return res.json();
};

/** Resolves to { exists }. Checks every client's record (New and Old). Throws only when the server could not be asked. */
export const checkTxnExists = async (rawTxn, leadId, { leads = [], sales = [], paidClients = [], eSignRecords = [] } = {}) => {
  const txn = normalizeTxn(rawTxn);
  if (!txn) return { exists: false };
  if (!isBackendEnabled()) {
    // On this lead only the page itself (the lead) and its open sale are skipped; finished payments count
    const sources = [[paidClients, () => false], [eSignRecords, () => false],
      [sales.filter(s => !isTurnedDown(s)), d => d.leadId === leadId && OPEN_SALE_STATUSES.includes(d.status)],
      [leads, d => d.id === leadId]];
    return { exists: sources.some(([records, skip]) => (records || []).some(d => !(leadId && skip(d)) && txnsOf(d).includes(txn))) };
  }
  return authGet(`/sync/txn-check?${new URLSearchParams({ txn, leadId: leadId || '' })}`, 'Transaction number check failed');
};

// ─── Old Client: fill identity & contact details from the CRM by PAN ──────────
const DETAIL_FIELDS = ['clientCategory', 'clientPrefix', 'clientName', 'firmName', 'gstin', 'email', 'phone2', 'clientState'];

/** Resolves to { found, details? } with the client's identity & contact fields already on file for this PAN. */
export const fetchPanDetails = async (rawPan, leadId, { leads = [], sales = [], paidClients = [], eSignRecords = [] } = {}) => {
  const pan = normalizePan(rawPan);
  if (!PAN_PATTERN.test(pan)) return { found: false };
  if (!isBackendEnabled()) {
    const docs = [...leads, ...eSignRecords, ...paidClients, ...sales.filter(s => !isTurnedDown(s))].filter(d => pansOf(d).includes(pan));
    if (!docs.length) return { found: false };
    const details = {};
    docs.forEach(d => {
      const merged = { ...d, ...(d.clientInfo || {}), ...(d.fullClientInfo || {}) };
      if (!merged.clientName) merged.clientName = merged.contactPerson;
      const firm = merged.clientCategory === 'Non-Individual';
      DETAIL_FIELDS.forEach(k => { if (merged[k] && (firm || !['firmName', 'gstin'].includes(k))) details[k] = String(merged[k]); });
      if (firm && merged.gstCertificateFile?.dataUrl) details.gstCertificateFile = merged.gstCertificateFile;
    });
    return { found: true, details };
  }
  return authGet(`/sync/pan-details?${new URLSearchParams({ pan, leadId: leadId || '' })}`, 'Could not look up the PAN');
};

/**
 * New Client: send the PAN to CVL KRA (once per client) and get the client's Name as the KRA holds it.
 * Resolves to { name, kycStatus, alreadyDone } or { unavailable: message } when KRA cannot be asked
 * (not connected yet, or the backend is off); throws on any other error.
 */
export const lookupKraName = async (rawPan, leadId) => {
  const pan = normalizePan(rawPan);
  if (!PAN_PATTERN.test(pan)) return { unavailable: '' };
  if (!isBackendEnabled()) return { unavailable: '' };
  const token = localStorage.getItem('crm_token') || '';
  const params = new URLSearchParams({ leadId: leadId || '' });
  const res = await fetch(`${API_BASE_URL}/kra/pan/${encodeURIComponent(pan)}/lookup?${params}`, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}` }
  });
  if (res.status === 503) return { unavailable: await readErrorDetail(res, 'CVL KRA is not connected yet.') };
  if (!res.ok) throw new Error(await readErrorDetail(res, 'CVL KRA lookup failed.'));
  return res.json();
};
