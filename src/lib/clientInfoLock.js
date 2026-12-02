/**
 * One-time New Client submission and the locks that follow it, as the screens show them. The server
 * enforces the same rules on every write (backend/client_lock.py); keep the two in step.
 *
 *  - review:   the New Client submission is waiting for its review → the whole Client Information page is locked
 *  - approved: approved (Telegram group, or the Super Admin), not e-signed yet → New Client locked, Old Client usable
 *  - paid:     a running service in the Paid block (same PAN) → New Client and e-Sign locked until the tenure ends
 * A rejection (disposition "Rejected by Super Admin") unlocks everything so the user can correct and resend.
 */
import { todayKey } from '../services/serviceTenure';

export const UNDER_REVIEW = 'Under Review by Super Admin';
export const REJECTED_DISPOSITION = 'Rejected by Super Admin';
const OLD_CLIENT = 'Old Client';
const PAID_EXPIRED = 'Service Expired';
const REVIEW_PENDING = new Set(['Awaiting Telegram Approval', 'Pending Super Admin Review', 'Pending Super Admin Approval']);

export const LOCKED_REVIEW = "This client's information has already been sent for review. It can be changed only if the review rejects it.";
export const LOCKED_APPROVED = "This client's information was approved, so it cannot be sent again as a New Client. Use Old Client for a renewal.";
export const LOCKED_POST_CALL = 'Under review by the Super Admin. The disposition can change only after the client e-Signs.';

const day = (key) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(key || ''));
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'its tenure ends';
};

const panOf = (doc) => String(doc?.panNumber || doc?.fullClientInfo?.panNumber || doc?.clientInfo?.panNumber || '')
  .replace(/\s/g, '').toUpperCase();
const isRejected = (s) => /reject|declin/i.test(`${s.status || ''} ${s.stage || ''}`);
const isNewClient = (s) => (s.clientType || s.fullClientInfo?.clientType) !== OLD_CLIENT;
const isSigned = (s) => s.eSignStatus === 'Completed' || s.status === 'E-Signed & Converted';
const tenureOver = (p, today) => p.status === PAID_EXPIRED || (!!p.serviceEndDate && today >= p.serviceEndDate);

/** The client's paid service still inside its tenure (same PAN or one of `saleIds`), latest end first. */
export const runningService = (paidClients = [], pan, saleIds = [], today = todayKey()) => {
  const ids = new Set(saleIds);
  return paidClients
    .filter(p => ((pan && panOf(p) === pan) || ids.has(p.saleId)) && !tenureOver(p, today))
    .sort((a, b) => String(b.serviceEndDate || '').localeCompare(String(a.serviceEndDate || '')))[0] || null;
};

/** { kind: null | 'review' | 'approved' | 'paid', message } for a lead's Client Information page. */
export const clientInfoLock = (lead, sales = [], paidClients = [], today = todayKey()) => {
  if (!lead?.id) return { kind: null, message: '' };
  const mine = sales.filter(s => s.leadId === lead.id);
  const live = mine.filter(s => isNewClient(s) && !isRejected(s));
  if (live.some(s => REVIEW_PENDING.has(s.status))) return { kind: 'review', message: LOCKED_REVIEW };
  const pans = new Set([panOf(lead.clientInfo ? { panNumber: lead.clientInfo.panNumber } : {}), ...mine.map(panOf)].filter(Boolean));
  const saleIds = mine.map(s => s.id).filter(Boolean);
  for (const pan of pans.size ? pans : ['']) {
    const service = runningService(paidClients, pan, saleIds, today);
    if (service) {
      return {
        kind: 'paid',
        until: service.serviceEndDate || '',
        message: `This client already has an active service in the Paid block (until ${day(service.serviceEndDate)}). The New Client form and e-Sign stay disabled until the tenure ends. Use Old Client for a renewal.`
      };
    }
  }
  if (live.some(s => !isSigned(s))) return { kind: 'approved', message: LOCKED_APPROVED };
  return { kind: null, message: '' };
};

/** Post-Call Action is locked from "Send to Review" until the client e-Signs (the Super Admin is never locked). */
export const postCallLocked = (lead, sales = []) => {
  if (!lead) return false;
  if (lead.disposition === UNDER_REVIEW) return true;
  return sales.some(s => s.leadId === lead.id && isNewClient(s) && !isRejected(s) && !isSigned(s));
};

/** Why e-Sign is disabled for this sale (null when allowed): the client already has a running paid service. */
export const eSignBlockReason = (sale, sales = [], paidClients = [], today = todayKey()) => {
  const others = sales.filter(s => s.leadId && s.leadId === sale.leadId && s.id !== sale.id).map(s => s.id);
  const service = runningService(paidClients, panOf(sale), others, today);
  if (!service || service.saleId === sale.id) return null;
  return `e-Sign is disabled: this client is already in the Paid block with an active service until ${day(service.serviceEndDate)}.`;
};
