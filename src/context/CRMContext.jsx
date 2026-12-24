import React, { createContext, useContext, useState, useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { 
  getLeegalityConfig, 
  saveLeegalityConfig, 
  dispatchLeegalitySignRequest,
  getLeegalityDocumentStatus,
  deleteLeegalityESign,
  isRealLeegalityDispatch,
  getEKycLight
} from '../services/leegalityService';
import { getPrimarySignatory, pullSignaturesFromServer } from '../services/digitalSignatureService';
import { buildPaidClient, defaultSegmentsForService, disableTelegram, isTenureOver, todayKey, PAID_STATUS_EXPIRED, sameSegment } from '../services/serviceTenure';
import { API_BASE_URL, isBackendEnabled, isBackendAuthoritative, readErrorDetail } from '../services/backendConfig';
import { isUnassignedLead } from '../lib/teamScope';
import { useServerSync } from '../services/serverSync';
import { clearSyncCache } from '../services/syncCache';
import { installAuditHooks, logSignOut } from '../services/auditClient';
import { eSignBlockReason, REJECTED_DISPOSITION } from '../lib/clientInfoLock';

// The 401 text for a token that ran out (get_current_user in backend/auth.py)
const SESSION_EXPIRED = 'Invalid or expired authentication token';

// Which crm_* keys this browser held before the app wrote anything (the server import needs to know
// whether local data is real or just defaults saved on first render).
export const MAX_COMPANY_ASSETS = 10;
const LOCAL_KEYS_AT_START = typeof window !== 'undefined' ? new Set(Object.keys(localStorage)) : new Set();

// localStorage is only a cache of the server data; a full browser quota must never crash the app.
const cacheSet = (key, value) => {
  try {
    localStorage.setItem(key, value);
  } catch (e) {
    console.warn(`Browser storage is full; "${key}" is not cached locally (the server copy is unaffected).`);
  }
};

// The big collections change often (every sync poll, every lead edit) and serializing them blocks the
// screen, so they are written in the background: at most once every couple of seconds, when the browser is
// idle, and right away when the page is hidden or closed.
const pendingCache = new Map();
let cacheTimer = null;
const flushCache = () => {
  if (cacheTimer) { clearTimeout(cacheTimer); cacheTimer = null; }
  const entries = [...pendingCache];
  pendingCache.clear();
  entries.forEach(([key, value]) => cacheSet(key, JSON.stringify(value)));
};
const cacheLater = (key, value) => {
  pendingCache.set(key, value);
  if (cacheTimer) return;
  cacheTimer = setTimeout(() => {
    cacheTimer = null;
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(flushCache, { timeout: 2000 });
    else flushCache();
  }, 1500);
};
/** Forget writes not made yet, so data being cleared from the cache is not written back. */
const dropPendingCache = () => {
  pendingCache.clear();
  if (cacheTimer) { clearTimeout(cacheTimer); cacheTimer = null; }
};
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushCache);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushCache(); });
}

const LEADS_CACHE_MAX = 3000;
let leadsCacheCleared = false;

const uniqueId = (prefix) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

// ─── IP Detection & Restriction Utilities ───────────────────────────────────
// Fetches the user's current public IP from a free, no-auth API.
// A private/loopback address means the server is not the public face (local development): ask ipify instead.
const isPrivateIP = (ip) => /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80:|localhost)/i.test(ip || '');

async function detectPublicIP() {
  // The CRM server sees the browser's public address already: no call to a third-party service
  if (isBackendEnabled()) {
    try {
      const res = await fetch(`${API_BASE_URL}/client-ip`, { cache: 'no-store' });
      if (res.ok) {
        const { ip } = await res.json();
        if (ip && !isPrivateIP(ip)) return ip;
      }
    } catch (_) {}
  }
  try {
    const res = await fetch('https://api.ipify.org?format=json', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      return data.ip || null;
    }
  } catch (_) {}
  try {
    const res2 = await fetch('https://api64.ipify.org?format=json', { cache: 'no-store' });
    if (res2.ok) {
      const data2 = await res2.json();
      return data2.ip || null;
    }
  } catch (_) {}
  return null;
}

// Load the global IP registry from localStorage
function loadIPRegistry() {
  try {
    const raw = localStorage.getItem('crm_ip_registry');
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return {}; // { userId: [{ ip, registeredAt, label }] }
}

// Save the global IP registry to localStorage
function saveIPRegistry(registry) {
  cacheSet('crm_ip_registry', JSON.stringify(registry));
}

const DEFAULT_USERS = [
  { id: 'usr-1', name: 'Srinivas R', email: 'superadmin@company.com', mobile: '+91 98765 43210', role: 'Super Admin', password: 'superadmin123', status: 'Active', reportingTo: 'Board of Directors', expiryDate: '27-07-2028', employeeId: 'EMP-001', adminAccessEnabled: true, bankAccountNumber: '91234567890123', ifscCode: 'HDFC0000123', bankNameAndBranch: 'HDFC Bank, MG Road Branch', familyReferenceNumber: '+91 98765 43219', referredBy: 'Board of Directors' },
  { id: 'usr-2', name: 'Rajesh Kumar', email: 'admin@company.com', mobile: '+91 98765 43211', role: 'Admin', password: 'admin123', status: 'Active', reportingTo: 'Srinivas R', expiryDate: '27-07-2028', employeeId: 'EMP-002', adminAccessEnabled: true, bankAccountNumber: '91234567890124', ifscCode: 'SBIN0001452', bankNameAndBranch: 'State Bank of India, Indiranagar Branch', familyReferenceNumber: '+91 98765 43220', referredBy: 'Srinivas R (EMP-001)' },
  { id: 'usr-3', name: 'Vikram Seth', email: 'vikram.manager@company.com', mobile: '+91 98765 43212', role: 'Manager', password: 'manager123', status: 'Active', reportingTo: 'Rajesh Kumar', expiryDate: '15-12-2027', employeeId: 'MGR-101', adminAccessEnabled: false, bankAccountNumber: '91234567890125', ifscCode: 'ICIC0000456', bankNameAndBranch: 'ICICI Bank, Koramangala Branch', familyReferenceNumber: '+91 98765 43221', referredBy: 'Srinivas R (EMP-001)' },
  { id: 'usr-4', name: 'Priya Nair', email: 'priya.tl@company.com', mobile: '+91 98765 43213', role: 'Team Leader', password: 'tl123', status: 'Active', reportingTo: 'Vikram Seth', expiryDate: '15-12-2027', employeeId: 'TL-201', adminAccessEnabled: false, bankAccountNumber: '91234567890126', ifscCode: 'UTIB0000789', bankNameAndBranch: 'Axis Bank, Whitefield Branch', familyReferenceNumber: '+91 98765 43222', referredBy: 'Vikram Seth (MGR-101)' },
  { 
    id: 'usr-5', 
    name: 'ABHINAYA M', 
    email: 'abhinaya@company.com', 
    mobile: '+91 98765 43214', 
    role: 'Executive', 
    password: 'executive123',
    status: 'Active', 
    reportingTo: 'Priya Nair', 
    expiryDate: '10-10-2026', 
    employeeId: 'EXEC-301', 
    adminAccessEnabled: false, 
    bankAccountNumber: '91234567890127', 
    ifscCode: 'HDFC0000456', 
    bankNameAndBranch: 'HDFC Bank, HSR Layout Branch', 
    familyReferenceNumber: '+91 98765 43223', 
    referredBy: 'Priya Nair (TL-201)'
  },
  { 
    id: 'usr-6', 
    name: 'AJAY', 
    email: 'ajay@company.com', 
    mobile: '+91 98765 43215', 
    role: 'Executive', 
    password: 'executive123',
    status: 'Active', 
    reportingTo: 'Priya Nair', 
    expiryDate: '10-10-2026', 
    employeeId: 'EXEC-302', 
    adminAccessEnabled: false, 
    bankAccountNumber: '91234567890128', 
    ifscCode: 'KKBK0000987', 
    bankNameAndBranch: 'Kotak Mahindra Bank, Jayanagar Branch', 
    familyReferenceNumber: '+91 98765 43224', 
    referredBy: 'Priya Nair (TL-201)'
  },
  { id: 'usr-7', name: 'AKSHATA', email: 'tajayvarma76@gmail.com', mobile: '+91 98765 43216', role: 'Executive', password: 'executive123', status: 'Active', reportingTo: 'Priya Nair', expiryDate: '10-10-2026', employeeId: 'EXEC-303', adminAccessEnabled: false, bankAccountNumber: '91234567890129', ifscCode: 'BARB0KORAMA', bankNameAndBranch: 'Bank of Baroda, Electronic City', familyReferenceNumber: '+91 98765 43225', referredBy: 'Priya Nair (TL-201)' },
  { id: 'usr-8', name: 'ANITHA', email: 'anitha@company.com', mobile: '+91 98765 43217', role: 'Executive', password: 'executive123', status: 'Active', reportingTo: 'Priya Nair', expiryDate: '10-10-2026', employeeId: 'EXEC-304', adminAccessEnabled: false, bankAccountNumber: '91234567890130', ifscCode: 'PUNB0001234', bankNameAndBranch: 'Punjab National Bank, BTM Layout', familyReferenceNumber: '+91 98765 43226', referredBy: 'Priya Nair (TL-201)' },
  { id: 'usr-9', name: 'Kiran Verma', email: 'kiran.v@company.com', mobile: '+91 98765 43218', role: 'Executive', password: 'executive123', status: 'Inactive', reportingTo: 'Priya Nair', expiryDate: '01-01-2025', employeeId: 'EXEC-305', adminAccessEnabled: false, bankAccountNumber: '91234567890131', ifscCode: 'HDFC0000999', bankNameAndBranch: 'HDFC Bank, Malleshwaram Branch', familyReferenceNumber: '+91 98765 43227', referredBy: 'Priya Nair (TL-201)' }
];

const DEFAULT_DOCUMENT_TYPES = [
  { id: 'doctype-1', name: 'Aadhar Card', required: true, description: 'Government issued Aadhaar identification card' },
  { id: 'doctype-2', name: 'PAN Card', required: true, description: 'Permanent Account Number card for taxation' },
  { id: 'doctype-3', name: '10th Marks Card', required: true, description: 'Secondary School Leaving Certificate / 10th standard marks memo' },
  { id: 'doctype-4', name: 'Resume / CV', required: false, description: 'Updated professional resume or curriculum vitae' },
  { id: 'doctype-5', name: 'Graduation Certificate', required: false, description: 'Degree convocation or provisional passing certificate' }
];

const DEFAULT_USER_CUSTOM_FIELDS = [
  {
    id: 'ucf-1',
    fieldName: 'Emergency Contact Details',
    subField1Name: 'Contact Person Name',
    subField2Name: 'Emergency Mobile Number'
  },
  {
    id: 'ucf-2',
    fieldName: 'Previous Employment History',
    subField1Name: 'Previous Company Name',
    subField2Name: 'Past Designation / Experience'
  }
];

const DEFAULT_DISPOSITIONS = [
  { id: 'disp-1', name: 'New Lead', requiresDateTimePicker: false, color: 'blue', isDefault: true },
  { id: 'disp-2', name: 'Interested', requiresDateTimePicker: false, color: 'emerald', isDefault: true },
  { id: 'disp-3', name: 'Call Back Later', requiresDateTimePicker: true, color: 'amber', isDefault: true },
  { id: 'disp-4', name: 'Give Demo Call', requiresDateTimePicker: true, color: 'purple', isDefault: true },
  { id: 'disp-5', name: 'Follow Up', requiresDateTimePicker: true, color: 'indigo', isDefault: true },
  { id: 'disp-6', name: 'Not Interested', requiresDateTimePicker: false, color: 'rose', isDefault: false },
  { id: 'disp-7', name: 'Commitment', requiresDateTimePicker: false, color: 'cyan', isDefault: false },
  { id: 'disp-8', name: 'Paid / Converted', requiresDateTimePicker: false, color: 'emerald', isDefault: false }
];

// The official service tiers. Telegram bots (TELEGRAM_BOTS) and SMS routing match clients by these exact names.
export const DEFAULT_SERVICES = [
  { id: 'srv-stock-cash', name: 'Stock Cash', description: 'Equity cash segment research calls' },
  { id: 'srv-stock-future', name: 'Stock Future', description: 'Single-stock futures research calls' },
  { id: 'srv-stock-options', name: 'Stock Options', description: 'Single-stock options research calls' },
  { id: 'srv-index-futures', name: 'Index Futures', description: 'Index futures research calls' },
  { id: 'srv-index-options', name: 'Index Options', description: 'Index options research calls' },
  { id: 'srv-bullions', name: 'Bullions', description: 'Gold and silver research calls' },
  { id: 'srv-base-metals', name: 'Base Metals', description: 'Base metals research calls' },
  { id: 'srv-energy', name: 'Energy', description: 'Crude oil and natural gas research calls' },
  { id: 'srv-mcx-derivatives', name: 'MCX Derivatives', description: 'MCX derivatives research calls' },
  { id: 'srv-nse-derivatives', name: 'NSE Derivatives', description: 'NSE derivatives research calls' },
  { id: 'srv-bse-derivatives', name: 'BSE Derivatives', description: 'BSE derivatives research calls' },
  { id: 'srv-hni-options', name: 'HNI Options - NSE & BSE', description: 'High net-worth options research on NSE & BSE' }
];
// Bumped when the official list changes, so browsers holding an older saved list switch to it
const SERVICES_VERSION = '2026-11-official-tiers';

// Company Profile block: the firm's own details, edited by the Super Admin
export const DEFAULT_COMPANY_PROFILE = {
  companyName: '',
  brandName: '', // payslips print "<Brand Name> by <Company Name>"
  natureOfBusiness: '',
  companyLogo: '', // image data URL, shrunk in the browser; checked in backend/sync.py
  sebiRegistrationNumber: '',
  contact: '',
  email: '',
  website: '',
  registeredAddress: '',
  state: '',
  investorCharterUrl: '',
  gstin: '', // printed on Old Client invoices (they become "Tax Invoice" once it is set)
  // [{id, bankName, accountNumber, ifscCode, accountType, bankBranch, upiId, paymentGatewayLink}]
  bankAccounts: []
};

// Login Disclaimer pop-up (System Settings): every user must accept it right after signing in.
// The message is plain text (line breaks kept); limits match backend/sync.py.
export const LOGIN_DISCLAIMER_LIMITS = { title: 150, message: 10000 };
export const LOGIN_DISCLAIMER_BUTTON = 'I have read the terms and conditions';
export const DEFAULT_LOGIN_DISCLAIMER = {
  enabled: true,
  title: 'Terms & Conditions of Use',
  message: [
    'This CRM and all client, lead and business information in it are confidential and belong to the company.',
    '',
    'By continuing, you agree that:',
    '• You will use this CRM only for authorised company work.',
    '• You will not copy, download, share or disclose any client data outside the company.',
    '• You will not share your login ID or password with anyone.',
    '• Your activity in the CRM is recorded and may be reviewed at any time.',
    '• Misuse of the CRM or its data can lead to disciplinary and legal action.',
    '',
    'If you do not agree, sign out now.'
  ].join('\n')
};

// Short fingerprint of a login session + disclaimer text, so acceptance is remembered for this login only
// and asked again when the Super Admin changes the text (the token itself is never stored here).
const fingerprint = (text) => {
  let h = 5381;
  for (let i = 0; i < text.length; i++) h = ((h * 33) ^ text.charCodeAt(i)) >>> 0;
  return `${h.toString(36)}-${text.length.toString(36)}`;
};
const DISCLAIMER_ACK_KEY = 'crm_login_disclaimer_ack';
// If the server cannot be reached, the cached disclaimer is shown after this long instead of waiting forever
const DISCLAIMER_SYNC_WAIT_MS = 10000;

// Client type on the Client Information Page. Values must match backend/old_client_review.py and sync.py.
export const NEW_CLIENT = 'New Client';
export const OLD_CLIENT = 'Old Client';
export const OLD_CLIENT_STATUS = {
  awaiting: 'Old Client - Awaiting Approval',
  approved: 'Old Client - Approved',
  declined: 'Old Client - Declined'
};
export const OLD_CLIENT_STAGE = { awaiting: 'Awaiting Telegram Approval (Old Client)' };
// Sales still with the executive (sync.py OPEN_SALE_STATUSES): a new submission for the lead replaces these
export const OPEN_SALE_STATUSES = ['Pending Super Admin Review', 'Pending Super Admin Approval', 'Rejected by Super Admin', 'Rejected',
  'Awaiting Telegram Approval', 'Rejected in Telegram Review', OLD_CLIENT_STATUS.awaiting, OLD_CLIENT_STATUS.declined];
export const isOldClientSale = (sale) => sale?.clientType === OLD_CLIENT;

export const DEFAULT_VOICE_AGENT_SETTINGS = {
  enabled: true,
  botName: 'Astra AI Compliance Voice Bot',
  autoTrigger: true,
  provider: 'Leegality Voice API',
  voiceLanguage: 'English / Hindi',
  questions: [
    { id: 'q1', text: 'Hello, this is Astra CRM Automated Compliance Verification. Am I speaking with the client?' },
    { id: 'q2', text: 'Do you confirm subscribing to research services with full understanding of market risk disclosures?' },
    { id: 'q3', text: 'Do you confirm paying the subscription fee directly via valid banking channels?' },
    { id: 'q4', text: 'Do you consent to proceed to the Leegality digital e-sign of the terms and conditions agreement?' }
  ]
};

export const DEFAULT_FINANCIAL_SETTINGS = {
  maxGrossSales: 200000,
  adminOverridePassword: 'admin123',
  cDivisorFactor: 1.18,
  cDivisorPassword: 'admin123'
};

export const DEFAULT_NOTIFICATIONS = [
  {
    id: 'notif-1',
    title: 'sCRM Platform 2.4.0 Active',
    message: 'System loaded with Client Information Page, Voice Agent Verification & Leegality E-Sign API integration.',
    timestamp: 'Today',
    read: false,
    type: 'system'
  }
];


const DEFAULT_LEADS = [
  {
    id: 'LD-101',
    clientName: 'Apex Capital Hub',
    contactPerson: 'Vikramaditya Rao',
    phone: '+91 98451 98210',
    email: 'vikram.rao@apexcapital.in',
    language: 'Hindi',
    assignedToId: 'usr-1',
    assigned_user_id: 'usr-1',
    assignedToName: 'Srinivas R',
    sourceFileName: 'Master_Enterprise_Records.xlsx',
    disposition: 'Ready for E-Sign',
    dispositionScheduledAt: '',
    value: '₹75,000',
    clientInfoSubmitted: true,
    clientInfo: {
      clientPrefix: 'Mr.',
      clientName: 'Vikramaditya Rao',
      firmName: 'Apex Capital Hub',
      panNumber: 'ABCDE1234F',
      clientCategory: 'Individual',
      email: 'vikram.rao@apexcapital.in',
      phone1: '+91 98451 98210',
      phone2: '',
      serviceName: 'Index Options',
      serviceTenure: '6 months',
      grossSales: '75000',
      netSales: '63559.32',
      gst: '11440.68',
      transactionNumbers: ['TXN-8841920'],
      clientState: 'Karnataka',
      paymentDate: '2026-10-22'
    },
    history: [{ date: '2026-10-22', text: 'Client Information Page filled and approved. Ready for Leegality E-Sign.' }]
  },
  {
    id: 'LD-102',
    clientName: 'Narayana Tech Labs',
    contactPerson: 'Pooja Hegde',
    phone: '+91 97412 88319',
    email: 'pooja.h@narayanatech.com',
    language: 'English',
    assignedToId: 'usr-7',
    assigned_user_id: 'usr-7',
    assignedToName: 'AKSHATA',
    sourceFileName: 'Master_Enterprise_Records.xlsx',
    disposition: 'Interested',
    dispositionScheduledAt: '',
    value: '₹3,50,000',
    history: [{ date: '2026-10-22', text: 'Call completed. High conversion intent expressed.' }]
  },
  {
    id: 'LD-103',
    clientName: 'Infosun Analytics',
    contactPerson: 'Ramesh Sundaram',
    phone: '+91 99881 23412',
    email: 'ramesh@infosun.org',
    language: 'Kannada',
    assignedToId: 'usr-5',
    assigned_user_id: 'usr-5',
    assignedToName: 'ABHINAYA M',
    sourceFileName: 'Master_Enterprise_Records.xlsx',
    disposition: 'New Lead',
    dispositionScheduledAt: '',
    value: '₹4,20,000',
    history: [{ date: '2026-10-22', text: 'Initial allocation.' }]
  },
  {
    id: 'LD-104',
    clientName: 'Vanguard Retailers',
    contactPerson: 'Anjali Desai',
    phone: '+91 91234 56780',
    email: 'anjali@vanguard.co.in',
    language: 'English',
    assignedToId: 'usr-1',
    assigned_user_id: 'usr-1',
    assignedToName: 'Srinivas R',
    sourceFileName: 'Master_Enterprise_Records.xlsx',
    disposition: 'Call Back Later',
    dispositionScheduledAt: '2026-10-23 11:30 AM',
    value: '₹6,00,000',
    history: [{ date: '2026-10-22', text: 'Callback scheduled for tomorrow morning.' }]
  },
  {
    id: 'LD-105',
    clientName: 'Atresh Bg',
    contactPerson: 'Atresh Bg',
    phone: '7022463268',
    email: 'bgatreshh@gmail.com',
    language: 'English',
    assignedToId: 'usr-1',
    assigned_user_id: 'usr-1',
    assignedToName: 'Srinivas R',
    sourceFileName: 'Master_Enterprise_Records.xlsx',
    disposition: 'Paid / Converted',
    value: '₹50,000',
    clientInfo: {
      clientPrefix: 'Mr.',
      clientName: 'Atresh Bg',
      firmName: 'InvestEQ Client Portfolio',
      panNumber: 'ABCDE5678K',
      clientCategory: 'Individual',
      email: 'bgatreshh@gmail.com',
      phone1: '7022463268',
      phone2: '',
      serviceName: 'Stock Cash',
      serviceTenure: '3 months',
      grossSales: '50000',
      netSales: '42372.88',
      gst: '7627.12',
      transactionNumbers: ['TXN-7022463'],
      clientState: 'Karnataka',
      paymentDate: '2026-10-22'
    },
    history: [{ date: '2026-10-22', text: 'Client Information Page filled and approved. Ready for Leegality E-Sign.' }]
  }
];

export const isPaidOrConvertedDisposition = (name) => {
  if (!name) return false;
  const s = String(name).trim().toLowerCase();
  return s.includes('paid') || s.includes('converted');
};

const DEFAULT_SALES = [
  {
    id: 'SL-8841',
    date: '2026-10-22',
    clientName: 'Vikramaditya Rao',
    contactPerson: 'Vikramaditya Rao',
    amount: '₹75,000',
    grossSales: '75000',
    netSales: '63559.32',
    gst: '11440.68',
    employeeName: 'Srinivas R',
    submittedByUserId: 'usr-1',
    leadId: 'LD-101',
    panNumber: 'ABCDE1234F',
    serviceOpted: 'Index Options',
    serviceTenure: '6 months',
    transactionNumbers: ['TXN-8841920'],
    clientCategory: 'Individual',
    clientState: 'Karnataka',
    phone1: '+91 98451 98210',
    phone2: '',
    email: 'vikram.rao@apexcapital.in',
    mitcStatus: 'Verified',
    complianceStatus: 'Compliant',
    status: 'Verified (Ready for E-Sign)',
    stage: 'Ready for E-Sign',
    voiceCallStatus: 'Completed / Verified',
    eSignStatus: 'Ready',
    fullClientInfo: {
      clientPrefix: 'Mr.',
      clientName: 'Vikramaditya Rao',
      firmName: 'Apex Capital Hub',
      panNumber: 'ABCDE1234F',
      clientCategory: 'Individual',
      email: 'vikram.rao@apexcapital.in',
      phone1: '+91 98451 98210',
      phone2: '',
      serviceName: 'Index Options',
      serviceTenure: '6 months',
      grossSales: '75000',
      netSales: '63559.32',
      gst: '11440.68',
      transactionNumbers: ['TXN-8841920'],
      clientState: 'Karnataka',
      paymentDate: '2026-10-22'
    }
  },
  {
    id: 'SL-8842',
    date: '2026-10-22',
    clientName: 'Atresh Bg',
    contactPerson: 'Atresh Bg',
    amount: '₹50,000',
    grossSales: '50000',
    netSales: '42372.88',
    gst: '7627.12',
    employeeName: 'Srinivas R',
    submittedByUserId: 'usr-1',
    leadId: 'LD-105',
    panNumber: 'ABCDE5678K',
    serviceOpted: 'Stock Cash',
    serviceTenure: '3 months',
    transactionNumbers: ['TXN-7022463'],
    clientCategory: 'Individual',
    clientState: 'Karnataka',
    phone1: '7022463268',
    phone2: '',
    email: 'bgatreshh@gmail.com',
    mitcStatus: 'Verified',
    complianceStatus: 'Compliant',
    status: 'Verified (Ready for E-Sign)',
    stage: 'Ready for E-Sign',
    voiceCallStatus: 'Completed / Verified',
    eSignStatus: 'Ready',
    fullClientInfo: {
      clientPrefix: 'Mr.',
      clientName: 'Atresh Bg',
      firmName: 'InvestEQ Client Portfolio',
      panNumber: 'ABCDE5678K',
      clientCategory: 'Individual',
      email: 'bgatreshh@gmail.com',
      phone1: '7022463268',
      phone2: '',
      serviceName: 'Stock Cash',
      serviceTenure: '3 months',
      grossSales: '50000',
      netSales: '42372.88',
      gst: '7627.12',
      transactionNumbers: ['TXN-7022463'],
      clientState: 'Karnataka',
      paymentDate: '2026-10-22'
    }
  }
];

const DEFAULT_CUSTOM_ROLES = [
  { id: 'cr-1', roleName: 'Senior Regional Manager', level: 'Level 1 (Top)', accessScope: 'Regional' },
  { id: 'cr-2', roleName: 'Compliance Inspector', level: 'Level 2 (Mid)', accessScope: 'Global' }
];

const DEFAULT_LEAD_REQUESTS = [];

const DEFAULT_ASSIGNMENT_INSTANCES = [];

const DATA_STORAGE_VERSION = '2026_09_29_v6_ip_restriction';

if (typeof window !== 'undefined' && localStorage.getItem('crm_storage_version') !== DATA_STORAGE_VERSION) {
  localStorage.removeItem('crm_leads');
  localStorage.removeItem('crm_assignment_instances');
  localStorage.removeItem('crm_master_records');
  localStorage.removeItem('crm_sales');
  localStorage.removeItem('crm_lead_requests');
  localStorage.removeItem('crm_users');
  cacheSet('crm_storage_version', DATA_STORAGE_VERSION);
}

// Roles whose access Feature Access sets (the Super Admin always has everything); custom roles are added to these
export const PERMISSION_ROLES = ['Admin', 'Manager', 'Team Leader', 'Executive'];
export const permissionRole = (role) => (role === 'Team Lead' ? 'Team Leader' : (role || '').trim());

export const FEATURE_CATEGORIES = [
  'Core CRM & Pipeline',
  'User Directory & Team',
  'Operations & Dispositions',
  'Lead Ingestion & Reports',
  'Sales & Approvals',
  'Administration & Governance'
];

export const CRM_FEATURES = [
  // ── Core CRM & Pipeline ─────────────────────────────
  {
    id: 'dashboard',
    name: 'CRM Dashboard & Active Pipeline',
    category: 'Core CRM & Pipeline',
    description: 'Access the main CRM dashboard overview (team and lead summaries, Leads by Stage, Quick Access).',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'my-workspace',
    name: 'My Workspace (Assigned Leads)',
    category: 'Core CRM & Pipeline',
    description: 'Open My Workspace under Leads: assigned leads with the disposition shortcuts dropdown, Call Disconnect / post-call outcome, and the Lead Assignment History tab.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'lead-history',
    name: 'Lead Assignment History (Block 5)',
    category: 'Core CRM & Pipeline',
    description: 'Access the HISTORY block to search and inspect past and current lead assignments and audit timeline.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'disposition-shortcuts',
    name: 'Dynamic Disposition Shortcuts Bar',
    category: 'Core CRM & Pipeline',
    description: 'Use and configure the personal disposition shortcuts dropdown in My Workspace.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'request-leads',
    name: 'Inbound Lead Request Modal',
    category: 'Core CRM & Pipeline',
    description: 'Submit formal requests to Super Admin for batch allocation of fresh inbound leads.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },

  // ── User Directory & Team ──────────────────────────
  {
    id: 'directory',
    name: 'User Directory',
    category: 'User Directory & Team',
    description: 'Access the corporate user directory and view employee profiles and contact details.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'user-management',
    name: 'User Account Creation & Editing',
    category: 'User Directory & Team',
    description: 'Create new user profiles, edit existing user details, change passwords, and toggle active status.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'delete-user',
    name: 'Delete User Accounts & Purge',
    category: 'User Directory & Team',
    description: 'Permanently remove user accounts and initiate mandatory lead reassignment protocols.',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'employee-documents',
    name: 'Employee Documents & KYC Verification',
    category: 'User Directory & Team',
    description: 'Upload, inspect, download, and verify employee identification documents (Aadhaar, PAN, degree certificates).',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager']
  },

  // ── Operations & Dispositions ──────────────────────
  {
    id: 'dispositions',
    name: 'Dispositions & Pipeline Manager (Block 2)',
    category: 'Operations & Dispositions',
    description: 'Create, modify, reorder, and remove CRM disposition outcomes and mandatory date/time flags.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'team-monitoring',
    name: 'Team Monitoring & Performance Tracking',
    category: 'Operations & Dispositions',
    description: 'Monitor real-time agent presence, call duration metrics, conversion rates, and compliance logs.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader']
  },
  {
    id: 'team-performance',
    name: 'Team Performance Tracking',
    category: 'Operations & Dispositions',
    description: 'Calls made, leads by data set and disposition, net sales and paid clients for a day or date range: your own as an Executive, your team as a Team Leader, every team for Admins.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'attendance',
    name: 'Attendance',
    category: 'Operations & Dispositions',
    description: 'Opened from Quick Access on the CRM Dashboard. Anyone with people under them marks their attendance; a marked entry is locked and only the Super Admin can change or clear it.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'lead-reassignment',
    name: 'Lead Reassignment & Audit Protocol',
    category: 'Operations & Dispositions',
    description: 'Bulk reassign leads between representatives with disposition/date filtering and audit logs.',
    defaultForRoles: ['Super Admin', 'Admin']
  },

  // ── Lead Ingestion & Reports ───────────────────────
  {
    id: 'lead-upload',
    name: 'Lead Upload Module (Single Entry)',
    category: 'Lead Ingestion & Reports',
    description: 'Access the Lead Upload Module interface to enter individual customer records.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'lead-upload-bulk',
    name: 'Bulk File Upload & Assignment (Block 3)',
    category: 'Lead Ingestion & Reports',
    description: 'Upload CSV/Excel spreadsheets, configure column mapping, and execute automated round-robin lead allocation.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'lead-upload-reports',
    name: 'Upload Reports, Batches & Deduplication Logs',
    category: 'Lead Ingestion & Reports',
    description: 'Inspect ingestion history, download batch audit reports, and review deduplication statistics.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager']
  },
  {
    id: 'unassigned-leads',
    name: 'Unassigned Leads',
    category: 'Lead Ingestion & Reports',
    description: 'Open Unassigned Leads under Leads: every unassigned uploaded lead, file-wise, filtered by file and upload date, a page at a time (50 / 100 / 150), and assign one or many to any user picked from a searchable list narrowed by branch, manager, team, employee or executive. Checked by the server too.',
    defaultForRoles: ['Super Admin']
  },

  // ── Sales & Approvals ──────────────────────────────
  {
    id: 'sale-approvals',
    name: 'Sale Approvals & eKYC Workflow Queue',
    category: 'Sales & Approvals',
    description: 'Inspect registered sales, verify payment proof/eKYC, and execute Final Approval or Rejection.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager']
  },
  {
    id: 'esign-block',
    name: 'Dedicated E-Sign Block (Leegality SEBI Master)',
    category: 'Sales & Approvals',
    description: 'Centralized E-Sign block in the CRM filled after confirmation, storing executed agreements with authorized digital signatures and password-protected vault.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'paid-block',
    name: 'Paid Block (Service Tenure Tracking)',
    category: 'Sales & Approvals',
    description: 'Clients who completed e-KYC & E-Sign, grouped by service name and tenure, with service expiry tracking.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },
  {
    id: 'send-welcome-kit',
    name: 'Send Welcome Kit',
    category: 'Sales & Approvals',
    description: 'Pick a client and email them every Welcome Kit file plus, once they have e-signed, the signed Leegality agreement and e-KYC documents. The files and sender are set in Settings > Email Block. Checked by the server too (backend/email_kit.py).',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'extended-service',
    name: 'Extended Service Block',
    category: 'Sales & Approvals',
    description: 'Enter a Net Value Limit to list every client whose paid Net Value over the last 12 months crossed it (with their e-Sign date), then assign a service from the Service Master: the service goes live in Paid / Telegram and its invoice is generated and emailed automatically. Checked by the server too (backend/extended_service.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'kra-block',
    name: 'KRA Block (CVL KRA)',
    category: 'Sales & Approvals',
    description: "Clients from the Client Information page by PAN: Trigger KRA fetches the client's KYC from CVL KRA and saves the KRA file on the server to download. Users see only their own team's clients; Admins see all.",
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'client-master',
    name: 'Client MASTER',
    category: 'Sales & Approvals',
    description: 'Find any client by PAN or mobile number: their Client Information Page details, Leegality signing date, invoices (download) and grievance files (up to 10 uploads per day, rename, date filter). Checked by the server too (backend/client_master.py).',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'invoice-block',
    name: 'Invoice Block',
    category: 'Sales & Approvals',
    description: 'Tax invoices for every client who has e-signed: paid vs the Service Master Value (Invoice 1 / Invoice 2 with the balance), Generate Invoice (PDF, numbered per branch per month), and Invoice Controls for GST rates, Notes and Terms. Checked by the server too (backend/invoice_block.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'running-account',
    name: 'Running Account Statement',
    category: 'Sales & Approvals',
    description: 'Monthly Credits (client payments, absent / half-day deductions), Debits (advances, expenses, salary paid) and manual entries with a running Net Balance from ₹0; Excel and PDF export. Checked by the server too (backend/running_account.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'salary-block',
    name: 'Salary Block',
    category: 'Sales & Approvals',
    description: 'Monthly payroll for Commission, Salary and Salary plus Incentive employees: net sales, attendance, incentives, deductions and net pay. Checked by the server too (backend/salary.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'payslip-block',
    name: 'Pay Slip',
    category: 'Sales & Approvals',
    description: "Pick any employee (all branches) and a month: their payslip with User Directory details (Aadhaar masked) and the Salary Block's earnings, deductions and net pay, downloadable as a PDF. Checked by the server too (backend/payslip.py).",
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'audit-reports',
    name: 'Audit Report Blocks',
    category: 'Sales & Approvals',
    description: 'Half-yearly Client and Fee Details report (clients at start, acquired, expired, at end, maximum active, RAASB deposit, fees collected), editable and downloadable in Excel / PDF. Checked by the server too (backend/audit_report.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'ra-periodic-report',
    name: 'RA Periodic Report Block',
    category: 'Sales & Approvals',
    description: 'SEBI RA half-yearly periodic report in 11 sub-blocks (General Details, Complaints, Clients And Fees, Branch Address, Website, Social Media, Bank Details, Directors & Partners, Shareholding, NISM Certification, UPI Handle): CRM values filled in, the rest typed, saved per half and exported to Excel. Checked by the server too (backend/ra_periodic_report.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'annexure-a-saas',
    name: 'Annexure A for SaaS Reporting',
    category: 'Sales & Approvals',
    description: 'Manual input sheet in the Annexure A format (IA/RA enlistment number and name, SaaS / hosted services used, type, criticality, hosting location, comments, sign-off and c.c.); nothing is fetched automatically. Download as Word, PDF or Excel. Checked by the server too (backend/annexure_a_saas.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'surveillance-reports',
    name: 'Surveillance Reports',
    category: 'Administration & Governance',
    description: 'Compliance sub-block: every client who has completed payment, filtered by e-Sign completion date, with Yes / No for MITC, KRA, Welcome Kit, Service Enable and Service Disable; Excel download. Checked by the server too (backend/surveillance_report.py).',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'ra-compliance',
    name: 'RA Monthly Compliance Tracker',
    category: 'Administration & Governance',
    description: 'SEBI Research Analyst monthly compliance checklist: Dashboard plus 17 input sheets (social media, recommendations, research reports, client register, MITC, KYC, SCORES, ODR, website, UPI, communications, advertisements, policies, complaint data, invoices, client documents), kept per month with Excel download. Checked by the server too (backend/ra_compliance.py).',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'telegram-control',
    name: 'Telegram Control Block',
    category: 'Sales & Approvals',
    description: 'Which trading segments each Paid client gets calls for (one bot per segment), the Demo Clients and the Trade Call Broadcasts log.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'telegram-segments',
    parentId: 'telegram-control',
    name: 'Telegram Control › Client Segments',
    category: 'Sales & Approvals',
    description: 'Tick NSE DERIVATIVES, MCX DERIVATIVES, BSE DERIVATIVES and NSE BSE EQUITY per Paid client (with Select All per segment and for all four). Each bot sends its calls only to the clients ticked for its segment.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'telegram-demo-clients',
    parentId: 'telegram-control',
    name: 'Telegram Control › Demo Clients',
    category: 'Sales & Approvals',
    description: 'Leads with the Give Demo Call disposition; every Bot 4 call also reaches them by SMS.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'telegram-trade-broadcasts',
    parentId: 'telegram-control',
    name: 'Telegram Control › Trade Call Broadcasts',
    category: 'Sales & Approvals',
    description: 'Bot status, verified senders, the SMS test and the log of every call sent.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'register-sale',
    name: 'Register New Customer Sale',
    category: 'Sales & Approvals',
    description: 'Register customer sales transactions, attach payment proof and initiate approval workflow.',
    defaultForRoles: ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Executive']
  },

  // ── Administration & Governance ───────────────────
  {
    id: 'lead-summary',
    name: 'Lead Summary & Super Admin Operations (Block 4)',
    category: 'Administration & Governance',
    description: 'Access top-level analytics, corporate lead allocation, and fulfillment of rep inbound lead requests.',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'research-reports',
    name: 'Research Reports',
    category: 'Sales & Approvals',
    description: 'The 3-page research report created for every trade call posted in the Telegram bots, the daily Upstox login, and Retry for held reports.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'research-recommendations',
    name: 'Records for Research Recommendations',
    category: 'Administration & Governance',
    description: 'The register of research recommendations made during the year (Sr. No, Date, Nature, Products/ Securities, Strike/Trigger Price, Period, Call/Put/Hold, Buy Rate, Sell Rate, Rationale maintained). Add, edit, delete and export to Excel. Checked by the server too (backend/sync.py).',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'service-master',
    name: 'Service Master',
    category: 'Administration & Governance',
    description: 'Every service offered with its Value (price). These are the only Service Names on the Client Information Page. Only a Super Admin can add, edit or delete them.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'company-profile',
    name: 'Company Profile',
    category: 'Administration & Governance',
    description: 'View the company name, SEBI registration number, contact, email, website and bank accounts. Only a Super Admin can edit them.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'branch-profiles',
    name: 'Branch Profiles',
    category: 'Administration & Governance',
    description: 'View the branches (name, address, managers, phone) users are assigned to. Only a Super Admin can add, edit or delete them.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'email-block',
    name: 'Email Block (Sender Email ID & Welcome Kit Files)',
    category: 'Administration & Governance',
    description: 'The Sender Email ID, up to 19 Welcome Kit files, the Service Expiry email, failed deliveries and the consolidated Email Delivery Report (Excel). Only a Super Admin can change the sender or the files. Sending a kit is the separate "Send Welcome Kit" block.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'system-settings',
    name: 'System Settings & UI Customization',
    category: 'Administration & Governance',
    description: 'Configure corporate themes, accent colors, document types, and custom profile fields.',
    defaultForRoles: ['Super Admin', 'Admin']
  },
  {
    id: 'custom-roles',
    name: 'Custom Roles Builder (Annexure-I)',
    category: 'Administration & Governance',
    description: 'Design and deploy multi-tiered organizational custom roles and hierarchical scopes.',
    defaultForRoles: ['Super Admin']
  },
  {
    id: 'feature-access',
    name: 'Feature Access & Permissions Control (Master Block)',
    category: 'Administration & Governance',
    description: 'Super Admin master control to grant or revoke individual CRM capabilities for specific users.',
    defaultForRoles: ['Super Admin']
  }
];

const CRMContext = createContext();

// Status of a sale posted to the Telegram review group and not yet approved there (backend/sale_review.py)
export const TELEGRAM_REVIEW_STATUS = 'Awaiting Telegram Approval';

export const CRMProvider = ({ children }) => {
  const [authToken, setAuthToken] = useState(localStorage.getItem('crm_token') || '');
  // Audit Logs: only the server knows who may see them (the dev-super-admin; everyone else gets 404)
  const [auditLogsAccess, setAuditLogsAccess] = useState(null);   // null while asking
  useEffect(() => { installAuditHooks(); }, []);
  useEffect(() => {
    if (!authToken || !isBackendEnabled()) { setAuditLogsAccess(false); return undefined; }
    setAuditLogsAccess(null);
    let live = true;
    fetch(`${API_BASE_URL}/audit-logs/access`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then(res => { if (live) setAuditLogsAccess(res.ok); })
      .catch(() => { if (live) setAuditLogsAccess(false); });
    return () => { live = false; };
  }, [authToken]);
  const [currentUser, setCurrentUser] = useState(() => {
    const savedToken = localStorage.getItem('crm_token');
    const saved = localStorage.getItem('crm_user');
    if (savedToken && saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && parsed.id) return parsed;
      } catch (e) {}
    }
    return savedToken ? DEFAULT_USERS[0] : null;
  });
  const [simulatedRole, setSimulatedRoleState] = useState(() => {
    const savedSimRole = localStorage.getItem('crm_simulated_role');
    if (savedSimRole) return savedSimRole;
    return currentUser?.role || 'Super Admin';
  });
  const [loginError, setLoginError] = useState('');
  const [authUser, setAuthUser] = useState(null);

  const [users, setUsers] = useState(() => {
    const saved = localStorage.getItem('crm_users');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map(u => ({
            ...u,
            password: u.password || (
              u.role === 'Super Admin' ? 'superadmin123' :
              u.role === 'Admin' ? 'admin123' :
              u.role === 'Manager' ? 'manager123' :
              u.role === 'Team Leader' ? 'tl123' :
              u.role === 'Executive' ? 'executive123' : '123456'
            )
          }));
        }
      } catch (e) {}
    }
    return DEFAULT_USERS;
  });

  const [documentTypes, setDocumentTypes] = useState(() => {
    const saved = localStorage.getItem('crm_document_types');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (e) {}
    }
    return DEFAULT_DOCUMENT_TYPES;
  });

  useEffect(() => {
    cacheLater('crm_users', users);
  }, [users]);

  useEffect(() => {
    cacheSet('crm_document_types', JSON.stringify(documentTypes));
  }, [documentTypes]);

  const [userCustomFields, setUserCustomFields] = useState(() => {
    const saved = localStorage.getItem('crm_user_custom_fields');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    return DEFAULT_USER_CUSTOM_FIELDS;
  });

  useEffect(() => {
    cacheSet('crm_user_custom_fields', JSON.stringify(userCustomFields));
  }, [userCustomFields]);

  const [customRoles, setCustomRoles] = useState(() => {
    const saved = localStorage.getItem('crm_custom_roles');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (e) {}
    }
    return DEFAULT_CUSTOM_ROLES;
  });

  useEffect(() => {
    cacheSet('crm_custom_roles', JSON.stringify(customRoles));
  }, [customRoles]);

  // User_Shortcut_Settings relational mapping table: [{ userId, dispositionId, isEnabled }]
  const [userShortcutSettings, setUserShortcutSettings] = useState(() => {
    const saved = localStorage.getItem('crm_user_shortcut_settings');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    return [];
  });

  useEffect(() => {
    cacheSet('crm_user_shortcut_settings', JSON.stringify(userShortcutSettings));
  }, [userShortcutSettings]);

  // ── Feature Access & Permissions Management ─────────────────────────────
  // Permissions are set per ROLE (backend/auth.py, collection "rolePermissions"): {role: {featureId: bool}}.
  // A switch applies to every user of that role; features without one keep the role's default.
  const [rolePermissions, setRolePermissions] = useState(() => {
    try { localStorage.removeItem('crm_user_permissions'); } catch (e) { /* the old per-user switches are gone */ }
    const saved = localStorage.getItem('crm_role_permissions');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (e) {}
    }
    return {};
  });

  useEffect(() => {
    cacheSet('crm_role_permissions', JSON.stringify(rolePermissions));
  }, [rolePermissions]);

  // ─── Leegality API Integration Config ──────────────────────────────────────
  const [leegalityConfig, setLeegalityConfigState] = useState(() => getLeegalityConfig());

  const updateLeegalityConfig = (newConfig) => {
    const updated = saveLeegalityConfig(newConfig);
    setLeegalityConfigState(updated);
  };

  /** Whether a role has a feature: the Super Admin's switch for that role, else the role's default. */
  const roleHasPermission = (role, featureId) => {
    const r = permissionRole(role);
    if (r === 'Super Admin') return true;
    const explicit = rolePermissions?.[r]?.[featureId];
    if (typeof explicit === 'boolean') return explicit;
    const feature = CRM_FEATURES.find(f => f.id === featureId);
    return !!feature?.defaultForRoles?.includes(r);
  };

  /** Whether a user (by default the signed-in one) has a feature: always decided by THAT user's role. */
  const hasPermission = (featureId, targetUserId = null) => {
    if (featureId === 'audit-logs') return auditLogsAccess && (!targetUserId || targetUserId === currentUser?.id);
    const self = !targetUserId || targetUserId === currentUser?.id;
    if (self) {
      if (currentUser?.role === 'Super Admin') return true;
      return roleHasPermission(currentUser?.role || simulatedRole, featureId);
    }
    const target = (users || []).find(u => u.id === targetUserId);
    return roleHasPermission(target?.role || 'Executive', featureId);
  };

  const updateRolePermission = (role, featureId, isEnabled) => {
    const r = permissionRole(role);
    if (!r || r === 'Super Admin') return;
    setRolePermissions(prev => ({ ...prev, [r]: { ...(prev[r] || {}), [featureId]: !!isEnabled } }));
  };

  const setRoleFeatures = (role, permsMap) => {
    const r = permissionRole(role);
    if (!r || r === 'Super Admin') return;
    setRolePermissions(prev => ({ ...prev, [r]: { ...(prev[r] || {}), ...permsMap } }));
  };

  const grantAllRolePermissions = (role) => setRoleFeatures(role, Object.fromEntries(CRM_FEATURES.map(f => [f.id, true])));

  const revokeOptionalRolePermissions = (role) =>
    setRoleFeatures(role, Object.fromEntries(CRM_FEATURES.map(f => [f.id, f.id === 'dashboard'])));  // only the basic dashboard

  const resetRolePermissions = (role) => {
    const r = permissionRole(role);
    setRolePermissions(prev => {
      const copy = { ...prev };
      delete copy[r];
      return copy;
    });
  };

  const getRolePermissionCount = (role) => ({
    enabled: CRM_FEATURES.filter(f => roleHasPermission(role, f.id)).length,
    total: CRM_FEATURES.length
  });

  const canSwitchProfiles = () => !isBackendAuthoritative() || authUser?.role === 'Super Admin';

  const setSimulatedRole = (newRole, targetUserId = null) => {
    if (!canSwitchProfiles()) return;
    setSimulatedRoleState(newRole);
    cacheSet('crm_simulated_role', newRole);
    let matchedUser = null;
    if (targetUserId) {
      matchedUser = (users || []).find(u => u.id === targetUserId) || DEFAULT_USERS.find(u => u.id === targetUserId);
    }
    if (!matchedUser) {
      if (currentUser?.role === newRole) {
        matchedUser = currentUser;
      } else {
        // Find active users matching newRole
        const roleUsers = (users || []).filter(u => u.role === newRole && u.status === 'Active');
        if (roleUsers.length > 0) {
          // If any user of this role has leads assigned, prioritize them so user sees their leads
          const userWithLeads = roleUsers.find(u => 
            (leads || []).some(l => !l.isUnassigned && (l.assignedToId === u.id || l.assigned_user_id === u.id || (l.assignedToName && l.assignedToName.trim().toLowerCase() === (u.name || '').trim().toLowerCase())))
          );
          matchedUser = userWithLeads || roleUsers[0];
        } else {
          matchedUser = DEFAULT_USERS.find(u => u.role === newRole);
        }
      }
    }
    if (matchedUser) {
      setCurrentUser(matchedUser);
      cacheSet('crm_user', JSON.stringify(matchedUser));
    }
  };

  const switchUser = (userId) => {
    if (!canSwitchProfiles()) return;
    const targetUser = (users || []).find(u => u.id === userId) || DEFAULT_USERS.find(u => u.id === userId);
    if (targetUser) {
      setCurrentUser(targetUser);
      setSimulatedRoleState(targetUser.role || 'Executive');
      cacheSet('crm_user', JSON.stringify(targetUser));
      cacheSet('crm_simulated_role', targetUser.role || 'Executive');
    }
  };

  const isShortcutEnabled = (userId, dispositionId) => {
    const effectiveUserId = userId || currentUser?.id || 'usr-1';
    const entry = userShortcutSettings.find(s => s.userId === effectiveUserId && s.dispositionId === dispositionId);
    return entry ? entry.isEnabled : true;
  };

  const setUserShortcut = (userId, dispositionId, isEnabled) => {
    const effectiveUserId = userId || currentUser?.id || 'usr-1';
    setUserShortcutSettings(prev => {
      const idx = prev.findIndex(s => s.userId === effectiveUserId && s.dispositionId === dispositionId);
      if (idx >= 0) {
        const updated = [...prev];
        updated[idx] = { ...updated[idx], isEnabled };
        return updated;
      }
      return [...prev, { userId: effectiveUserId, dispositionId, isEnabled }];
    });
  };

  const toggleUserShortcut = (userId, dispositionId) => {
    const effectiveUserId = userId || currentUser?.id || 'usr-1';
    const current = isShortcutEnabled(effectiveUserId, dispositionId);
    setUserShortcut(effectiveUserId, dispositionId, !current);
  };

  const [leads, setLeads] = useState(() => {
    const saved = localStorage.getItem('crm_leads');
    const lastUpload = localStorage.getItem('crm_last_bulk_upload_filename') || 'Sample_Bulk_Leads.csv';
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.map(l => {
            const src = l.sourceFileName || l.sourceFile || l.batchName || lastUpload;
            return {
              ...l,
              sourceFileName: src,
              sourceFile: src,
              batchName: src
            };
          });
        }
      } catch (e) {}
    }
    return DEFAULT_LEADS;
  });

  useEffect(() => {
    // Browser storage holds ~5-10 MB: a Super Admin's full lead list (tens of MB) never fits, and turning it into
    // text after every change froze the page for seconds. Small lists (an Executive's own leads) are still cached
    // for a quick start; big ones come from the server, which is the real copy anyway.
    if (isBackendAuthoritative() && leads.length > LEADS_CACHE_MAX) {
      pendingCache.delete('crm_leads');
      if (!leadsCacheCleared) { leadsCacheCleared = true; try { localStorage.removeItem('crm_leads'); } catch { /* cache only */ } }
      return;
    }
    cacheLater('crm_leads', leads);
  }, [leads]);

  const [sales, setSales] = useState(() => {
    const saved = localStorage.getItem('crm_sales');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          const missingDefaults = DEFAULT_SALES.filter(ds => !parsed.some(ps => ps.id === ds.id));
          return [...parsed, ...missingDefaults];
        }
      } catch (e) {}
    }
    return DEFAULT_SALES;
  });

  useEffect(() => {
    cacheLater('crm_sales', sales);
  }, [sales]);

  const [dispositions, setDispositions] = useState(DEFAULT_DISPOSITIONS);

  const [leadRequests, setLeadRequests] = useState(() => {
    const saved = localStorage.getItem('crm_lead_requests');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    return DEFAULT_LEAD_REQUESTS;
  });

  useEffect(() => {
    cacheLater('crm_lead_requests', leadRequests);
  }, [leadRequests]);

  const [assignmentInstances, setAssignmentInstances] = useState(() => {
    const saved = localStorage.getItem('crm_assignment_instances');
    const lastUpload = localStorage.getItem('crm_last_bulk_upload_filename') || 'Sample_Bulk_Leads.csv';
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) {
          return parsed.map(inst => {
            const resolvedSource = inst.sourceFileName || inst.sourceFile || inst.batchName || lastUpload;
            return {
              ...inst,
              sourceFileName: resolvedSource,
              sourceFile: resolvedSource,
              batchName: resolvedSource,
              fileName: resolvedSource
            };
          });
        }
      } catch (e) {}
    }
    return DEFAULT_ASSIGNMENT_INSTANCES;
  });

  useEffect(() => {
    cacheLater('crm_assignment_instances', assignmentInstances);
  }, [assignmentInstances]);

  // Hosted: Master Data lives on the server only (57,000+ records, growing with every upload); read a page at a
  // time through fetchMasterRecords. The local list is for the backend-less demo mode.
  const [masterRecords, setMasterRecords] = useState(() => {
    if (isBackendAuthoritative()) {
      try { localStorage.removeItem('crm_master_records'); } catch (e) {}
      return [];
    }
    const saved = localStorage.getItem('crm_master_records');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed.map(m => (m && m.id ? m : { ...m, id: uniqueId('mr') }));
      } catch (e) {}
    }
    return [];
  });

  useEffect(() => {
    if (!isBackendAuthoritative()) cacheLater('crm_master_records', masterRecords);
  }, [masterRecords]);

  // ─── Services Master (Super Admin Managed) ──────────────────────────────
  const [services, setServices] = useState(() => {
    const saved = localStorage.getItem('crm_services');
    if (saved && localStorage.getItem('crm_services_version') === SERVICES_VERSION) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (e) {}
    }
    return DEFAULT_SERVICES;
  });

  useEffect(() => {
    cacheSet('crm_services', JSON.stringify(services));
    cacheSet('crm_services_version', SERVICES_VERSION);
  }, [services]);

  // ─── Voice Agent Settings ────────────────────────────────────────────────
  const [voiceAgentSettings, setVoiceAgentSettings] = useState(() => {
    const saved = localStorage.getItem('crm_voice_agent_settings');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (e) {}
    }
    return DEFAULT_VOICE_AGENT_SETTINGS;
  });

  useEffect(() => {
    cacheSet('crm_voice_agent_settings', JSON.stringify(voiceAgentSettings));
  }, [voiceAgentSettings]);

  // ─── Company Profile ─────────────────────────────────────────────────────
  const [companyProfile, setCompanyProfile] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('crm_company_profile') || 'null');
      if (parsed && typeof parsed === 'object') return { ...DEFAULT_COMPANY_PROFILE, ...parsed };
    } catch (e) {}
    return DEFAULT_COMPANY_PROFILE;
  });

  useEffect(() => {
    cacheSet('crm_company_profile', JSON.stringify(companyProfile));
  }, [companyProfile]);

  // ─── Login Disclaimer (Super Admin managed; shown after every sign-in) ─────
  const [loginDisclaimer, setLoginDisclaimer] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('crm_login_disclaimer') || 'null');
      if (parsed && typeof parsed === 'object') return { ...DEFAULT_LOGIN_DISCLAIMER, ...parsed };
    } catch (e) {}
    return DEFAULT_LOGIN_DISCLAIMER;
  });
  const [disclaimerAck, setDisclaimerAck] = useState(() => {
    try { return localStorage.getItem(DISCLAIMER_ACK_KEY) || ''; } catch (e) { return ''; }
  });

  useEffect(() => {
    cacheSet('crm_login_disclaimer', JSON.stringify(loginDisclaimer));
  }, [loginDisclaimer]);

  // ─── Branch Profiles (Super Admin managed; users are assigned by branchId) ─
  const [branches, setBranches] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('crm_branches') || 'null');
      if (Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return [];
  });

  useEffect(() => {
    cacheSet('crm_branches', JSON.stringify(branches));
  }, [branches]);

  // ─── Records for Research Recommendations (Admins and the Super Admin) ───────
  const [researchRecommendations, setResearchRecommendations] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('crm_research_recommendations') || 'null');
      if (Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return [];
  });

  useEffect(() => {
    cacheSet('crm_research_recommendations', JSON.stringify(researchRecommendations));
  }, [researchRecommendations]);

  // ─── Company Assets Provided (Super Admin managed list, max 10; users keep asset ids) ─
  const [companyAssets, setCompanyAssets] = useState(() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('crm_company_assets') || 'null');
      if (Array.isArray(parsed)) return parsed;
    } catch (e) {}
    return [];
  });

  useEffect(() => {
    cacheSet('crm_company_assets', JSON.stringify(companyAssets));
  }, [companyAssets]);

  // ─── Financial Controls & Limits (Super Admin Password Protected) ────────
  const [financialSettings, setFinancialSettings] = useState(() => {
    const saved = localStorage.getItem('crm_financial_settings');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (e) {}
    }
    return DEFAULT_FINANCIAL_SETTINGS;
  });

  useEffect(() => {
    cacheSet('crm_financial_settings', JSON.stringify(financialSettings));
  }, [financialSettings]);

  // ─── Persistent System Notifications (Notification Bar) ─────────────────
  const [notifications, setNotifications] = useState(() => {
    const saved = localStorage.getItem('crm_notifications');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    return DEFAULT_NOTIFICATIONS;
  });

  useEffect(() => {
    cacheLater('crm_notifications', notifications);
  }, [notifications]);


  // ─── Dedicated E-Sign Block Records (Filled After Confirmation) ──────────
  const [eSignRecords, setESignRecords] = useState(() => {
    const saved = localStorage.getItem('crm_esign_records');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    return [];
  });

  useEffect(() => {
    cacheLater('crm_esign_records', eSignRecords);
  }, [eSignRecords]);

  // ─── Paid Block: clients who completed e-KYC & E-Sign, tracked by service tenure ──
  const [paidClients, setPaidClients] = useState(() => {
    const saved = localStorage.getItem('crm_paid_clients');
    if (saved) {
      try {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      } catch (e) {}
    }
    // First load: clients who e-signed before the Paid block existed come from the E-Sign registry
    try {
      const records = JSON.parse(localStorage.getItem('crm_esign_records') || '[]');
      const sales = JSON.parse(localStorage.getItem('crm_sales') || '[]');
      return (Array.isArray(records) ? records : [])
        .filter(r => r.verifiedByLeegality)
        .map(r => {
          const sale = (Array.isArray(sales) ? sales : []).find(s => s.id === r.saleId) || { id: r.saleId, leadId: r.leadId };
          return buildPaidClient({ sale, clientInfo: sale.fullClientInfo || sale.clientInfo || {}, eSignRecord: r, signedAt: r.confirmedAt });
        });
    } catch (e) {
      return [];
    }
  });

  useEffect(() => {
    cacheLater('crm_paid_clients', paidClients);
  }, [paidClients]);

  // ─── Team Performance Tracking ─────────────────────────────────────────────
  // callStats: one record per user per day ({userId}:{YYYY-MM-DD}) counting the call outcomes they saved.
  // attendance: one record per user per day, marked by someone they report to.
  const readCachedList = (key) => {
    try {
      const parsed = JSON.parse(localStorage.getItem(key) || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      return [];
    }
  };
  const [callStats, setCallStats] = useState(() => readCachedList('crm_call_stats'));
  const [attendance, setAttendance] = useState(() => readCachedList('crm_attendance'));

  useEffect(() => {
    cacheLater('crm_call_stats', callStats);
  }, [callStats]);

  useEffect(() => {
    cacheLater('crm_attendance', attendance);
  }, [attendance]);

  // ─── Shared data ↔ server (hosted deployments) ─────────────────────────────
  // Hosted deployments share leads, sales, etc. through /api/sync, so changes are made to local
  // state and synced; the older per-action endpoints are for local development.
  const serverSyncActive = isBackendAuthoritative() && !!authToken;
  const syncRole = authUser?.role;
  const isSyncSuperAdmin = syncRole === 'Super Admin';
  const isSyncAdmin = isSyncSuperAdmin || syncRole === 'Admin';
  const hadLocal = (key) => LOCAL_KEYS_AT_START.has(key);
  const idsOf = (list) => new Set(list.map(i => i.id));
  const syncControlRef = useRef(null);
  const { loaded: serverDataLoaded, problem: syncProblem } = useServerSync({
    // The unassigned pool (100,000+ leads after a bulk upload) stays on the server: see leadPool below
    leads: { value: leads, setValue: setLeads, kind: 'list', canWrite: true, importLocal: hadLocal('crm_leads'), defaultIds: idsOf(DEFAULT_LEADS), skipPool: true },
    sales: { value: sales, setValue: setSales, kind: 'list', canWrite: true, importLocal: hadLocal('crm_sales'), defaultIds: idsOf(DEFAULT_SALES) },
    assignmentInstances: { value: assignmentInstances, setValue: setAssignmentInstances, kind: 'list', canWrite: true, importLocal: hadLocal('crm_assignment_instances') },
    leadRequests: { value: leadRequests, setValue: setLeadRequests, kind: 'list', canWrite: true, importLocal: hadLocal('crm_lead_requests') },
    notifications: { value: notifications, setValue: setNotifications, kind: 'list', canWrite: true, importLocal: false, defaultIds: idsOf(DEFAULT_NOTIFICATIONS) },
    userShortcutSettings: { value: userShortcutSettings, setValue: setUserShortcutSettings, kind: 'list', canWrite: true,
      key: s => `${s.userId}:${s.dispositionId}`, importLocal: hadLocal('crm_user_shortcut_settings') },
    eSignRecords: { value: eSignRecords, setValue: setESignRecords, kind: 'list', canWrite: isSyncAdmin, importLocal: hadLocal('crm_esign_records') },
    paidClients: { value: paidClients, setValue: setPaidClients, kind: 'list', canWrite: isSyncAdmin, importLocal: true },
    services: { value: services, setValue: setServices, kind: 'list', canWrite: isSyncSuperAdmin, keepWhenServerEmpty: true },
    userCustomFields: { value: userCustomFields, setValue: setUserCustomFields, kind: 'list', canWrite: isSyncSuperAdmin, keepWhenServerEmpty: true },
    rolePermissions: { value: rolePermissions, setValue: setRolePermissions, kind: 'map', canWrite: isSyncSuperAdmin },
    financialSettings: { value: financialSettings, setValue: setFinancialSettings, kind: 'map', canWrite: isSyncSuperAdmin,
      keepWhenServerEmpty: true, defaults: DEFAULT_FINANCIAL_SETTINGS },
    voiceAgentSettings: { value: voiceAgentSettings, setValue: setVoiceAgentSettings, kind: 'map', canWrite: isSyncSuperAdmin,
      keepWhenServerEmpty: true, defaults: DEFAULT_VOICE_AGENT_SETTINGS },
    companyProfile: { value: companyProfile, setValue: setCompanyProfile, kind: 'map', canWrite: isSyncSuperAdmin,
      keepWhenServerEmpty: true, defaults: DEFAULT_COMPANY_PROFILE },
    loginDisclaimer: { value: loginDisclaimer, setValue: setLoginDisclaimer, kind: 'map', canWrite: isSyncSuperAdmin,
      keepWhenServerEmpty: true, defaults: DEFAULT_LOGIN_DISCLAIMER },
    branches: { value: branches, setValue: setBranches, kind: 'list', canWrite: isSyncSuperAdmin, importLocal: hadLocal('crm_branches') },
    callStats: { value: callStats, setValue: setCallStats, kind: 'list', canWrite: true, importLocal: false },
    attendance: { value: attendance, setValue: setAttendance, kind: 'list', canWrite: true, importLocal: false },
    companyAssets: { value: companyAssets, setValue: setCompanyAssets, kind: 'list', canWrite: isSyncSuperAdmin, importLocal: hadLocal('crm_company_assets') },
    researchRecommendations: { value: researchRecommendations, setValue: setResearchRecommendations, kind: 'list', canWrite: isSyncAdmin,
      importLocal: hadLocal('crm_research_recommendations') },
  }, {
    enabled: serverSyncActive && !!authUser,
    token: authToken,
    // Keys this browser's copy of the data: a role change means a different view, so a fresh download
    userId: authUser?.id ? `${authUser.id}:${syncRole || ''}` : null,
    isSuperAdmin: isSyncSuperAdmin,
    controlRef: syncControlRef,
  });

  // ─── Login Disclaimer gate ─────────────────────────────────────────────────
  // Hosted: wait for the server's copy of the disclaimer (a new browser only has the default text),
  // unless the server cannot be reached for a while.
  const [disclaimerWaitOver, setDisclaimerWaitOver] = useState(false);
  useEffect(() => {
    setDisclaimerWaitOver(false);
    if (!authToken) return undefined;
    const timer = setTimeout(() => setDisclaimerWaitOver(true), DISCLAIMER_SYNC_WAIT_MS);
    return () => clearTimeout(timer);
  }, [authToken]);
  const loginDisclaimerReady = !serverSyncActive || serverDataLoaded || disclaimerWaitOver;
  const disclaimerKey = fingerprint(`${authToken}|${loginDisclaimer.title || ''}|${loginDisclaimer.message || ''}`);
  const disclaimerAccepted = !!authToken && disclaimerAck === disclaimerKey;
  // Shown while signed in until accepted; while the latest text is still loading after a new sign-in
  // it is shown too (with its button disabled), so the app never opens before the disclaimer appears.
  const loginDisclaimerPending = !!authToken && !!currentUser && !disclaimerAccepted &&
    (loginDisclaimer.enabled !== false || !loginDisclaimerReady);

  const acknowledgeLoginDisclaimer = () => {
    if (!loginDisclaimerReady) return;
    setDisclaimerAck(disclaimerKey);
    cacheSet(DISCLAIMER_ACK_KEY, disclaimerKey);
  };

  const updateLoginDisclaimer = (updated) => {
    setLoginDisclaimer(prev => ({ ...prev, ...updated }));
  };

  // Theme & UX settings
  const [themeMode, setThemeMode] = useState('dark');
  const [accentColor, setAccentColor] = useState('purple');

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', themeMode);
    document.documentElement.setAttribute('data-accent', accentColor);
    if (themeMode === 'dark') {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  }, [themeMode, accentColor]);

  // Auth Header helper
  const authHeaders = () => ({
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${authToken}`
  });

  // Telegram review group: when the server has the bot configured, "Send to Review" goes to the
  // group first and only an Approve there moves the sale into the Sale Approval queue.
  const [telegramSaleReview, setTelegramSaleReview] = useState({ enabled: false });
  const fetchTelegramSaleReview = async () => {
    if (!serverSyncActive) return { enabled: false };
    try {
      const res = await fetch(`${API_BASE_URL}/sale-review/status`, { headers: authHeaders() });
      if (!res.ok) return telegramSaleReview;
      const data = await res.json();
      setTelegramSaleReview(data);
      return data;
    } catch (err) {
      return telegramSaleReview;
    }
  };
  useEffect(() => {
    fetchTelegramSaleReview();
  }, [serverSyncActive, authToken]);

  // Fetch initial data when authenticated (with graceful fallback to default state)
  const refreshData = async () => {
    const isLocalhost = isBackendEnabled();
    if (!authToken || !isLocalhost) return;
    try {
      const skipped = Promise.resolve({ ok: false });
      const [uRes, lRes, sRes, dRes, rRes, dtRes] = await Promise.all([
        fetch(`${API_BASE_URL}/users`, { headers: authHeaders() }),
        serverSyncActive ? skipped : fetch(`${API_BASE_URL}/leads`, { headers: authHeaders() }),
        serverSyncActive ? skipped : fetch(`${API_BASE_URL}/sales`, { headers: authHeaders() }),
        fetch(`${API_BASE_URL}/dispositions`, { headers: authHeaders() }),
        fetch(`${API_BASE_URL}/custom-roles`, { headers: authHeaders() }),
        fetch(`${API_BASE_URL}/document-types`, { headers: authHeaders() })
      ]);

      if (uRes.ok) {
        const data = await uRes.json();
        if (Array.isArray(data) && data.length > 0) setUsers(data);
      }
      if (lRes.ok) {
        const data = await lRes.json();
        // Never wipe out rich localStorage leads with empty array from cold backend
        if (Array.isArray(data) && data.length > 0) setLeads(data);
      }
      if (sRes.ok) {
        const data = await sRes.json();
        if (Array.isArray(data) && data.length > 0) setSales(data);
      }
      if (dRes.ok) {
        const data = await dRes.json();
        if (Array.isArray(data) && data.length > 0) setDispositions(data);
      }
      if (rRes.ok) {
        const data = await rRes.json();
        if (Array.isArray(data) && data.length > 0) setCustomRoles(data);
      }
      if (dtRes.ok) {
        const data = await dtRes.json();
        if (Array.isArray(data) && data.length > 0) setDocumentTypes(data);
      }
    } catch (err) {
      console.log('Operating in standalone interactive mode (FastAPI backend offline).');
    }
  };

  useEffect(() => {
    if (!authToken || !isBackendAuthoritative()) {
      setAuthUser(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(`${API_BASE_URL}/auth/me`, { headers: authHeaders() });
        if (cancelled) return;
        if (!res.ok) {
          const detail = res.status === 401 ? await res.json().then(b => b?.detail || '').catch(() => '') : '';
          // Server restarting (5xx) is no reason to delete the copy either; IP Guard, a revoked session or a
          // disabled account is
          if (detail === SESSION_EXPIRED || res.status >= 500) endSession(); else handleLogout();
          if (/IP address/i.test(detail)) setLoginError(detail);   // IP Guard: tell the user why
          return;
        }
        const me = await res.json();
        setAuthUser(me);
        // Admins work with the shared signatory signatures; refresh this browser's cached copy
        if (me.role === 'Super Admin' || me.role === 'Admin') pullSignaturesFromServer();
        // Anything other than a Super Admin "view as" session is pinned to the server identity.
        const stored = JSON.parse(localStorage.getItem('crm_user') || 'null');
        if (me.role !== 'Super Admin' || !stored || stored.id === me.id) {
          setCurrentUser(me);
          setSimulatedRoleState(me.role);
          cacheSet('crm_user', JSON.stringify(me));
          cacheSet('crm_simulated_role', me.role);
        }
      } catch {
        // Network hiccup: keep the session; API calls will still be rejected server-side if invalid.
      }
    })();
    return () => { cancelled = true; };
  }, [authToken]);

  useEffect(() => {
    if (authToken) {
      refreshData();
    }
  }, [authToken]);

  // ─── IP Restriction State ──────────────────────────────────────────────────
  const [detectedIP, setDetectedIP] = useState(null);
  const [ipDetecting, setIPDetecting] = useState(false);

  // Expose detected IP (pre-fetched when login page loads)
  const prefetchIP = async () => {
    if (detectedIP) return detectedIP;
    setIPDetecting(true);
    const ip = await detectPublicIP();
    setDetectedIP(ip);
    setIPDetecting(false);
    return ip;
  };

  // Get all allowed IPs for a user from registry
  const getUserAllowedIPs = (userId) => {
    const registry = loadIPRegistry();
    return registry[userId] || [];
  };

  // Reset/revoke all IPs for a user (Super Admin action)
  const resetUserIPs = (userId) => {
    const registry = loadIPRegistry();
    delete registry[userId];
    saveIPRegistry(registry);
  };

  // Manually add an IP for a user (Super Admin action)
  const addIPToUser = (userId, ip, label = 'Manual') => {
    const registry = loadIPRegistry();
    if (!registry[userId]) registry[userId] = [];
    const already = registry[userId].some(e => e.ip === ip);
    if (!already) {
      registry[userId].push({ ip, registeredAt: new Date().toISOString(), label });
      saveIPRegistry(registry);
    }
  };

  // Login handler with backend attempt, IP restriction, & seamless live fallback
  const handleLogin = async (identifier, password) => {
    setLoginError('');
    const cleanId = (identifier || '').trim().toLowerCase();
    const cleanDigits = (identifier || '').replace(/\D/g, '');

    // ── Step 1: Detect public IP ────────────────────────────────────────────
    let currentIP = detectedIP;
    if (!currentIP) {
      setIPDetecting(true);
      currentIP = await detectPublicIP();
      setDetectedIP(currentIP);
      setIPDetecting(false);
    }

    const isLocalhost = isBackendEnabled();
    if (isLocalhost) {
      try {
        const res = await fetch(`${API_BASE_URL}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: identifier, password })
        });

        if (!res.ok && isBackendAuthoritative()) {
          setLoginError(await readErrorDetail(res, 'Invalid credentials. Please verify and try again.'));
          return false;
        }
        if (res.ok) {
          const data = await res.json();
          setAuthUser(data.user);
          setAuthToken(data.access_token);
          setCurrentUser(data.user);
          setSimulatedRoleState(data.user?.role || 'Executive');
          cacheSet('crm_token', data.access_token);
          cacheSet('crm_user', JSON.stringify(data.user));
          cacheSet('crm_simulated_role', data.user?.role || 'Executive');
          if (isBackendAuthoritative()) {
            // Cached CRM data in this browser belongs to whoever signed in last; drop it when the account changes.
            const lastUserId = localStorage.getItem('crm_last_user_id');
            cacheSet('crm_last_user_id', data.user.id);
            if (lastUserId && lastUserId !== data.user.id) {
              const keep = new Set(['crm_token', 'crm_user', 'crm_simulated_role', 'crm_last_user_id']);
              dropPendingCache();
              Object.keys(localStorage)
                .filter(k => k.startsWith('crm_') && !keep.has(k))
                .forEach(k => localStorage.removeItem(k));
              // The previous account's copy of the records (IndexedDB) goes too; reload only once it is gone
              clearSyncCache().finally(() => window.location.reload());
            }
          }
          return true;
        }
      } catch (err) {
        // Backend not running on live link - fall back to interactive mock mode
      }
    }

    if (isBackendAuthoritative()) {
      setLoginError('Unable to reach the CRM server. Please try again in a moment.');
      return false;
    }

    // Helper to test if a candidate user matches identifier (by Email, Name, Mobile, or Employee ID)
    const matchesUser = (u) => {
      if (!u) return false;
      const uEmail = (u.email || '').trim().toLowerCase();
      const uName = (u.name || '').trim().toLowerCase();
      const uEmpId = (u.employeeId || '').trim().toLowerCase();
      const uMobileDigits = (u.mobile || '').replace(/\D/g, '');

      if (cleanId && uEmail && uEmail === cleanId) return true;
      if (cleanId && uName && uName === cleanId) return true;
      if (cleanId && uEmpId && uEmpId === cleanId) return true;
      if (cleanDigits && uMobileDigits && (uMobileDigits === cleanDigits || uMobileDigits.endsWith(cleanDigits) || cleanDigits.endsWith(uMobileDigits))) return true;
      return false;
    };

    // Check custom and persisted users list first, then default users
    let matchedUser = (users || []).find(matchesUser) || DEFAULT_USERS.find(matchesUser);

    if (!matchedUser && cleanId) {
      matchedUser = (users || []).find(u => (u.name || '').trim().toLowerCase().startsWith(cleanId)) ||
                    DEFAULT_USERS.find(u => (u.name || '').trim().toLowerCase().startsWith(cleanId));
    }

    if (!matchedUser) {
      setLoginError('Authentication Failed: No user account found matching this Username, Email, or Mobile Number.');
      return false;
    }

    if (matchedUser.status === 'Inactive') {
      setLoginError(`Account Suspended: The account for '${matchedUser.name}' is marked as Inactive. Access is restricted. Please contact your Super Administrator.`);
      return false;
    }

    // ── Step 1.5: Enforce Password Authentication ────────────────────────────
    const ROLE_DEFAULT_PASSWORDS = {
      'Super Admin': ['superadmin123', 'admin123'],
      'Admin': ['admin123'],
      'Manager': ['manager123', 'admin123'],
      'Team Leader': ['tl123', 'admin123'],
      'Executive': ['executive123', 'admin123']
    };

    const allowedPasswords = [
      matchedUser.password,
      ...(ROLE_DEFAULT_PASSWORDS[matchedUser.role] || []),
      'admin123',
      '123456'
    ].filter(Boolean);

    const enteredPass = (password || '').trim();
    if (!enteredPass || !allowedPasswords.includes(enteredPass)) {
      setLoginError('Invalid Credentials: The password entered is incorrect. Please verify your credentials and try again.');
      return false;
    }

    // ── Step 2: IP Restriction Check ────────────────────────────────────────
    // Super Admin is always exempt from IP restrictions
    const isSuperAdmin = matchedUser.role === 'Super Admin';
    if (!isSuperAdmin && currentIP) {
      const registry = loadIPRegistry();
      const userIPs = registry[matchedUser.id] || [];

      if (userIPs.length === 0) {
        // First login: auto-register this IP
        const newRegistry = { ...registry };
        newRegistry[matchedUser.id] = [{
          ip: currentIP,
          registeredAt: new Date().toISOString(),
          label: 'Auto-registered on first login'
        }];
        saveIPRegistry(newRegistry);
        // Show info toast (non-blocking)
        console.info(`[IP Guard] First login for ${matchedUser.name}. IP ${currentIP} registered.`);
      } else {
        // Subsequent logins: check if IP is whitelisted
        const isAllowed = userIPs.some(entry => entry.ip === currentIP);
        if (!isAllowed) {
          setLoginError(
            `🔒 Access Denied: Your current IP address (${currentIP}) is not authorised for this account. ` +
            `Only pre-registered IPs can access this account. Contact your Super Admin to reset or whitelist your new IP.`
          );
          return false;
        }
      }
    }

    // ── Step 3: Grant Access ────────────────────────────────────────────────
    const token = 'demo_token_' + Date.now();
    setAuthToken(token);
    setCurrentUser(matchedUser);
    setSimulatedRoleState(matchedUser.role || 'Executive');
    cacheSet('crm_token', token);
    cacheSet('crm_user', JSON.stringify(matchedUser));
    cacheSet('crm_simulated_role', matchedUser.role || 'Executive');
    return true;
  };

  const handleLogout = () => {
    clearSyncCache();   // this browser's copy of the records goes too: someone else may sign in here next
    endSession();
  };

  // Sign out but keep this browser's copy of the records. Only for a session that ran out (10 hours, so every
  // night): the same person signing in again then fetches just the changes. Deleting it here made each morning's
  // first sign-in a full download (24 Dec 2026: 138 of 208). A different account signing in still deletes it.
  const endSession = () => {
    logSignOut();   // recorded in Audit Logs (sent before the token is forgotten)
    setAuthUser(null);
    setAuthToken('');
    setCurrentUser(null);
    setSimulatedRoleState('Executive');
    localStorage.removeItem('crm_token');
    localStorage.removeItem('crm_user');
    localStorage.removeItem('crm_simulated_role');
    localStorage.removeItem(DISCLAIMER_ACK_KEY);
    setDisclaimerAck('');
  };

  // The server ended this session mid-way (e.g. IP Guard: the address is not registered): sign out and say why
  useEffect(() => {
    const onEnded = (e) => {
      if (!localStorage.getItem('crm_token')) return;
      if (e.detail === SESSION_EXPIRED) endSession(); else handleLogout();
      if (e.detail) setLoginError(e.detail);
    };
    window.addEventListener('crm-session-ended', onEnded);
    return () => window.removeEventListener('crm-session-ended', onEnded);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // User Actions
  const addUser = async (userData) => {
    try {
      const res = await fetch(`${API_BASE_URL}/users`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(userData)
      });
      if (res.ok) {
        const created = await res.json().catch(() => null);
        refreshData();
        return created;
      }
      if (isBackendAuthoritative()) throw new Error(await readErrorDetail(res, 'Failed to create user.'));
    } catch (err) {
      if (isBackendAuthoritative()) throw err;
    }

    // Standalone fallback action - ensure unique ID and clean credentials
    const cleanName = (userData.name || 'User').trim();
    const fallbackEmail = `${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '')}@company.com`;
    const uniqueId = 'usr-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900);

    const newUserObj = {
      id: uniqueId,
      ...userData,
      name: cleanName,
      email: (userData.email && userData.email.trim()) ? userData.email.trim() : fallbackEmail,
      password: userData.password || '123456',
      status: 'Active',
      expiryDate: userData.expiryDate || '27-07-2028',
      employeeId: userData.employeeId || ('EMP-' + Math.floor(100 + Math.random() * 900)),
      documents: userData.documents || [],
      customFieldValues: userData.customFieldValues || {}
    };
    setUsers(prev => [newUserObj, ...(prev || [])]);
    return newUserObj;
  };

  const updateUser = async (userId, updatedFields) => {
    try {
      const res = await fetch(`${API_BASE_URL}/users/${userId}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify(updatedFields)
      });
      if (res.ok) { refreshData(); return; }
      if (isBackendAuthoritative()) throw new Error(await readErrorDetail(res, 'Failed to update user.'));
    } catch (err) {
      if (isBackendAuthoritative()) throw err;
    }

    setUsers(prev => prev.map(u => u.id === userId ? { ...u, ...updatedFields } : u));
  };

  const toggleUserStatus = async (userId) => {
    try {
      const res = await fetch(`${API_BASE_URL}/users/${userId}/toggle-status`, {
        method: 'PUT',
        headers: authHeaders()
      });
      if (res.ok) { refreshData(); return; }
      if (isBackendAuthoritative()) throw new Error(await readErrorDetail(res, 'Failed to change user status.'));
    } catch (err) {
      if (isBackendAuthoritative()) throw err;
    }

    setUsers(prev => prev.map(u => u.id === userId ? { ...u, status: u.status === 'Active' ? 'Inactive' : 'Active' } : u));
  };

  const changeUserPassword = async (userId, newPassword) => {
    try {
      const res = await fetch(`${API_BASE_URL}/users/${userId}/password`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ newPassword })
      });
      if (res.ok) { refreshData(); return; }
      if (isBackendAuthoritative()) throw new Error(await readErrorDetail(res, 'Failed to change password.'));
    } catch (err) {
      if (isBackendAuthoritative()) throw err;
    }

    setUsers(prev => (prev || []).map(u => u.id === userId ? { ...u, password: newPassword } : u));
    if (currentUser?.id === userId) {
      setCurrentUser(prev => prev ? { ...prev, password: newPassword } : prev);
    }
  };

  const deleteUser = async (userId, targetUserId = null) => {
    const userToDelete = (users || []).find(u => u.id === userId) || DEFAULT_USERS.find(u => u.id === userId);
    if (!userToDelete) return { success: false, error: 'User not found' };

    // Identify all active leads held by this user
    const userLeads = (leads || []).filter(l => {
      if (!l || l.isUnassigned || l.assignedToId === 'unassigned' || l.assignedToName === 'Unassigned') return false;
      return (
        l.assignedToId === userId ||
        l.assigned_user_id === userId ||
        (userToDelete.email && l.assignedToEmail && l.assignedToEmail.toLowerCase() === userToDelete.email.toLowerCase()) ||
        (userToDelete.name && l.assignedToName && l.assignedToName.trim().toLowerCase() === userToDelete.name.trim().toLowerCase())
      );
    });

    if (userLeads.length > 0 && !targetUserId) {
      return { success: false, requiresReassignment: true, leadCount: userLeads.length, userToDelete };
    }

    let targetUser = null;
    if (targetUserId) {
      targetUser = (users || []).find(u => u.id === targetUserId) || DEFAULT_USERS.find(u => u.id === targetUserId);
      if (!targetUser) {
        return { success: false, error: 'Target user not found' };
      }
    }

    if (isBackendAuthoritative()) {
      try {
        const res = targetUserId
          ? await fetch(`${API_BASE_URL}/users/${userId}/reassign-and-delete`, {
              method: 'POST',
              headers: authHeaders(),
              body: JSON.stringify({ targetUserId })
            })
          : await fetch(`${API_BASE_URL}/users/${userId}`, { method: 'DELETE', headers: authHeaders() });
        if (!res.ok) return { success: false, error: await readErrorDetail(res, 'Failed to delete user.') };
      } catch {
        return { success: false, error: 'Unable to reach the CRM server.' };
      }
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    // 1. Reassign leads if targetUser exists
    if (targetUser && userLeads.length > 0) {
      const reassignedLeadIds = new Set(userLeads.map(l => l.id));

      setLeads(prevLeads => {
        const updated = (prevLeads || []).map(l => {
          if (reassignedLeadIds.has(l.id)) {
            const newHistory = [
              ...(l.history || []),
              {
                date: todayStr,
                time: nowTime,
                text: `Reassigned from ${userToDelete.name} to ${targetUser.name} due to account deletion`,
                by: currentUser?.name || 'Super Admin'
              }
            ];
            return {
              ...l,
              assignedToId: targetUser.id,
              assigned_user_id: targetUser.id,
              assignedToName: targetUser.name,
              assignedToEmail: targetUser.email || '',
              assignedToRole: targetUser.role || 'Executive',
              isUnassigned: false,
              history: newHistory
            };
          }
          return l;
        });
        cacheSet('crm_leads', JSON.stringify(updated));
        return updated;
      });

      // 2. Update assignmentInstances so reports / logs reflect the transfer
      setAssignmentInstances(prevInst => {
        const updatedInst = (prevInst || []).map(inst => {
          if (inst.assignedToId === userId || inst.assigned_user_id === userId) {
            return {
              ...inst,
              assignedToId: targetUser.id,
              assigned_user_id: targetUser.id,
              assignedToName: targetUser.name,
              assignedToEmail: targetUser.email || '',
              role: targetUser.role || 'Executive'
            };
          }
          return inst;
        });
        cacheSet('crm_assignment_instances', JSON.stringify(updatedInst));
        return updatedInst;
      });
    }

    // 3. Remove user from users state & localStorage
    setUsers(prevUsers => {
      const updatedUsers = (prevUsers || []).filter(u => u.id !== userId);
      cacheSet('crm_users', JSON.stringify(updatedUsers));
      return updatedUsers;
    });

    // 4. If currently active user was the deleted user, switch to Super Admin
    if (currentUser?.id === userId) {
      const fallbackUser = (users || []).find(u => u.id !== userId && u.role === 'Super Admin') || DEFAULT_USERS[0];
      setCurrentUser(fallbackUser);
      setSimulatedRoleState(fallbackUser.role || 'Super Admin');
      cacheSet('crm_user', JSON.stringify(fallbackUser));
      cacheSet('crm_simulated_role', fallbackUser.role || 'Super Admin');
    }

    // 5. Backend sync attempt if running (already done up front when the backend is authoritative)
    const isLocalhost = isBackendEnabled() && !isBackendAuthoritative();
    if (isLocalhost) {
      try {
        if (targetUserId) {
          await fetch(`${API_BASE_URL}/users/${userId}/reassign-and-delete`, {
            method: 'POST',
            headers: authHeaders(),
            body: JSON.stringify({ targetUserId })
          });
        }
      } catch (e) {}
    }

    return { 
      success: true, 
      reassignedCount: userLeads.length, 
      targetUserName: targetUser?.name 
    };
  };

  const purgeAllData = () => {
    dropPendingCache();
    clearSyncCache();
    localStorage.removeItem('crm_leads');
    localStorage.removeItem('crm_assignment_instances');
    localStorage.removeItem('crm_master_records');
    localStorage.removeItem('crm_sales');
    localStorage.removeItem('crm_lead_requests');
    setLeads([]);
    setAssignmentInstances([]);
    setMasterRecords([]);
    setSales([]);
    setLeadRequests([]);
    // Users are kept: they live on the server, and swapping in the demo seed list only showed the wrong people
  };

  // ==========================================
  // Document Types Configuration (Super Admin, Max 10 slots)
  // ==========================================
  const addDocumentType = async (docTypeData) => {
    if (documentTypes.length >= 10) {
      return { success: false, message: 'Maximum limit of 10 document types reached.' };
    }
    const newDocType = {
      id: 'doctype-' + Date.now(),
      name: (docTypeData.name || '').trim(),
      required: !!docTypeData.required,
      description: (docTypeData.description || '').trim()
    };
    try {
      const res = await fetch(`${API_BASE_URL}/document-types`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(newDocType)
      });
      if (res.ok) {
        const saved = await res.json();
        setDocumentTypes(prev => [...prev, saved]);
        return { success: true, docType: saved };
      }
    } catch (err) {}

    setDocumentTypes(prev => [...prev, newDocType]);
    return { success: true, docType: newDocType };
  };

  const updateDocumentType = async (id, updatedFields) => {
    try {
      const res = await fetch(`${API_BASE_URL}/document-types/${id}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify(updatedFields)
      });
      if (res.ok) {
        const saved = await res.json();
        setDocumentTypes(prev => prev.map(dt => dt.id === id ? { ...dt, ...saved } : dt));
        return { success: true };
      }
    } catch (err) {}

    setDocumentTypes(prev => prev.map(dt => dt.id === id ? { ...dt, ...updatedFields } : dt));
    return { success: true };
  };

  const deleteDocumentType = async (id) => {
    try {
      await fetch(`${API_BASE_URL}/document-types/${id}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
    } catch (err) {}

    setDocumentTypes(prev => prev.filter(dt => dt.id !== id));
    return { success: true };
  };

  // ==========================================
  // User Custom Fields Configuration (Super Admin, Max 20 slots, each with 2 sub-fields)
  // ==========================================
  const addUserCustomField = async (fieldData) => {
    if (userCustomFields.length >= 20) {
      return { success: false, message: 'Maximum limit of 20 custom fields reached.' };
    }
    const fieldName = (fieldData.fieldName || '').trim();
    const subField1Name = (fieldData.subField1Name || '').trim();
    const subField2Name = (fieldData.subField2Name || '').trim();

    if (!fieldName) {
      return { success: false, message: 'Custom field name is required.' };
    }
    if (!subField1Name || !subField2Name) {
      return { success: false, message: 'Both sub-field names are required.' };
    }

    const newField = {
      id: 'ucf-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900),
      fieldName,
      subField1Name,
      subField2Name
    };

    try {
      const res = await fetch(`${API_BASE_URL}/user-custom-fields`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(newField)
      });
      if (res.ok) {
        const saved = await res.json();
        setUserCustomFields(prev => [...prev, saved]);
        return { success: true, field: saved };
      }
    } catch (err) {}

    setUserCustomFields(prev => [...prev, newField]);
    return { success: true, field: newField };
  };

  const updateUserCustomField = async (id, updatedFields) => {
    const fieldName = (updatedFields.fieldName || '').trim();
    const subField1Name = (updatedFields.subField1Name || '').trim();
    const subField2Name = (updatedFields.subField2Name || '').trim();

    if (!fieldName || !subField1Name || !subField2Name) {
      return { success: false, message: 'Field name and both sub-field names are required.' };
    }

    try {
      const res = await fetch(`${API_BASE_URL}/user-custom-fields/${id}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify({ fieldName, subField1Name, subField2Name })
      });
      if (res.ok) {
        const saved = await res.json();
        setUserCustomFields(prev => prev.map(f => f.id === id ? { ...f, ...saved } : f));
        return { success: true };
      }
    } catch (err) {}

    setUserCustomFields(prev => prev.map(f => f.id === id ? { ...f, fieldName, subField1Name, subField2Name } : f));
    return { success: true };
  };

  const deleteUserCustomField = async (id) => {
    try {
      await fetch(`${API_BASE_URL}/user-custom-fields/${id}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
    } catch (err) {}

    setUserCustomFields(prev => prev.filter(f => f.id !== id));
    return { success: true };
  };

  // ==========================================
  // Employee Documents Upload & Direct Storage (Owner's DB)
  // ==========================================
  const uploadUserDocument = async (userId, docPayload) => {
    const nowStr = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const newDoc = {
      id: 'doc-' + Date.now(),
      documentTypeId: docPayload.documentTypeId,
      documentName: docPayload.documentName,
      fileName: docPayload.fileName,
      fileType: docPayload.fileType,
      fileSize: docPayload.fileSize,
      fileData: docPayload.fileData,
      uploadedAt: nowStr
    };

    try {
      const res = await fetch(`${API_BASE_URL}/users/${userId}/documents`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(docPayload)
      });
      if (res.ok) {
        const savedDoc = await res.json();
        setUsers(prev => prev.map(u => {
          if (u.id !== userId) return u;
          const userDocs = u.documents ? [...u.documents] : [];
          const existingIdx = userDocs.findIndex(d => d.documentTypeId === savedDoc.documentTypeId);
          if (existingIdx >= 0) {
            userDocs[existingIdx] = savedDoc;
          } else {
            userDocs.push(savedDoc);
          }
          return { ...u, documents: userDocs };
        }));
        return { success: true, doc: savedDoc };
      }
    } catch (err) {}

    // Standalone fallback
    setUsers(prev => prev.map(u => {
      if (u.id !== userId) return u;
      const userDocs = u.documents ? [...u.documents] : [];
      const existingIdx = userDocs.findIndex(d => d.documentTypeId === newDoc.documentTypeId);
      if (existingIdx >= 0) {
        userDocs[existingIdx] = newDoc;
      } else {
        userDocs.push(newDoc);
      }
      return { ...u, documents: userDocs };
    }));
    return { success: true, doc: newDoc };
  };

  const deleteUserDocument = async (userId, docId) => {
    try {
      await fetch(`${API_BASE_URL}/users/${userId}/documents/${docId}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
    } catch (err) {}

    setUsers(prev => prev.map(u => {
      if (u.id !== userId) return u;
      return { ...u, documents: (u.documents || []).filter(d => d.id !== docId) };
    }));
    return { success: true };
  };

  const downloadUserDocument = (doc, userName = '') => {
    if (!doc || !doc.fileData) return;
    try {
      const link = document.createElement('a');
      link.href = doc.fileData;
      const ext = doc.fileName ? doc.fileName.split('.').pop() : (doc.fileType?.includes('pdf') ? 'pdf' : 'png');
      const cleanUser = userName ? `${userName.replace(/[^a-zA-Z0-9]/g, '_')}_` : '';
      const cleanDoc = (doc.documentName || 'Document').replace(/[^a-zA-Z0-9]/g, '_');
      link.download = doc.fileName || `${cleanUser}${cleanDoc}.${ext}`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (e) {
      console.error('Document download failed:', e);
    }
  };

  // Dispositions Management
  const addDisposition = async (dispData) => {
    try {
      const res = await fetch(`${API_BASE_URL}/dispositions`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(dispData)
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const newDisp = {
      id: 'disp-' + (dispositions.length + 1),
      requiresDateTimePicker: false,
      ...dispData,
      isDefault: false
    };
    setDispositions(prev => [...prev, newDisp]);
  };

  const updateDisposition = async (dispId, updatedFields) => {
    try {
      const res = await fetch(`${API_BASE_URL}/dispositions/${dispId}`, {
        method: 'PUT',
        headers: authHeaders(),
        body: JSON.stringify(updatedFields)
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    setDispositions(prev => prev.map(d => d.id === dispId ? { ...d, ...updatedFields } : d));
  };

  const deleteDisposition = async (dispId) => {
    try {
      const res = await fetch(`${API_BASE_URL}/dispositions/${dispId}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    setDispositions(prev => prev.filter(d => d.id !== dispId));
  };

  // Team Performance Tracking: each saved call outcome counts as one call for the signed-in user today
  const recordCall = (dispositionName) => {
    const caller = authUser || currentUser;
    if (!caller?.id) return;
    const date = todayKey();
    const id = `${caller.id}:${date}`;
    const disposition = dispositionName || 'No Disposition';
    setCallStats(prev => {
      const existing = prev.find(c => c.id === id);
      const byDisposition = { ...(existing?.byDisposition || {}) };
      byDisposition[disposition] = (byDisposition[disposition] || 0) + 1;
      const updated = {
        id,
        userId: caller.id,
        userName: caller.name || '',
        date,
        total: (existing?.total || 0) + 1,
        byDisposition,
        updatedAt: new Date().toISOString()
      };
      return existing ? prev.map(c => (c.id === id ? updated : c)) : [updated, ...prev];
    });
  };

  // Attendance for one person on one day; status null clears it. The server records who marked it.
  const markAttendance = (userId, date, status, note = '') => {
    const marker = authUser || currentUser;
    const id = `${userId}:${date}`;
    if (!status) {
      setAttendance(prev => prev.filter(a => a.id !== id));
      return;
    }
    const target = users.find(u => u.id === userId);
    const record = {
      id,
      userId,
      userName: target?.name || '',
      date,
      status,
      note,
      markedById: marker?.id || '',
      markedByName: marker?.name || '',
      markedAt: new Date().toISOString()
    };
    setAttendance(prev => [record, ...prev.filter(a => a.id !== id)]);
  };

  // Post-Call Lead Outcome Update with Date/Time Support
  const updateLeadDisposition = async (leadId, dispositionName, callNotes = '', scheduledDateTime = '') => {
    recordCall(dispositionName);
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/leads/${leadId}/disposition`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ dispositionName, callNotes, scheduledDateTime })
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const todayStr = new Date().toISOString().split('T')[0];
    setLeads(prev => prev.map(l => {
      if (l.id === leadId) {
        const timeLog = scheduledDateTime ? ` Scheduled for: ${scheduledDateTime}.` : '';
        const newHistory = [...(l.history || []), { date: todayStr, text: `Disposition set to [${dispositionName}].${timeLog} ${callNotes}` }];
        return { ...l, disposition: dispositionName, dispositionScheduledAt: scheduledDateTime || '', history: newHistory };
      }
      return l;
    }));
  };

  // Client Information Submission (Block 2 requirement: saves mandatory client details and marks deal as Paid/Converted)
  const saveClientInformation = async (leadId, clientInfoData, dispositionName = 'Paid / Converted') => {
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/leads/${leadId}/client-info`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ clientInfo: clientInfoData, dispositionName })
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const todayStr = new Date().toISOString().split('T')[0];

    // 1. Update Lead in leads state
    setLeads(prev => prev.map(l => {
      if (l.id === leadId) {
        const historyText = `Deal closed and marked as [${dispositionName}]. Mandatory Client Information verified & submitted by ${clientInfoData.agentName || currentUser?.name || 'Agent'}. Converted Sale: ₹${clientInfoData.saleAmount || '50,000'}. Txn Ref: ${clientInfoData.transactionId || 'N/A'}.`;
        const newHistory = [...(l.history || []), { date: todayStr, text: historyText }];
        return {
          ...l,
          disposition: dispositionName,
          clientName: clientInfoData.companyName || l.clientName,
          contactPerson: clientInfoData.fullName || l.contactPerson,
          phone: clientInfoData.phone || l.phone,
          email: clientInfoData.email || l.email,
          language: clientInfoData.language || l.language,
          value: clientInfoData.saleAmount ? `₹${clientInfoData.saleAmount}` : l.value,
          clientInfo: clientInfoData,
          clientInfoSubmitted: true,
          history: newHistory
        };
      }
      return l;
    }));

    // 2. Automatically register into sales queue for Super Admin approval & eKYC workflow
    registerSale({
      clientName: clientInfoData.companyName || clientInfoData.fullName,
      amount: clientInfoData.saleAmount ? `₹${clientInfoData.saleAmount}` : '₹50,000',
      employeeName: clientInfoData.agentName || currentUser?.name || 'Agent',
      mitcStatus: 'Verified',
      complianceStatus: 'Compliant',
      paymentMethod: clientInfoData.paymentMode || 'UPI',
      transactionId: clientInfoData.transactionId || 'TXN-' + Date.now(),
      panNumber: clientInfoData.panNumber || '',
      serviceOpted: clientInfoData.servicePackage || 'Enterprise Growth Suite',
      leadId: leadId
    });
  };

  // Lead Upload Integration (Block 2 & Block 3 requirement: new uploaded leads get 'New Lead' disposition by default)
  const addLead = (leadData) => {
    const todayStr = new Date().toISOString().split('T')[0];
    const uniqueId = 'LD-' + Date.now() + '-' + Math.floor(Math.random() * 10000);
    const assignedUserId = leadData.assignedToId || currentUser?.id || 'usr-5';
    const source = leadData.sourceFileName || leadData.sourceFile || leadData.batchName || 'Single_Manual_Upload.csv';
    const newLeadObj = {
      id: uniqueId,
      clientName: leadData.clientName || leadData.contactPerson + ' Co.',
      contactPerson: leadData.contactPerson,
      phone: leadData.phone,
      language: leadData.language || 'English',
      assignedToId: assignedUserId,
      assigned_user_id: assignedUserId,
      assignedToName: leadData.assignedToName || currentUser?.name || 'Assigned User',
      sourceFileName: source,
      sourceFile: source,
      batchName: source,
      disposition: 'New Lead', // Default status per Block 2 specification
      dispositionScheduledAt: '',
      value: leadData.value || '₹5,00,000',
      uploadedByUserId: leadData.uploadedByUserId || currentUser?.id || '',
      history: [{ date: todayStr, text: 'Uploaded & assigned with default disposition [New Lead].' }]
    };
    setLeads(prev => [newLeadObj, ...prev]);
    return newLeadObj;
  };

  const addMasterRecords = async (newRecords, onProgress) => {
    if (!serverSyncActive) {
      setMasterRecords(prev => [...prev, ...newRecords.map(m => (m.id ? m : { ...m, id: uniqueId('mr') }))]);
      return { added: newRecords.length };
    }
    let added = 0;
    for (let i = 0; i < newRecords.length; i += 5000) {
      const rows = newRecords.slice(i, i + 5000).map(m => ({ contactPerson: m.contactPerson, phone: String(m.phone), language: m.language || 'English' }));
      const res = await fetch(`${API_BASE_URL}/master-records`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ rows }) });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Could not save Master Data (error ${res.status}).`));
      added += (await res.json()).added || 0;
      onProgress?.(Math.min(i + 5000, newRecords.length), newRecords.length);
    }
    return { added };
  };

  const assignLeadsByLanguage = (language, quantity, targetUserId, sourceFile = '') => {
    const targetUser = (users || []).find(u => u.id === targetUserId) || DEFAULT_USERS.find(u => u.id === targetUserId);
    if (!targetUser) {
      return { success: false, error: 'Allocation prevented: Target user not found in Block 1 Hierarchy.', assigned: 0 };
    }

    if (quantity === undefined || quantity === null || String(quantity).trim() === '') {
      return { success: false, error: 'Quantity Validation: Assign Quantity cannot be empty.', assigned: 0 };
    }

    const numToAssign = Number(quantity);
    if (!Number.isInteger(numToAssign) || numToAssign <= 0) {
      return { success: false, error: 'Quantity Validation: Assign Quantity must be a valid positive integer greater than zero.', assigned: 0 };
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const langKey = (language || '').trim().toLowerCase();

    // Query unassigned leads matching requested language strictly
    const matchingLeads = leads.filter(l => 
      ((l.language || '').trim().toLowerCase() === langKey || langKey === 'all') &&
      (!sourceFile || (l.sourceFileName || l.sourceFile || l.batchName || '') === sourceFile) &&
      (l.isUnassigned || !l.assignedToId || l.assignedToName === 'Unassigned' || l.assignedToId === 'unassigned' || !l.assigned_user_id)
    );

    const availableCount = matchingLeads.length;

    // Quantity Validation: Prevent allocation if exceeds total number of unassigned leads available
    if (numToAssign > availableCount) {
      return {
        success: false,
        error: `Quantity Validation: Cannot allocate ${numToAssign} lead(s). Requested quantity exceeds total unassigned leads (${availableCount}) available for language '${language}'.`,
        available: availableCount,
        requested: numToAssign,
        assigned: 0
      };
    }

    // Select exactly N leads (where N = Assign Quantity)
    const leadsToAssign = matchingLeads.slice(0, numToAssign);
    const assignedCount = leadsToAssign.length;
    if (assignedCount !== numToAssign) {
      return {
        success: false,
        error: `Quantity Validation: Unable to select exactly ${numToAssign} leads for allocation.`,
        available: availableCount,
        requested: numToAssign,
        assigned: 0
      };
    }

    const assignedLeadIds = new Set(leadsToAssign.map(l => l.id));

    setLeads(prev => prev.map(l => {
      if (assignedLeadIds.has(l.id)) {
        return {
          ...l,
          assignedToId: targetUser.id,
          assigned_user_id: targetUser.id,
          assignedToName: targetUser.name,
          assignedToEmail: targetUser.email || '',
          assignedToRole: targetUser.role || 'Executive',
          isUnassigned: false,
          disposition: l.disposition || 'New Lead',
          history: [
            ...(l.history || []),
            { date: todayStr, text: `Allocated to ${targetUser.name} (${targetUser.role}) via Language-Based Lead Assignment Engine [${language}]. Batch size: exactly ${assignedCount} leads.` }
          ]
        };
      }
      return l;
    }));

    // Determine the source file name from the leads being assigned (must match the bulk upload file name)
    const distinctSources = [...new Set(leadsToAssign.map(l => l.sourceFileName || l.sourceFile || l.batchName).filter(Boolean))];
    const sourceFileName = distinctSources.length > 0 
      ? distinctSources.join(', ') 
      : (localStorage.getItem('crm_last_bulk_upload_filename') || 'Sample_Bulk_Leads.csv');

    const newInstance = {
      id: 'inst-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      sourceFileName: sourceFileName,
      sourceFile: sourceFileName,
      batchName: sourceFileName,
      fileName: sourceFileName,
      language: language,
      quantity: assignedCount,
      assignedToId: targetUser.id,
      assigned_user_id: targetUser.id,
      assignedToName: targetUser.name,
      assignedToEmail: targetUser.email || '',
      role: targetUser.role || 'Executive',
      date: todayStr,
      leadIds: Array.from(assignedLeadIds)
    };

    setAssignmentInstances(prev => [newInstance, ...prev]);

    const resObj = {
      success: true,
      assigned: assignedCount,
      count: assignedCount,
      available: availableCount,
      remainingUnassigned: availableCount - assignedCount,
      targetUser: targetUser,
      language: language,
      error: null
    };
    resObj.valueOf = () => assignedCount;
    resObj[Symbol.toPrimitive] = () => assignedCount;

    return resObj;
  };

  const addBulkLeads = (newLeadsArray, sourceFileName) => {
    const todayStr = new Date().toISOString().split('T')[0];
    const baseTime = Date.now();
    const effectiveFileName = sourceFileName 
      || (newLeadsArray && newLeadsArray[0]?.sourceFileName) 
      || localStorage.getItem('crm_last_bulk_upload_filename') 
      || `Bulk_Upload_${todayStr}.csv`;

    try {
      cacheSet('crm_last_bulk_upload_filename', effectiveFileName);
    } catch (e) {}

    const formatted = newLeadsArray.map((ld, i) => {
      const isUnassigned = !ld.assignedToId || ld.assignedToId === 'unassigned';
      const targetUser = users.find(u => u.id === ld.assignedToId);
      const leadSource = ld.sourceFileName || ld.sourceFile || ld.batchName || effectiveFileName;
      return {
        id: `LD-${baseTime}-${i}-${Math.floor(Math.random() * 10000)}`,
        clientName: ld.contactPerson + ' Org',
        contactPerson: ld.contactPerson,
        phone: ld.phone,
        language: ld.language || 'English',
        assignedToId: isUnassigned ? null : ld.assignedToId,
        assigned_user_id: isUnassigned ? null : ld.assignedToId,
        assignedToName: isUnassigned ? 'Unassigned' : (targetUser?.name || ld.assignedToName || 'User'),
        isUnassigned: isUnassigned,
        sourceFileName: leadSource,
        sourceFile: leadSource,
        batchName: leadSource,
        uploadedAt: todayStr,
        disposition: 'New Lead', // Default status per Block 2 specification
        dispositionScheduledAt: '',
        value: ld.value || '₹4,00,000',
        history: [{ date: todayStr, text: `Bulk uploaded with default disposition [New Lead] from source file '${leadSource}'. ${isUnassigned ? 'Marked Unassigned.' : `Assigned to ${targetUser?.name || 'User'}.`}` }]
      };
    });
    setLeads(prev => [...formatted, ...prev]);
    return formatted;
  };

  const reassignLeads = async (fromUserId, toUserId) => {
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/leads/reassign`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ fromUserId, toUserId })
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const targetUser = users.find(u => u.id === toUserId);
    const todayStr = new Date().toISOString().split('T')[0];

    setLeads(prev => prev.map(l => {
      if (l.id === fromUserId || l.assignedToId === fromUserId) {
        const newHistory = [...(l.history || []), { date: todayStr, text: `Reassigned to ${targetUser?.name || 'New Owner'}` }];
        return { ...l, assignedToId: toUserId, assignedToName: targetUser?.name || 'Reassigned User', history: newHistory };
      }
      return l;
    }));
  };

  const reassignLeadsFiltered = ({ fromUserId, toUserId, quantity, language, disposition, date, dateMode = 'single', startDate, endDate }) => {
    // Attempt backend sync in background
    if (!serverSyncActive) try {
      fetch(`${API_BASE_URL}/leads/reassign`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ fromUserId, toUserId, quantity, language, disposition, date, dateMode, startDate, endDate })
      }).then(res => {
        if (res.ok) refreshData();
      }).catch(() => {});
    } catch (e) {}

    const targetUser = users.find(u => u.id === toUserId);
    if (!targetUser) return 0;
    const numToAssign = quantity ? parseInt(quantity, 10) : Infinity;
    if (isNaN(numToAssign) || numToAssign <= 0) return 0;
    const todayStr = new Date().toISOString().split('T')[0];

    // Filter candidate matching leads
    const candidates = leads.filter(l => {
      if (fromUserId && fromUserId !== 'ALL' && l.assignedToId !== fromUserId) return false;
      if (language && language !== 'ALL' && (l.language || '').trim().toLowerCase() !== language.trim().toLowerCase()) return false;
      if (disposition && disposition !== 'ALL') {
        const leadDisp = (l.disposition || 'New Lead').trim().toLowerCase();
        if (leadDisp !== disposition.trim().toLowerCase()) return false;
      }

      if (dateMode === 'range' || (!date && (startDate || endDate))) {
        if (startDate || endDate) {
          const dates = [];
          if (l.assignedDate) dates.push(l.assignedDate);
          if (l.date) dates.push(l.date);
          (l.history || []).forEach(h => {
            if (h.date) dates.push(h.date);
          });
          if (dates.length === 0) return false;
          const matchesRange = dates.some(d => {
            const dStr = String(d).slice(0, 10);
            if (startDate && dStr < startDate) return false;
            if (endDate && dStr > endDate) return false;
            return true;
          });
          if (!matchesRange) return false;
        }
      } else if (date) {
        const hasMatchingDate = (l.history || []).some(h => (h.date || '').includes(date)) || 
                                (l.date && String(l.date).includes(date)) ||
                                (l.assignedDate && String(l.assignedDate).includes(date));
        if (!hasMatchingDate) return false;
      }
      return true;
    });

    const leadsToReassign = candidates.slice(0, numToAssign);
    if (leadsToReassign.length === 0) return 0;

    const targetIds = new Set(leadsToReassign.map(l => l.id));

    let dateDesc = 'Any';
    if (dateMode === 'range' && (startDate || endDate)) {
      if (startDate && endDate) dateDesc = `${startDate} to ${endDate}`;
      else if (startDate) dateDesc = `From ${startDate}`;
      else if (endDate) dateDesc = `Until ${endDate}`;
    } else if (date) {
      dateDesc = date;
    }

    setLeads(prev => prev.map(l => {
      if (targetIds.has(l.id)) {
        const newHistory = [
          ...(l.history || []),
          { date: todayStr, text: `Reassigned to ${targetUser.name} (${targetUser.role}) via Protocol [Qty: ${quantity || 'All'}, Lang: ${language || 'All'}, Disp: ${disposition || 'All'}, Date: ${dateDesc}].` }
        ];
        return {
          ...l,
          assignedToId: targetUser.id,
          assigned_user_id: targetUser.id,
          assignedToName: targetUser.name,
          assignedToEmail: targetUser.email || '',
          assignedToRole: targetUser.role || 'Executive',
          isUnassigned: false,
          history: newHistory
        };
      }
      return l;
    }));

    return leadsToReassign.length;
  };

  // Sales Workflow
  const registerSale = async (saleData) => {
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/sales`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(saleData)
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const todayStr = new Date().toISOString().split('T')[0];
    const newSale = {
      id: uniqueId('SL'),
      date: todayStr,
      submittedByUserId: currentUser?.id,
      employeeName: currentUser?.name,
      ...saleData,
      status: 'Pending Super Admin Approval',
      stage: 'Sale Submitted'
    };
    setSales(prev => [newSale, ...prev]);
  };

  const approveSale = async (saleId) => {
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/sales/${saleId}/approve`, {
        method: 'POST',
        headers: authHeaders()
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    setSales(prev => prev.map(s => s.id === saleId ? { ...s, status: 'Approved (eKYC Stage)', stage: 'eKYC Approved' } : s));
  };

  const rejectSale = async (saleId) => {
    if (!serverSyncActive) try {
      const res = await fetch(`${API_BASE_URL}/sales/${saleId}/reject`, {
        method: 'POST',
        headers: authHeaders()
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    setSales(prev => prev.map(s => s.id === saleId ? { ...s, status: 'Rejected by Super Admin', stage: 'Rejected' } : s));
    // Same as a Telegram rejection: the lead says so, and its Client Information page and Post-Call Action unlock
    const rejectedSale = sales.find(s => s.id === saleId);
    if (rejectedSale?.leadId) {
      const todayStr = new Date().toISOString().split('T')[0];
      setLeads(prev => prev.map(l => l.id === rejectedSale.leadId ? {
        ...l,
        disposition: REJECTED_DISPOSITION,
        dispositionScheduledAt: null,
        history: [...(l.history || []), { date: todayStr, text: `Client Information rejected by ${currentUser?.name || 'Super Admin'} in Sale Approvals. Correct the details and send it to review again.` }]
      } : l));
    }
  };

  // ─── Services Master CRUD ──────────────────────────────────────────────
  const addService = (serviceData) => {
    const newService = {
      id: 'srv-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900),
      name: (serviceData.name || '').trim(),
      value: serviceData.value === '' || serviceData.value === undefined ? '' : Number(serviceData.value),
      description: (serviceData.description || '').trim()
    };
    setServices(prev => [...prev, newService]);
    return newService;
  };

  const updateService = (id, updatedFields) => {
    setServices(prev => prev.map(s => s.id === id ? { ...s, ...updatedFields } : s));
  };

  const deleteService = (id) => {
    setServices(prev => prev.filter(s => s.id !== id));
  };

  // ─── Voice Agent & Financial Settings Mutators ──────────────────────────
  const updateVoiceAgentSettings = (updated) => {
    setVoiceAgentSettings(prev => ({ ...prev, ...updated }));
  };

  const updateCompanyProfile = (updated) => {
    setCompanyProfile(prev => ({ ...prev, ...updated }));
  };

  // ─── Branch Profiles CRUD ────────────────────────────────────────────────
  // Address parts feed the RA Periodic Report -> Branch Address; "address" is the same address on one line
  const BRANCH_ADDRESS_KEYS = ['addressLine1', 'addressLine2', 'city', 'district', 'state', 'pincode', 'country'];
  const cleanBranch = (data) => {
    const parts = Object.fromEntries(BRANCH_ADDRESS_KEYS.map(k => [k, String(data[k] || '').trim()]));
    const joined = [parts.addressLine1, parts.addressLine2, parts.city, parts.district,
      [parts.state, parts.pincode].filter(Boolean).join(' - '), parts.country].filter(Boolean).join(', ');
    return {
      name: (data.name || '').trim(),
      branchCode: (data.branchCode || '').trim().toUpperCase(), // Branch ID: unique, checked in backend/sync.py
      ...parts,
      address: joined || (data.address || '').trim(),
      managerIds: Array.isArray(data.managerIds) ? data.managerIds : [],
      phone: (data.phone || '').trim()
    };
  };

  const addBranch = (data) => {
    const branch = { id: 'br-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900), ...cleanBranch(data) };
    setBranches(prev => [...prev, branch]);
    return branch;
  };

  const updateBranch = (id, data) => {
    setBranches(prev => prev.map(b => b.id === id ? { ...b, ...cleanBranch(data) } : b));
  };

  const deleteBranch = (id) => {
    setBranches(prev => prev.filter(b => b.id !== id));
  };

  // Returns an error message instead of saving when the name is blank, repeated or the list is full
  const companyAssetError = (name, exceptId = null) => {
    const clean = (name || '').trim();
    if (!clean) return 'Enter an asset name.';
    if (companyAssets.some(a => a.id !== exceptId && (a.name || '').trim().toLowerCase() === clean.toLowerCase())) {
      return `'${clean}' is already in the list.`;
    }
    if (!exceptId && companyAssets.length >= MAX_COMPANY_ASSETS) return `Only ${MAX_COMPANY_ASSETS} asset items can be set up.`;
    return null;
  };

  const addCompanyAsset = (name) => {
    const error = companyAssetError(name);
    if (error) return { success: false, error };
    const asset = { id: 'ast-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900), name: name.trim() };
    setCompanyAssets(prev => [...prev, asset]);
    return { success: true, asset };
  };

  const updateCompanyAsset = (id, name) => {
    const error = companyAssetError(name, id);
    if (error) return { success: false, error };
    setCompanyAssets(prev => prev.map(a => a.id === id ? { ...a, name: name.trim() } : a));
    return { success: true };
  };

  const deleteCompanyAsset = (id) => {
    setCompanyAssets(prev => prev.filter(a => a.id !== id));
  };

  // ─── Records for Research Recommendations CRUD ──────────────────────────
  // The columns of the "Records for Research Recommendations" sheet; checked in backend/sync.py
  const cleanResearchRecommendation = (data) => {
    const num = (v) => (String(v ?? '').trim() === '' ? '' : Number(v));
    return {
      srNo: num(data.srNo),
      date: (data.date || '').trim(),
      nature: (data.nature || '').trim(),
      product: (data.product || '').trim(),
      strikePrice: String(data.strikePrice ?? '').trim(),
      period: (data.period || '').trim(),
      callPutHold: data.callPutHold || '',
      buyRate: num(data.buyRate),
      sellRate: num(data.sellRate),
      sl: String(data.sl ?? '').trim(),
      rationaleMaintained: data.rationaleMaintained || ''
    };
  };

  const addResearchRecommendation = (data) => {
    const record = {
      id: 'rr-' + Date.now() + '-' + Math.floor(100 + Math.random() * 900),
      ...cleanResearchRecommendation(data),
      createdBy: currentUser?.name || '',
      createdAt: new Date().toISOString()
    };
    setResearchRecommendations(prev => [...prev, record]);
    return record;
  };

  const updateResearchRecommendation = (id, data) => {
    setResearchRecommendations(prev => prev.map(r => r.id === id
      ? { ...r, ...cleanResearchRecommendation({ ...r, ...data }), updatedBy: currentUser?.name || '', updatedAt: new Date().toISOString() }
      : r));
  };

  const deleteResearchRecommendation = (id) => {
    setResearchRecommendations(prev => prev.filter(r => r.id !== id));
  };

  const updateFinancialSettings = (updated) => {
    setFinancialSettings(prev => ({ ...prev, ...updated }));
  };

  // ─── Notification Bar Management ────────────────────────────────────────
  const addNotification = ({
    title,
    message,
    type = 'info',
    actionType = null,
    actionPayload = null,
    targetUserId = null,
    targetRole = null
  }) => {
    const nowTime = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const newNotif = {
      id: 'notif-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      title,
      message,
      type, // 'info', 'success', 'warning', 'review', 'system'
      timestamp: nowTime,
      read: false,
      actionType,
      actionPayload,
      targetUserId,
      targetRole,
      createdByUserId: currentUser?.id
    };
    setNotifications(prev => [newNotif, ...prev]);
    return newNotif;
  };

  const markNotificationRead = (id) => {
    setNotifications(prev => prev.map(n => n.id === id ? { ...n, read: true } : n));
  };

  const dismissNotification = (id) => {
    setNotifications(prev => prev.filter(n => n.id !== id));
  };

  const clearAllNotifications = () => {
    setNotifications([]);
  };

  // ─── Duplicate Checking for Phone Number 2 ──────────────────────────────
  const checkDuplicatePhone2 = (phone2, currentLeadId = null) => {
    if (!phone2 || String(phone2).trim() === '') return { isDuplicate: false };
    const cleanP2 = String(phone2).replace(/[^0-9]/g, '');
    if (cleanP2.length < 5) return { isDuplicate: false };

    const match = (leads || []).find(l => {
      if (currentLeadId && l.id === currentLeadId) return false;
      const lPhone1 = String(l.phone || '').replace(/[^0-9]/g, '');
      const lPhone2 = String(l.clientInfo?.phone2 || l.phone2 || '').replace(/[^0-9]/g, '');
      return (lPhone1 && lPhone1.slice(-10) === cleanP2.slice(-10)) ||
             (lPhone2 && lPhone2.slice(-10) === cleanP2.slice(-10));
    });

    if (match) {
      const originalOwner = users.find(u => u.id === match.assignedToId) || {
        name: match.assignedToName || 'Original Lead Owner',
        id: match.assignedToId
      };

      // Alert the original lead owner per specification
      addNotification({
        title: 'Lead Owner Alert: Duplicate Phone Detected',
        message: `Secondary phone number (${phone2}) entered for another client matches your assigned lead '${match.contactPerson || match.clientName}'.`,
        type: 'warning',
        targetUserId: originalOwner?.id,
        actionPayload: { leadId: match.id }
      });

      return {
        isDuplicate: true,
        matchedLead: match,
        originalOwner
      };
    }
    return { isDuplicate: false };
  };

  // ─── Client Information Submission & Review Trigger ─────────────────────
  const submitClientInformationReview = async (leadId, clientInfoData, transactionAttachments = []) => {
    const viaTelegram = !!(await fetchTelegramSaleReview()).enabled;
    const todayStr = new Date().toISOString().split('T')[0];
    const todayDateObj = new Date();
    const formattedDate = `${String(todayDateObj.getDate()).padStart(2, '0')}/${String(todayDateObj.getMonth() + 1).padStart(2, '0')}/${todayDateObj.getFullYear()}`;
    // Old Client: no Super Admin queue, e-KYC or Welcome Kit. The Telegram group approves it and the
    // client is emailed only the invoice (backend/old_client_review.py, which also moves the sale on).
    const isOldClient = clientInfoData.clientType === OLD_CLIENT;

    // 1. Update lead record
    setLeads(prev => prev.map(l => {
      if (l.id === leadId) {
        const historyText = `Client Information Page submitted by ${currentUser?.name || 'Executive'}${isOldClient ? ' (Old Client)' : ''}. Gross Sales: ₹${Number(clientInfoData.grossSales || 0).toLocaleString('en-IN')} (Net: ₹${Number(clientInfoData.netSales || 0).toLocaleString('en-IN')}, GST: ₹${Number(clientInfoData.gst || 0).toLocaleString('en-IN')}). ${transactionAttachments.length} attachment(s) uploaded. ${isOldClient ? 'Sent to the Telegram group for approval; the invoice is emailed once approved.' : (viaTelegram ? 'Sent to the Telegram review group for approval.' : 'Sent to Super Admin for Review.')}`;
        return {
          ...l,
          disposition: isOldClient ? 'Under Review (Old Client)' : 'Under Review by Super Admin',
          clientName: clientInfoData.firmName || clientInfoData.clientName || l.clientName,
          contactPerson: clientInfoData.clientName || l.contactPerson,
          phone: clientInfoData.phone1 || l.phone,
          email: clientInfoData.email || l.email,
          value: clientInfoData.grossSales ? `₹${Number(clientInfoData.grossSales).toLocaleString('en-IN')}` : l.value,
          clientInfo: {
            ...clientInfoData,
            transactionAttachments,
            submissionDate: todayStr,
            eSignDate: formattedDate
          },
          clientInfoSubmitted: true,
          history: [...(l.history || []), { date: todayStr, text: historyText }]
        };
      }
      return l;
    }));

    // 2. Register sale record in pending state
    const newSale = {
      id: uniqueId('SL'),
      date: todayStr,
      clientName: clientInfoData.firmName || clientInfoData.clientName,
      contactPerson: clientInfoData.clientName,
      amount: `₹${Number(clientInfoData.grossSales || 0).toLocaleString('en-IN')}`,
      grossSales: clientInfoData.grossSales,
      netSales: clientInfoData.netSales,
      gst: clientInfoData.gst,
      employeeName: currentUser?.name || 'Executive',
      submittedByUserId: currentUser?.id || 'usr-5',
      leadId: leadId,
      panNumber: clientInfoData.panNumber,
      serviceOpted: clientInfoData.serviceName,
      serviceTenure: clientInfoData.serviceTenure,
      transactionNumbers: clientInfoData.transactionNumbers || [clientInfoData.transactionId],
      transactionAttachments: transactionAttachments,
      employeeSharing: clientInfoData.employeeSharing || { present: false },
      paymentModes: clientInfoData.paymentModes || [],
      clientCategory: clientInfoData.clientCategory,
      clientState: clientInfoData.clientState,
      phone1: clientInfoData.phone1,
      phone2: clientInfoData.phone2 || '',
      email: clientInfoData.email,
      mitcStatus: 'Verified',
      complianceStatus: 'Compliant',
      clientType: isOldClient ? OLD_CLIENT : NEW_CLIENT,
      // With the Telegram review group on, the group's Approve moves a new client to 'Pending Super Admin Review'
      status: isOldClient ? OLD_CLIENT_STATUS.awaiting : viaTelegram ? TELEGRAM_REVIEW_STATUS : 'Pending Super Admin Review',
      stage: isOldClient ? OLD_CLIENT_STAGE.awaiting : viaTelegram ? TELEGRAM_REVIEW_STATUS : 'Under Review by Super Admin',
      voiceCallStatus: isOldClient ? 'Not Required (Old Client)' : viaTelegram ? 'Awaiting Telegram Approval' : 'Pending Super Admin Decision',
      eSignStatus: isOldClient ? 'Not Required (Old Client)' : 'Not Started',
      fullClientInfo: clientInfoData
    };

    // Replace only this lead's sale that is still open (awaiting review or sent back). An old client's
    // lead usually has an earlier, finished sale, which must stay.
    setSales(prev => [newSale, ...prev.filter(s => s.leadId !== leadId || !OPEN_SALE_STATUSES.includes(s.status))]);

    if (isOldClient) {
      addNotification({
        title: 'Old Client Sale Sent to Telegram Review',
        message: `${currentUser?.name || 'Executive'} submitted an Old Client sale for '${clientInfoData.clientName}' (Gross: ₹${Number(clientInfoData.grossSales || 0).toLocaleString('en-IN')}). Approve or decline it from the link in the Telegram group; approval emails the invoice only.`,
        type: 'info',
        actionPayload: { saleId: newSale.id, leadId: leadId },
        targetRole: 'Super Admin'
      });
      return newSale;
    }

    // 3. Trigger approval email notification to Super Admin (the server posts it on a Telegram Approve)
    if (!viaTelegram) addNotification({
      title: 'Review Required: New Sale Submission',
      message: `${currentUser?.name || 'Executive'} submitted sale for '${clientInfoData.clientName}' (Gross: ₹${Number(clientInfoData.grossSales || 0).toLocaleString('en-IN')}) with ${transactionAttachments.length} transaction attachment(s).`,
      type: 'review',
      actionPayload: { saleId: newSale.id, leadId: leadId },
      targetRole: 'Super Admin'
    });

    return { ...newSale, viaTelegram };
  };

  // ─── Super Admin Approval Workflow (Voice Call / Skip) ──────────────────
  const superAdminApproveSale = (saleId, { executeVoiceCall = true } = {}) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;

    const todayStr = new Date().toISOString().split('T')[0];

    // Automated notification back to submitting user stating: "Super admin has approved your sale."
    addNotification({
      title: 'Sale Approved',
      message: 'Super admin has approved your sale.',
      type: 'success',
      targetUserId: sale.submittedByUserId,
      actionPayload: { saleId }
    });

    if (executeVoiceCall) {
      // Moves to automated voice call verification stage
      setSales(prev => prev.map(s => s.id === saleId ? {
        ...s,
        status: 'Super Admin Approved (Voice Call Pending)',
        stage: 'Voice Verification In Progress',
        voiceCallStatus: 'Calling Client...'
      } : s));

      if (sale.leadId) {
        setLeads(prev => prev.map(l => l.id === sale.leadId ? {
          ...l,
          disposition: 'Voice Verification In Progress',
          history: [...(l.history || []), { date: todayStr, text: 'Sale approved by Super Admin. Automated Voice Agent verification initiated.' }]
        } : l));
      }
    } else {
      // Skipped by Super Admin -> moves directly to E-Sign step
      setSales(prev => prev.map(s => s.id === saleId ? {
        ...s,
        status: 'Super Admin Approved (Voice Skipped)',
        stage: 'Ready for E-Sign',
        voiceCallStatus: 'Skipped by Super Admin',
        eSignStatus: 'Ready'
      } : s));

      if (sale.leadId) {
        setLeads(prev => prev.map(l => l.id === sale.leadId ? {
          ...l,
          disposition: 'Ready for E-Sign',
          history: [...(l.history || []), { date: todayStr, text: 'Sale approved by Super Admin. Voice verification skipped by Super Admin. Direct move to Leegality E-Sign.' }]
        } : l));
      }

      addNotification({
        title: 'Ready for E-Sign',
        message: `Voice call skipped by Super Admin for ${sale.clientName}. Kindly proceed to E-Sign.`,
        type: 'info',
        targetUserId: sale.submittedByUserId,
        actionType: 'proceed_to_esign',
        actionPayload: { saleId, leadId: sale.leadId }
      });
    }
  };

  // The sale's own leadId always wins. Sales registered by hand carry no leadId, so fall back to
  // client name or phone, but only when exactly one lead matches; never guess between two leads.
  const findLeadForSale = (sale) => {
    if (sale?.leadId) return (leads || []).find(l => l.id === sale.leadId);
    const candidates = (leads || []).filter(l =>
      (sale?.clientName && (l.clientName === sale.clientName || l.contactPerson === sale.clientName || l.clientInfo?.clientName === sale.clientName)) ||
      (sale?.phone1 && (l.phone === sale.phone1 || l.clientInfo?.phone1 === sale.phone1))
    );
    return candidates.length === 1 ? candidates[0] : undefined;
  };

  // ─── e-KYC & E-Sign Trigger via Leegality (Workflow KKliSJp, through the CRM backend) ───
  // Per-client signature type for Leegality, chosen in the Sale Approval queue: exactly one of
  // 'aadhaar' | 'virtualSign', never both. Only changeable until the agreement is sent.
  const setSaleSignatureType = (saleId, signatureType) => {
    if (!['aadhaar', 'virtualSign'].includes(signatureType)) throw new Error(`Unknown signature type '${signatureType}'`);
    setSales(prev => prev.map(s => s.id === saleId ? { ...s, signatureType } : s));
  };

  const triggerEKycAndESign = async (saleId, signatureTypeOverride) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) throw new Error(`Sale with ID '${saleId}' not found`);
    // An Old Client is already in the CRM: no e-KYC or E-Sign, only the invoice once approved
    if ((sale.clientType || sale.fullClientInfo?.clientType || sale.clientInfo?.clientType) === OLD_CLIENT) {
      throw new Error('E-Sign is blocked for an Old Client: their details are already in the CRM. Only the invoice is emailed once approved.');
    }
    // Already in the Paid block with a running service: no second e-Sign until the tenure ends
    const paidBlock = eSignBlockReason(sale, sales, paidClients);
    if (paidBlock) throw new Error(paidBlock);
    // One Leegality document per sale: re-sending would create a duplicate document and spend another credit
    const canResend = ['Rejected by Client', 'Invitation Expired'].includes(sale.eSignStatus);
    if (isRealLeegalityDispatch(sale) && !canResend) {
      throw new Error(`Already sent to Leegality (Doc ID: ${sale.eSignDocumentId}). Open its Leegality status instead.`);
    }

    const matchingLead = findLeadForSale(sale);

    // Name, email, phone and tenure come from the Client Information Page
    const clientInfo = sale?.fullClientInfo || sale?.clientInfo || matchingLead?.clientInfo || {};
    const clientName = clientInfo.clientName || clientInfo.fullName || sale?.clientName;
    const phone = (clientInfo.phone1 || clientInfo.phone || sale?.phone1 || matchingLead?.phone || '').trim();
    const email = (clientInfo.email || sale?.email || matchingLead?.email || '').trim();
    const tenure = clientInfo.serviceTenure || sale?.serviceTenure;
    if (!clientName) throw new Error('Client Name is missing on the Client Information Page.');
    if (!tenure) throw new Error('Service Tenure is missing on the Client Information Page.');
    if (!email || !phone) throw new Error('Email ID and Phone Number 1 are both required on the Client Information Page.');

    const signatureType = signatureTypeOverride || sale.signatureType || null;
    const apiResult = await dispatchLeegalitySignRequest({ saleId, clientName, email, phone, serviceTenure: tenure, signatureType });

    const docId = apiResult.documentId;
    const signUrl = apiResult.invitees?.[0]?.signUrl || '';
    const leegalityMessage = (apiResult.messages || []).map(m => m.message).filter(Boolean).join(' | ') || 'request accepted';

    setSales(prev => prev.map(s => s.id === saleId ? {
      ...s,
      status: 'e-KYC & E-Sign Dispatched',
      stage: 'Awaiting Client E-Sign',
      eSignStatus: 'Dispatched',
      ...(apiResult.signatureTypes?.combo && apiResult.signatureTypes.combo !== 'both' ? { signatureType: apiResult.signatureTypes.combo } : {}),
      eSignDocumentId: docId,
      eSignUrl: signUrl,
      eSignDetails: apiResult
    } : s));

    if (sale.leadId) {
      setLeads(prev => prev.map(l => l.id === sale.leadId ? {
        ...l,
        disposition: 'Awaiting Client E-Sign',
        history: [...(l.history || []), {
          date: new Date().toISOString().split('T')[0],
          text: `Leegality e-KYC & E-Sign request created (Doc ID: ${docId}, Workflow: ${apiResult.profileId || 'KKliSJp'}${apiResult.signatureTypes?.requested?.length ? `, signature types: ${apiResult.signatureTypes.requested.join(' + ')}` : ''}). Leegality: ${leegalityMessage}`
        }]
      } : l));
    }

    addNotification({
      title: 'e-KYC & E-Sign Dispatched',
      message: `Leegality created document ${docId} for '${clientName}'. Leegality: ${leegalityMessage}`,
      type: 'success',
      targetUserId: sale.submittedByUserId,
      actionPayload: { saleId }
    });

    return { sale, apiResult };
  };

  // ─── Sale Approvals > Delete: withdraw a sent e-sign link; the sale goes back to the pending queue ───
  const deleteESignLink = async (saleId) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) throw new Error(`Sale with ID '${saleId}' not found`);
    if (currentUser?.role !== 'Super Admin') throw new Error('Only a Super Admin can delete an e-sign link.');
    const docId = sale.eSignDocumentId || sale.eSignDetails?.documentId;
    if (!docId) throw new Error('No e-sign link has been sent for this sale.');
    if (sale.eSignStatus === 'Completed') throw new Error('The client has already signed; the e-sign link cannot be deleted.');

    const res = await deleteLeegalityESign(docId);
    const todayStr = new Date().toISOString().split('T')[0];
    setSales(prev => prev.map(s => s.id === saleId ? {
      ...s,
      status: 'Pending Super Admin Review',
      stage: 'Under Review by Super Admin',
      eSignStatus: 'Link Deleted',
      eSignDocumentId: null,
      eSignUrl: '',
      eSignDetails: null,
      deletedESignLinks: [...(s.deletedESignLinks || []), { documentId: docId, deletedAt: res.deletedAt, deletedBy: res.deletedBy || currentUser?.name }]
    } : s));
    if (sale.leadId) {
      setLeads(prev => prev.map(l => l.id === sale.leadId ? {
        ...l,
        disposition: 'Under Review by Super Admin',
        history: [...(l.history || []), { date: todayStr, text: `E-sign link (Leegality Doc ID: ${docId}) deleted by ${currentUser?.name || 'Super Admin'}. e-KYC & E-Sign can be sent again from Sale Approvals.` }]
      } : l));
    }
    addNotification({
      title: 'E-Sign Link Deleted',
      message: `The e-sign link for '${sale.clientName}' (Doc ID: ${docId}) was deleted on Leegality.`,
      type: 'info',
      targetUserId: sale.submittedByUserId,
      actionPayload: { saleId }
    });
    return res;
  };

  // ─── Live Leegality status; a deal is finalized only when Leegality reports COMPLETED ───
  const refreshESignStatus = async (saleId, documentIdOverride = null) => {
    const sale = sales.find(s => s.id === saleId);
    const documentId = documentIdOverride || sale?.eSignDocumentId;
    if (!documentId) throw new Error('This sale has no Leegality document yet.');

    const details = await getLeegalityDocumentStatus(documentId);
    const signer = (details.invitations || []).find(i => i.inviteeType !== 'APPROVER') || details.invitations?.[0] || {};

    if (sale && details.documentStatus === 'COMPLETED' && sale.eSignStatus !== 'Completed') {
      const record = details.crmRecord || sale.eSignDetails || {};
      completeESignProcess(saleId, {
        ...record,
        documentId,
        date1: record.date1,
        signedAt: signer.signDate || details.completionDate,
        signedBy: signer.name,
        serviceTenure: record.serviceTenure,
        status: 'Completed on Leegality',
        usedSignatureType: signer.usedSignatureType,
        signatureStamps: record.signatureStamps,
        signUrl: signer.signUrl
      });
    } else if (sale && (signer.rejected || signer.expired) && sale.eSignStatus !== 'Completed') {
      setSales(prev => prev.map(s => s.id === saleId ? {
        ...s,
        eSignStatus: signer.rejected ? 'Rejected by Client' : 'Invitation Expired',
        stage: signer.rejected ? 'Client Rejected E-Sign' : 'E-Sign Invitation Expired'
      } : s));
    }
    return details;
  };

  // ─── Yellow → Green without anyone opening the status modal ─────────────
  // Leegality's webhook needs a public HTTPS URL, so poll the sales that are waiting on the client instead.
  // The interval reads the latest sales and refresh function through refs, since both change every render.
  const salesRef = useRef(sales);
  const refreshESignStatusRef = useRef(refreshESignStatus);
  salesRef.current = sales;
  refreshESignStatusRef.current = refreshESignStatus;

  useEffect(() => {
    // The Leegality status endpoint is Super Admin-only on the backend
    if (!authToken || currentUser?.role !== 'Super Admin') return;
    const pollAwaitingClient = async () => {
      for (const s of salesRef.current.filter(x => getEKycLight(x) === 'yellow' && x.eSignDocumentId)) {
        try {
          await refreshESignStatusRef.current(s.id);
        } catch (err) {
          console.warn(`Leegality status check failed for sale ${s.id}:`, err.message);
        }
      }
    };
    pollAwaitingClient();
    const timer = setInterval(pollAwaitingClient, 60000);
    return () => clearInterval(timer);
  }, [authToken, currentUser?.role]);

  // ─── Automated Voice Call Completion ────────────────────────────────────
  const completeVoiceCallVerification = (saleId) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    const todayStr = new Date().toISOString().split('T')[0];

    setSales(prev => prev.map(s => s.id === saleId ? {
      ...s,
      status: 'Verified (Ready for E-Sign)',
      stage: 'Verification Completed',
      voiceCallStatus: 'Completed / Verified',
      eSignStatus: 'Ready'
    } : s));

    if (sale.leadId) {
      setLeads(prev => prev.map(l => l.id === sale.leadId ? {
        ...l,
        disposition: 'Ready for E-Sign',
        history: [...(l.history || []), { date: todayStr, text: 'Automated Voice Agent verification completed successfully. Proceed to Leegality E-Sign.' }]
      } : l));
    }

    // Specification: "If the AI Call is completed: A pop-up appears in the CRM stating, 'Client details got verified, kindly proceed to E-Sign' (this notification will also remain in the notification bar)."
    addNotification({
      title: 'Client Verified',
      message: 'Client details got verified, kindly proceed to E-Sign',
      type: 'success',
      targetUserId: sale.submittedByUserId,
      actionType: 'proceed_to_esign',
      actionPayload: { saleId, leadId: sale.leadId }
    });
  };

  // ─── Leegality E-Sign Completion (Fills Dedicated E-Sign Block) ──────────
  const completeESignProcess = (saleId, eSignDetails = {}) => {
    const sale = sales.find(s => s.id === saleId);
    if (!sale) return;
    const todayStr = new Date().toISOString().split('T')[0];

    // Only called once Leegality reports the document COMPLETED (see refreshESignStatus)
    const docId = eSignDetails.documentId;
    if (!docId) return;

    setSales(prev => prev.map(s => s.id === saleId ? {
      ...s,
      status: 'E-Signed & Converted',
      stage: 'Deal Finalized & Active',
      eSignStatus: 'Completed',
      eSignDocumentId: docId,
      eSignedAt: eSignDetails.signedAt,
      eSignDetails: { ...eSignDetails, verifiedByLeegality: true }
    } : s));

    // Green light: the lead moves into the Paid / Converted block
    const paidLead = findLeadForSale(sale);
    if (paidLead) {
      setLeads(prev => prev.map(l => l.id === paidLead.id ? {
        ...l,
        disposition: 'Paid / Converted',
        eSignCompleted: true,
        history: [...(l.history || []), { date: todayStr, text: `Leegality reports document ${docId} COMPLETED (signed ${eSignDetails.signedAt || 'date not returned'}). Service Tenure: ${eSignDetails.serviceTenure || sale.serviceTenure}. Date 1: ${eSignDetails.date1}.` }]
      } : l));
    }

    // Build the completed E-Sign registry record to fill the dedicated E-Sign block
    const clientInfo = sale.fullClientInfo || sale.clientInfo || {};
    const matchingLead = paidLead;
    const tenure = eSignDetails.serviceTenure || sale.serviceTenure || clientInfo.serviceTenure || matchingLead?.clientInfo?.serviceTenure || '';
    const clientName = clientInfo.clientName || sale.clientName || '';
    const panNumber = sale.panNumber || clientInfo.panNumber || '';
    const grossVal = sale.amount || (sale.grossSales ? '₹' + sale.grossSales : '');
    const date1Val = eSignDetails.date1 || '';

    const newRecord = {
      id: 'esign-' + Date.now(),
      saleId: sale.id,
      leadId: sale.leadId,
      documentId: docId,
      clientName,
      clientPrefix: clientInfo.clientPrefix || '',
      panNumber,
      phone: sale.phone1 || clientInfo.phone1 || '',
      email: sale.email || clientInfo.email || '',
      serviceName: sale.serviceOpted || clientInfo.serviceName || '',
      serviceTenure: tenure,
      grossSales: grossVal,
      netSales: sale.netSales || '',
      gst: sale.gst || '',
      date1: date1Val,
      confirmedAt: eSignDetails.signedAt,
      verifiedByLeegality: true,
      usedSignatureType: eSignDetails.usedSignatureType || '',
      status: 'Completed on Leegality',
      signerOfficer: (() => {
        const sig = getPrimarySignatory();
        return {
          name: sig?.signerName || 'Authorized Signatory',
          designation: sig?.designation || 'Principal Officer',
          sebiReg: sig?.sebiReg || 'EMP-001',
          entity: sig?.entity || 'Astra CRM Enterprise',
          eSignStatus: (eSignDetails.signatureStamps || []).length ? `Affixed in ${eSignDetails.signatureStamps.length} places` : 'Not affixed',
          signatureMarked: (eSignDetails.signatureStamps || []).length > 0
        };
      })(),
      clientSigner: {
        name: clientName,
        eSignStatus: eSignDetails.usedSignatureType || 'Signed on Leegality',
        signatureMarked: true
      },
      documentsInterlinked: [
        'Document 1: Most Important Terms & Conditions (MITC) - Image 1 Ref',
        'Document 2: Terms and Conditions Agreement (Page 14 of 14) - Image 2 Ref'
      ],
      signatureStamps: eSignDetails.signatureStamps || [],
      apiGateway: 'POST https://app1.leegality.com/api/v3.0/sign/request (via CRM backend)'
    };

    setESignRecords(prev => {
      const filtered = prev.filter(r => r.saleId !== sale.id && r.documentId !== docId);
      return [newRecord, ...filtered];
    });

    // Store the client in the Paid block; their service tenure starts on the e-sign date
    const paidClient = buildPaidClient({ sale, clientInfo, lead: matchingLead, eSignRecord: newRecord, signedAt: eSignDetails.signedAt });
    setPaidClients(prev => [paidClient, ...prev.filter(p => p.saleId !== sale.id && p.documentId !== docId)]);

    addNotification({
      title: 'E-Sign Completed',
      message: `Agreement digitally signed via Leegality for '${sale.clientName}'. Deal successfully converted!`,
      type: 'success',
      targetUserId: sale.submittedByUserId,
      actionPayload: { saleId }
    });
  };

  const deleteESignRecord = (recordId) => {
    setESignRecords(prev => prev.filter(r => r.id !== recordId));
  };

  // ─── Paid Block: service tenure expiry ──────────────────────────────────
  // Checked on load and hourly, so a record flips to "Service Expired" the day its tenure ends and is
  // disabled in the Telegram Control Block (segments cleared). The server does the same on its own
  // (backend/service_expiry.py, which also sends the Service Expiry Email), so this only keeps the
  // screen current. The interval calls the latest check through a ref, since paidClients and leads change every render.
  const expireServicesRef = useRef(null);
  expireServicesRef.current = () => {
    const today = todayKey();
    const stillTicked = paidClients.filter(p => p.status === PAID_STATUS_EXPIRED && Array.isArray(p.segments) && p.segments.length);
    if (stillTicked.length) {
      const ids = new Set(stillTicked.map(p => p.id));
      setPaidClients(prev => prev.map(p => ids.has(p.id) ? disableTelegram(p, today) : p));
    }
    const ending = paidClients.filter(p => p.status !== PAID_STATUS_EXPIRED && isTenureOver(p, today));
    if (ending.length === 0) return;

    const endingIds = new Set(ending.map(p => p.id));
    setPaidClients(prev => prev.map(p => endingIds.has(p.id) ? { ...disableTelegram(p, today), status: PAID_STATUS_EXPIRED, expiredAt: today } : p));

    const leadIds = new Set(ending.map(p => p.leadId).filter(Boolean));
    if (leadIds.size) {
      setLeads(prev => prev.map(l => {
        if (!leadIds.has(l.id)) return l;
        const p = ending.find(x => x.leadId === l.id);
        return { ...l, history: [...(l.history || []), { date: today, text: `Service Expired: ${p.serviceName} (${p.serviceTenure}) ended on ${p.serviceEndDate}.` }] };
      }));
    }

    ending.forEach(p => addNotification({
      title: 'Service Expired',
      message: `${p.clientName}'s ${p.serviceName} service (${p.serviceTenure}) ended on ${p.serviceEndDate}.`,
      type: 'warning',
      targetUserId: p.submittedByUserId,
      actionPayload: { saleId: p.saleId, leadId: p.leadId }
    }));
  };

  useEffect(() => {
    expireServicesRef.current();
    const timer = setInterval(() => expireServicesRef.current(), 60 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);

  // Clients added before segments existed start with the boxes for their service ticked.
  // A saved list (even an empty one) is left alone, so manual unticks are kept.
  useEffect(() => {
    if (!paidClients.some(p => !Array.isArray(p.segments))) return;
    setPaidClients(prev => prev.map(p => (Array.isArray(p.segments) ? p : { ...p, segments: defaultSegmentsForService(p.serviceName) })));
  }, [paidClients]);

  // Telegram Control Block: turn one trading segment (NSE/MCX/BSE derivatives, equity) on or off for a client
  // Expired clients stay disabled: their boxes cannot be ticked again.
  const togglePaidClientSegment = (paidId, segment) => {
    setPaidClients(prev => prev.map(p => {
      if (p.id !== paidId || p.status === PAID_STATUS_EXPIRED || isTenureOver(p)) return p;
      const current = Array.isArray(p.segments) ? p.segments : [];
      const segments = current.some(s => sameSegment(s, segment)) ? current.filter(s => !sameSegment(s, segment)) : [...current, segment];
      return { ...p, segments };
    }));
  };

  // Select All / Deselect All in the Telegram Control Block: turn segments on or off for many clients at once.
  // `ids` limits it to those clients (the listed ones); expired clients are never changed.
  const setPaidClientsSegments = (ids, segmentsToSet, on) => {
    const only = new Set(ids);
    setPaidClients(prev => prev.map(p => {
      if (!only.has(p.id) || p.status === PAID_STATUS_EXPIRED || isTenureOver(p)) return p;
      const current = Array.isArray(p.segments) ? p.segments : [];
      const has = (list, seg) => list.some(s => sameSegment(s, seg));
      const segments = on
        ? [...current, ...segmentsToSet.filter(s => !has(current, s))]
        : current.filter(s => !has(segmentsToSet, s));
      return segments.length === current.length ? p : { ...p, segments };
    }));
  };

  const deletePaidClient = (paidId) => {
    setPaidClients(prev => prev.filter(p => p.id !== paidId));
    if (authToken && isBackendEnabled() && !serverSyncActive) {
      fetch(`${API_BASE_URL}/paid-clients/${encodeURIComponent(paidId)}`, { method: 'DELETE', headers: authHeaders() })
        .catch(() => console.warn('Paid client delete did not reach the server; Telegram trade calls may still reach them.'));
    }
  };

  // ─── Paid Block ↔ server: the Telegram trade-call bots send SMS to the server copy ──
  const isAdminSession = ['Super Admin', 'Admin'].includes(currentUser?.role);

  // Pull clients other browsers synced (and drop ones deleted elsewhere), then push ours below
  useEffect(() => {
    if (!authToken || !isAdminSession || !isBackendEnabled() || serverSyncActive) return;
    let cancelled = false;
    fetch(`${API_BASE_URL}/paid-clients`, { headers: authHeaders() })
      .then(res => (res.ok ? res.json() : null))
      .then(body => {
        if (cancelled || !body || !Array.isArray(body.clients)) return;
        const deleted = new Set(body.deletedIds || []);
        setPaidClients(prev => {
          const kept = prev.filter(p => !deleted.has(p.id));
          const known = new Set(kept.map(p => p.id));
          const missing = body.clients.filter(c => c && !known.has(c.id));
          return missing.length || kept.length !== prev.length ? [...kept, ...missing] : prev;
        });
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [authToken, isAdminSession]);

  useEffect(() => {
    if (!authToken || !isAdminSession || !isBackendEnabled() || serverSyncActive || paidClients.length === 0) return;
    const timer = setTimeout(() => {
      fetch(`${API_BASE_URL}/paid-clients/sync`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ clients: paidClients }) })
        .then(res => { if (!res.ok) console.warn('Paid clients sync failed:', res.status); })
        .catch(() => console.warn('Paid clients sync failed: server unreachable.'));
    }, 1500);
    return () => clearTimeout(timer);
  }, [paidClients, authToken, isAdminSession]);


  // Custom Roles
  const addCustomRole = async (roleData) => {
    try {
      const res = await fetch(`${API_BASE_URL}/custom-roles`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(roleData)
      });
      if (res.ok) { refreshData(); return; }
    } catch (err) {}

    const newRole = {
      id: 'cr-' + Date.now(),
      ...roleData
    };
    setCustomRoles(prev => [...prev, newRole]);
    return { success: true };
  };

  const deleteCustomRole = async (roleId) => {
    try {
      await fetch(`${API_BASE_URL}/custom-roles/${roleId}`, {
        method: 'DELETE',
        headers: authHeaders()
      });
    } catch (err) {}

    setCustomRoles(prev => prev.filter(cr => cr.id !== roleId));
    return { success: true };
  };

  // Block 4: Lead Requests & File / Granular Operations
  const submitLeadRequest = (language, quantity, note = '') => {
    const todayStr = new Date().toISOString().split('T')[0];
    const newReq = {
      id: 'req-' + Math.floor(100 + Math.random() * 900),
      requestedByUserId: currentUser?.id || 'usr-5',
      requestedByName: currentUser?.name || 'Executive User',
      role: currentUser?.role || 'Executive',
      team: 'Sales Team',
      language: language || 'English',
      quantity: parseInt(quantity, 10) || 20,
      date: todayStr,
      status: 'Pending',
      note: note
    };
    setLeadRequests(prev => [newReq, ...prev]);
    return newReq;
  };

  /**
   * Assign `quantity` unassigned leads of `language` to one user. Hosted: done by the server in one step and
   * awaited, so the answer is final (success with the exact count, or the reason nothing was assigned); the new
   * owners are then pulled straight away. Local development without a server keeps the in-browser version.
   * @returns {Promise<{success, assigned, remainingUnassigned, error?}>}
   */
  const allocateLeadsByLanguage = async (language, quantity, targetUserId, { requestId, sourceFile } = {}) => {
    if (!serverSyncActive) {
      const result = assignLeadsByLanguage(language, quantity, targetUserId, sourceFile || '');
      if (result?.success && requestId) setLeadRequests(prev => prev.filter(r => r.id !== requestId));
      return result;
    }
    let res;
    try {
      res = await fetch(`${API_BASE_URL}/leads/assign-by-language`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify({ language, quantity: Number(quantity), targetUserId, requestId: requestId || null, sourceFile: sourceFile || null }),
      });
    } catch {
      return { success: false, assigned: 0, error: 'Could not reach the server, so nothing was assigned. Check the internet connection and try again.' };
    }
    if (!res.ok) {
      const fallback = res.status === 401 ? 'Your sign-in has expired, so nothing was assigned. Please sign in again.'
        : `The server could not assign the leads (error ${res.status}). Nothing was assigned.`;
      return { success: false, assigned: 0, error: await readErrorDetail(res, fallback) };
    }
    const body = await res.json();
    if (requestId) setLeadRequests(prev => prev.filter(r => r.id !== requestId));
    syncControlRef.current?.pullNow();
    return { success: true, ...body };
  };

  // ─── Unassigned lead pool (server-side) ────────────────────────────────────
  // {total, byLanguage: {language (lower case): count}, loaded}. Refreshed when a lead screen asks, after every
  // change to the browser's lead list (an allocation shows up there) and every 30 s while a lead screen is open.
  const [leadPool, setLeadPool] = useState({ total: 0, byLanguage: {}, loaded: false });
  const leadPoolUsers = useRef(0);
  const refreshLeadPool = async () => {
    if (!serverSyncActive) return null;
    try {
      const res = await fetch(`${API_BASE_URL}/leads/pool`, { headers: authHeaders() });
      if (!res.ok) return null;
      const body = await res.json();
      const next = { total: body.total || 0, newLeads: body.newLeads || 0, byLanguage: body.byLanguage || {}, loaded: true };
      setLeadPool(next);
      return next;
    } catch {
      return null;
    }
  };
  const refreshLeadPoolRef = useRef(refreshLeadPool);
  refreshLeadPoolRef.current = refreshLeadPool;
  /** For screens showing pool counts: keeps them fresh while mounted. Returns a function to call on unmount. */
  const watchLeadPool = () => {
    leadPoolUsers.current += 1;
    refreshLeadPoolRef.current();
    return () => { leadPoolUsers.current -= 1; };
  };
  useEffect(() => {
    if (!serverSyncActive) return undefined;
    const timer = setInterval(() => {
      if (leadPoolUsers.current > 0 && document.visibilityState === 'visible') refreshLeadPoolRef.current();
    }, 30000);
    return () => clearInterval(timer);
  }, [serverSyncActive]);
  useEffect(() => {
    if (!serverSyncActive || leadPoolUsers.current <= 0) return undefined;
    const t = setTimeout(() => refreshLeadPoolRef.current(), 800);
    return () => clearTimeout(t);
  }, [leads, serverSyncActive]);

  const UPLOAD_CHUNK = 2000;
  /**
   * Bulk Upload on the server: rows [{contactPerson, phone, language}] sent in chunks; the server checks every
   * number against all leads and Master Data. onProgress(done, total). Returns {added, results, error?} with one
   * result per row ({status: 'added'|'duplicate'|'failed', reason?}); on an error, results cover the rows sent so far.
   */
  const uploadBulkLeads = async (rows, fileName, onProgress) => {
    if (!serverSyncActive) {
      const added = addBulkLeads(rows, fileName);
      return { added: added.length, results: rows.map(() => ({ status: 'added' })) };
    }
    const results = [];
    let added = 0;
    for (let i = 0; i < rows.length; i += UPLOAD_CHUNK) {
      const chunk = rows.slice(i, i + UPLOAD_CHUNK);
      let res;
      try {
        res = await fetch(`${API_BASE_URL}/leads/bulk-upload`, {
          method: 'POST', headers: authHeaders(), body: JSON.stringify({ fileName, rows: chunk }),
        });
      } catch {
        return { added, results, error: `Could not reach the server after ${i.toLocaleString()} of ${rows.length.toLocaleString()} rows. The rows before that are saved; upload the rest again (saved ones will show as duplicates).` };
      }
      if (!res.ok) {
        const detail = await readErrorDetail(res, `The server refused the upload (error ${res.status}).`);
        return { added, results, error: `${detail} ${i.toLocaleString()} of ${rows.length.toLocaleString()} rows were processed before this.` };
      }
      const body = await res.json();
      added += body.added || 0;
      results.push(...(body.results || []));
      onProgress?.(Math.min(i + UPLOAD_CHUNK, rows.length), rows.length);
    }
    refreshLeadPool();
    return { added, results };
  };

  /** One page of Master Data: {items, total, all}. Hosted only; the demo mode filters the local list. */
  const fetchMasterRecords = async ({ q = '', offset = 0, limit = 100 } = {}) => {
    if (!serverSyncActive) {
      const needle = q.trim().toLowerCase();
      const hits = masterRecords.filter(m => !needle || [m.contactPerson, m.phone, m.language].some(v => String(v || '').toLowerCase().includes(needle)));
      return { items: hits.slice(offset, offset + limit), total: hits.length, all: masterRecords.length };
    }
    const res = await fetch(`${API_BASE_URL}/master-records?q=${encodeURIComponent(q)}&offset=${offset}&limit=${limit}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load Master Data (error ${res.status}).`));
    return res.json();
  };

  /** The pool's leads per uploaded file and day: [{name, day, count}] ([] in the demo mode, where the list has them). */
  const fetchPoolFiles = async () => {
    if (!serverSyncActive) return [];
    const res = await fetch(`${API_BASE_URL}/leads/pool/files`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load the uploaded files (error ${res.status}).`));
    return (await res.json()).files || [];
  };

  /** Unassigned leads of one uploaded file per language: {total, byLanguage: {language (lower case): count}}. */
  const fetchPoolFileLanguages = async (file) => {
    if (!serverSyncActive) {
      const byLanguage = {};
      let total = 0;
      leads.forEach(l => {
        if (!isUnassignedLead(l) || (l.sourceFileName || l.sourceFile || l.batchName || '') !== file) return;
        const k = (l.language || '').trim().toLowerCase();
        byLanguage[k] = (byLanguage[k] || 0) + 1;
        total += 1;
      });
      return { total, byLanguage };
    }
    const res = await fetch(`${API_BASE_URL}/leads/pool/file-languages?file=${encodeURIComponent(file)}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load the file's unassigned leads (error ${res.status}).`));
    const body = await res.json();
    return { total: body.total || 0, byLanguage: body.byLanguage || {} };
  };

  /** Unassigned leads of one uploaded file from the server: {items, total} or, with idsOnly, {ids, total}. */
  const fetchPoolFileLeads = async (params) => {
    if (!serverSyncActive) return params?.idsOnly ? { ids: [], total: 0 } : { items: [], total: 0 };
    const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '').map(([k, v]) => [k, String(v)]));
    const res = await fetch(`${API_BASE_URL}/leads/pool/leads?${query}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load the file's unassigned leads (error ${res.status}).`));
    return res.json();
  };

  /** Leads > Unassigned Leads: one page of unassigned leads (file, upload days from..to, search) with the files
   *  overview: {items, total, files: [{name, count, firstDay, lastDay}], poolTotal}; with idsOnly, {ids, total}. */
  const fetchUnassignedLeads = async ({ file = '', start = '', end = '', q = '', offset = 0, limit = 50, idsOnly = false } = {}) => {
    if (!serverSyncActive) {
      const fileOf = (l) => l.sourceFileName || l.sourceFile || l.batchName || 'Unknown file';
      const pool = leads.filter(isUnassignedLead);
      const filesMap = new Map();
      pool.forEach(l => {
        const name = fileOf(l);
        const day = String(l.uploadedAt || '').slice(0, 10);
        const f = filesMap.get(name) || { name, count: 0, firstDay: day, lastDay: day };
        f.count += 1;
        if (day && (!f.firstDay || day < f.firstDay)) f.firstDay = day;
        if (day > (f.lastDay || '')) f.lastDay = day;
        filesMap.set(name, f);
      });
      const needle = q.trim().toLowerCase();
      const hits = pool.filter(l => {
        const day = String(l.uploadedAt || '').slice(0, 10);
        if (file && fileOf(l) !== file) return false;
        if ((start || end) && (!day || (start && day < start) || (end && day > end))) return false;
        return !needle || JSON.stringify(l).toLowerCase().includes(needle);
      });
      if (idsOnly) return { ids: hits.map(l => l.id), total: hits.length };
      const files = [...filesMap.values()].sort((a, b) => (b.lastDay || '').localeCompare(a.lastDay || '') || b.name.localeCompare(a.name));
      return { items: hits.slice(offset, offset + limit), total: hits.length, files, poolTotal: pool.length };
    }
    const query = new URLSearchParams({ file, start, end, q, offset: String(offset), limit: String(limit), ...(idsOnly ? { idsOnly: 'true' } : {}) });
    const res = await fetch(`${API_BASE_URL}/leads/unassigned?${query}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load the unassigned leads (error ${res.status}).`));
    return res.json();
  };

  /** Assign picked unassigned leads to one user, 5,000 per call (the server maximum; each re-checked there).
   *  Returns {assigned, skipped} or {error, assigned, skipped} with what was done before the error. */
  const assignUnassignedLeads = async (leadIds, targetUserId, onProgress) => {
    const ids = [...new Set(leadIds)];
    if (!serverSyncActive) {
      const result = await granularReassignLeads(ids, targetUserId, onProgress);
      return result?.error ? { error: result.error, assigned: 0, skipped: 0 } : { assigned: ids.length, skipped: 0 };
    }
    let assigned = 0;
    let skipped = 0;
    const CHUNK = 5000;   // the server's maximum per call: fewer calls, fewer assignment-file records
    try {
      for (let i = 0; i < ids.length; i += CHUNK) {
        let res;
        try {
          res = await fetch(`${API_BASE_URL}/leads/unassigned/assign`, {
            method: 'POST', headers: authHeaders(), body: JSON.stringify({ leadIds: ids.slice(i, i + CHUNK), targetUserId }),
          });
        } catch {
          return { error: `Could not reach the server after ${assigned.toLocaleString('en-IN')} of ${ids.length.toLocaleString('en-IN')} leads were assigned.`, assigned, skipped };
        }
        if (!res.ok) {
          return { error: await readErrorDetail(res, `The server refused the assignment (error ${res.status}).`), assigned, skipped };
        }
        const body = await res.json();
        assigned += body.assigned || 0;
        skipped += body.skipped || 0;
        onProgress?.(Math.min(i + CHUNK, ids.length), ids.length);
      }
      return { assigned, skipped };
    } finally {
      if (assigned) {
        syncControlRef.current?.pullNow();   // the new owner's leads come to browsers through the normal sync
        refreshLeadPool();
      }
    }
  };

  /** Whether a number is already a lead or Master Data record (server-side when hosted). */
  const phoneAlreadyKnown = async (phone) => {
    const digits = (p) => String(p ?? '').replace(/[^0-9]/g, '').slice(-10);
    if (!serverSyncActive) {
      const key = digits(phone);
      return masterRecords.some(m => digits(m.phone) === key) || leads.some(l => digits(l.phone) === key);
    }
    const res = await fetch(`${API_BASE_URL}/leads/phone-exists?phone=${encodeURIComponent(phone)}`, { headers: authHeaders() });
    if (!res.ok) throw new Error(await readErrorDetail(res, 'Could not check the number with the server.'));
    return !!(await res.json()).exists;
  };

  const fulfillLeadRequest = async (requestId, quantity, targetUserId, language) => {
    const reqQty = parseInt(quantity, 10) || 0;
    if (!targetUserId || !language || reqQty <= 0) {
      return { assigned: 0, requested: reqQty, error: 'Pick a user and a quantity first.' };
    }
    // As many as are free, up to the request (the server re-checks under its lock)
    const langKey = language.trim().toLowerCase();
    let free;
    if (serverSyncActive) {
      const pool = await refreshLeadPool();
      if (!pool) return { assigned: 0, requested: reqQty, error: 'Could not reach the server, so nothing was assigned. Try again.' };
      free = langKey === 'all' ? pool.total : (pool.byLanguage[langKey] || 0);
    } else {
      free = leads.reduce((n, l) => n + (isUnassignedLead(l) && (langKey === 'all' || (l.language || '').trim().toLowerCase() === langKey) ? 1 : 0), 0);
    }
    const qty = Math.min(reqQty, free);
    if (qty <= 0) return { assigned: 0, requested: reqQty, error: `There are no unassigned ${language} leads left.` };
    const result = await allocateLeadsByLanguage(language, qty, targetUserId, { requestId });
    return { assigned: result.success ? result.assigned : 0, requested: reqQty, error: result.success ? undefined : result.error };
  };

  const discardLeadRequest = (requestId) => {
    setLeadRequests(prev => prev.filter(r => r.id !== requestId));
  };

  const deleteAssignmentFiles = (instanceIds) => {
    const idsToDelete = Array.isArray(instanceIds) ? instanceIds : [instanceIds];
    
    // Find all lead IDs linked to these instances
    const targetInstances = assignmentInstances.filter(i => idsToDelete.includes(i.id));
    const leadIdsToRemove = targetInstances.flatMap(i => i.leadIds || []);

    // Remove instances
    setAssignmentInstances(prev => prev.filter(i => !idsToDelete.includes(i.id)));

    // Remove associated leads if any
    if (leadIdsToRemove.length > 0) {
      setLeads(prev => prev.filter(l => !leadIdsToRemove.includes(l.id)));
    }
  };

  const reassignAssignmentFile = (instanceId, targetUserId) => {
    const targetUser = users.find(u => u.id === targetUserId);
    if (!targetUser) return;
    const todayStr = new Date().toISOString().split('T')[0];

    setAssignmentInstances(prev => prev.map(inst => {
      if (inst.id === instanceId) {
        // Reassign all leads in this instance
        if (inst.leadIds && inst.leadIds.length > 0) {
          setLeads(lPrev => lPrev.map(l => {
            if (inst.leadIds.includes(l.id)) {
              return {
                ...l,
                assignedToId: targetUser.id,
                assigned_user_id: targetUser.id,
                assignedToName: targetUser.name,
                assignedToEmail: targetUser.email || '',
                assignedToRole: targetUser.role || 'Executive',
                isUnassigned: false,
                history: [...(l.history || []), { date: todayStr, text: `Batch assignment file reassigned to ${targetUser.name} by Super Admin` }]
              };
            }
            return l;
          }));
        }
        return { ...inst, assignedToId: targetUser.id, assignedToName: targetUser.name };
      }
      return inst;
    }));
  };

  // Leads of the server-side pool are not in this browser: they are changed with the server's own endpoints
  // (in chunks), the rest through the normal sync. Returns a promise of {error?}.
  const poolLeadIdsOf = (ids) => {
    if (!serverSyncActive) return [];
    const local = new Set(leads.map(l => l.id));
    return ids.filter(id => !local.has(id));
  };
  const sendPoolLeadChange = async (path, method, ids, extra = {}, onProgress) => {
    for (let i = 0; i < ids.length; i += 2000) {
      let res;
      try {
        res = await fetch(`${API_BASE_URL}/leads/${path}`, {
          method, headers: authHeaders(), body: JSON.stringify({ leadIds: ids.slice(i, i + 2000), ...extra }),
        });
      } catch {
        return { error: `Could not reach the server after ${i.toLocaleString()} of ${ids.length.toLocaleString()} unassigned leads.` };
      }
      if (!res.ok) return { error: await readErrorDetail(res, `The server refused the change (error ${res.status}) after ${i.toLocaleString()} of ${ids.length.toLocaleString()} unassigned leads.`) };
      onProgress?.(Math.min(i + 2000, ids.length), ids.length);
    }
    syncControlRef.current?.pullNow();
    refreshLeadPool();
    return {};
  };

  const granularReassignLeads = async (leadIds, targetUserId, onProgress) => {
    const targetUser = users.find(u => u.id === targetUserId);
    if (!targetUser) return { error: 'That user was not found.' };
    const ids = Array.isArray(leadIds) ? leadIds : [leadIds];
    const todayStr = new Date().toISOString().split('T')[0];
    const pooled = poolLeadIdsOf(ids);
    const idSet = new Set(ids);

    setLeads(prev => prev.map(l => {
      if (idSet.has(l.id)) {
        return {
          ...l,
          assignedToId: targetUser.id,
          assigned_user_id: targetUser.id,
          assignedToName: targetUser.name,
          assignedToEmail: targetUser.email || '',
          assignedToRole: targetUser.role || 'Executive',
          history: [...(l.history || []), { date: todayStr, text: `Granularly reassigned to ${targetUser.name} by Super Admin` }]
        };
      }
      return l;
    }));

    // Update assignmentInstances to remove reassigned lead IDs from their source instance file
    setAssignmentInstances(prev => prev.map(inst => {
      if (inst.leadIds && inst.leadIds.some(id => idSet.has(id))) {
        const remainingLeadIds = inst.leadIds.filter(id => !idSet.has(id));
        return {
          ...inst,
          leadIds: remainingLeadIds,
          quantity: remainingLeadIds.length,
          totalLeads: remainingLeadIds.length
        };
      }
      return inst;
    }));
    return pooled.length ? sendPoolLeadChange('granular-reassign', 'POST', pooled, { targetUserId }, onProgress) : {};
  };

  const granularDeleteLeads = async (leadIds, onProgress) => {
    const ids = Array.isArray(leadIds) ? leadIds : [leadIds];
    const pooled = poolLeadIdsOf(ids);
    const idSet = new Set(ids);
    setLeads(prev => prev.filter(l => !idSet.has(l.id)));

    // Update assignmentInstances to remove deleted lead IDs from their instance file
    setAssignmentInstances(prev => prev.map(inst => {
      if (inst.leadIds && inst.leadIds.some(id => idSet.has(id))) {
        const remainingLeadIds = inst.leadIds.filter(id => !idSet.has(id));
        return {
          ...inst,
          leadIds: remainingLeadIds,
          quantity: remainingLeadIds.length,
          totalLeads: remainingLeadIds.length
        };
      }
      return inst;
    }));
    return pooled.length ? sendPoolLeadChange('granular-delete', 'DELETE', pooled, {}, onProgress) : {};
  };

  return (
    <CRMContext.Provider value={useCRMStore({
      authToken,
      authUser,
      canSwitchProfiles,
      currentUser,
      simulatedRole,
      setSimulatedRole,
      switchUser,
      loginError,
      handleLogin,
      handleLogout,
      users,
      leads,
      sales,
      dispositions,
      customRoles,
      leadRequests,
      assignmentInstances,
      themeMode,
      setThemeMode,
      accentColor,
      setAccentColor,
      addUser,
      updateUser,
      toggleUserStatus,
      changeUserPassword,
      addDisposition,
      updateDisposition,
      deleteDisposition,
      updateLeadDisposition,
      saveClientInformation,
      reassignLeads,
      reassignLeadsFiltered,
      deleteUser,
      purgeAllData,
      registerSale,
      approveSale,
      rejectSale,
      addCustomRole,
      deleteCustomRole,
      addLead,
      addBulkLeads,
      masterRecords,
      addMasterRecords,
      fetchMasterRecords,
      fetchPoolFiles,
      fetchPoolFileLeads,
      fetchPoolFileLanguages,
      phoneAlreadyKnown,
      uploadBulkLeads,
      leadPool,
      refreshLeadPool,
      watchLeadPool,
      assignLeadsByLanguage,
      submitLeadRequest,
      fulfillLeadRequest,
      allocateLeadsByLanguage,
      fetchUnassignedLeads,
      assignUnassignedLeads,
      syncProblem,
      auditLogsAccess,
      discardLeadRequest,
      deleteAssignmentFiles,
      reassignAssignmentFile,
      granularReassignLeads,
      granularDeleteLeads,
      documentTypes,
      addDocumentType,
      updateDocumentType,
      deleteDocumentType,
      uploadUserDocument,
      deleteUserDocument,
      downloadUserDocument,
      userCustomFields,
      addUserCustomField,
      updateUserCustomField,
      deleteUserCustomField,
      userShortcutSettings,
      isShortcutEnabled,
      setUserShortcut,
      toggleUserShortcut,
      // ─── IP Restriction ─────────────────────────────────────
      detectedIP,
      ipDetecting,
      prefetchIP,
      getUserAllowedIPs,
      resetUserIPs,
      addIPToUser,
      // ─── Feature Access & Permissions Management ────────────
      CRM_FEATURES,
      FEATURE_CATEGORIES,
      PERMISSION_ROLES,
      permissionRole,
      rolePermissions,
      hasPermission,
      roleHasPermission,
      updateRolePermission,
      setRoleFeatures,
      grantAllRolePermissions,
      revokeOptionalRolePermissions,
      resetRolePermissions,
      getRolePermissionCount,
      // ─── Services Master (Super Admin) ──────────────────────
      services,
      addService,
      updateService,
      deleteService,
      // ─── Voice Agent Settings ───────────────────────────────
      voiceAgentSettings,
      updateVoiceAgentSettings,
      // ─── Company Profile ────────────────────────────────────
      companyProfile,
      updateCompanyProfile,
      // ─── Login Disclaimer ───────────────────────────────────
      loginDisclaimer,
      updateLoginDisclaimer,
      loginDisclaimerPending,
      loginDisclaimerReady,
      acknowledgeLoginDisclaimer,
      // ─── Branch Profiles ────────────────────────────────────
      branches,
      addBranch,
      updateBranch,
      deleteBranch,
      // ─── Records for Research Recommendations ───────────────
      researchRecommendations,
      addResearchRecommendation,
      updateResearchRecommendation,
      deleteResearchRecommendation,
      // ─── Company Assets Provided ────────────────────────────
      companyAssets,
      addCompanyAsset,
      updateCompanyAsset,
      deleteCompanyAsset,
      // ─── Financial Settings & Limits ────────────────────────
      financialSettings,
      updateFinancialSettings,
      // ─── Notification Bar ───────────────────────────────────
      notifications,
      addNotification,
      markNotificationRead,
      dismissNotification,
      clearAllNotifications,
      // ─── Verification & E-Sign Workflows ────────────────────
      checkDuplicatePhone2,
      submitClientInformationReview,
      telegramSaleReview,
      superAdminApproveSale,
      triggerEKycAndESign,
      setSaleSignatureType,
      deleteESignLink,
      refreshESignStatus,
      completeVoiceCallVerification,
      completeESignProcess,
      // ─── Dedicated E-Sign Block Records (Filled After Confirmation) ────────
      eSignRecords,
      deleteESignRecord,
      paidClients,
      deletePaidClient,
      togglePaidClientSegment,
      setPaidClientsSegments,
      // ─── Team Performance Tracking ─────────────────────────────────────
      callStats,
      attendance,
      markAttendance,
      // ─── Leegality API Integration Config & Credentials ────────
      leegalityConfig,
      updateLeegalityConfig
    })}>
      {children}
    </CRMContext.Provider>
  );
};

/*
 * Selective re-rendering.
 *
 * The provider holds ~140 values. With a plain context every state change (a sync poll, a notification,
 * a call counter) re-rendered every screen using useCRM(). Instead the provider publishes its values to a
 * small store, and each component re-renders only when a value it actually read during its last render
 * changed. Components keep using `const { leads, addLead } = useCRM()` unchanged.
 *
 * Action functions (addLead, updateUser, ...) are recreated on every provider render; they are handed out
 * as stable wrappers that always call the newest version, so reading one does not cause re-renders.
 * Functions whose RESULT is shown on screen (hasPermission, ...) must change whenever the state they read
 * changes, or screens would keep showing old results. GETTER_DEPS lists that state for each of them; their
 * identity changes exactly when one of those values does. A getter not listed here, including any new
 * function named get.../has.../is.../can.../check..., is passed through as it is and changes on every provider render,
 * which is always correct. Keep the lists in step when a getter starts reading more state.
 */
const GETTER_DEPS = {
  hasPermission: ['currentUser', 'users', 'simulatedRole', 'rolePermissions', 'auditLogsAccess'],
  roleHasPermission: ['rolePermissions'],
  getRolePermissionCount: ['rolePermissions'],
  isShortcutEnabled: ['currentUser', 'userShortcutSettings'],
  canSwitchProfiles: ['authUser'],
  checkDuplicatePhone2: ['leads', 'users']
};
const isUnlistedGetter = (key) => /^(get|has|is|can|check)[A-Z]/.test(key);

// Made outside the provider's render on purpose. A function created inside a render keeps that render's whole
// scope alive, including `prev` (the previous values, with that render's leads), whose wrappers kept the render
// before, and so on: every lead list since sign-in stayed in memory, about 1 MB more per sync with 150,000 leads,
// until the tab ran out of memory after some hours. This wrapper holds only the store and its key.
const stableWrapper = (store, key) => (...args) => store.latest[key](...args);

const depsChanged = (deps, prev, values) => {
  for (const d of deps) if (!Object.is(prev[d], values[d])) return true;
  return false;
};

function useCRMStore(values) {
  const ref = useRef(null);
  if (!ref.current) ref.current = { value: {}, latest: {}, stable: {}, listeners: new Set() };
  const store = ref.current;
  const prev = store.value;
  const value = {};
  // A plain loop, not callbacks: no function created here may capture `prev` (see stableWrapper)
  for (const key of Object.keys(values)) {
    const v = values[key];
    if (typeof v !== 'function') {
      value[key] = v;
      continue;
    }
    const deps = GETTER_DEPS[key];
    if (!deps && isUnlistedGetter(key)) {
      value[key] = v;
      continue;
    }
    store.latest[key] = v;
    if (!store.stable[key] || (deps && depsChanged(deps, prev, values))) {
      store.stable[key] = stableWrapper(store, key);
    }
    value[key] = store.stable[key];
  }
  store.value = value;
  // After the provider commits, wake the components whose values changed (before the browser paints)
  useLayoutEffect(() => { notifyListeners(store, value); });
  return store;
}

const notifyListeners = (store, value) => { store.listeners.forEach(listener => listener(value)); };

export const useCRM = () => {
  const store = useContext(CRMContext);
  const [, rerender] = useReducer(n => n + 1, 0);
  const used = useRef(null);
  const seen = useRef(null);
  used.current = new Set();
  seen.current = store.value;

  useLayoutEffect(() => {
    const listener = (next) => {
      const prev = seen.current;
      if (prev === next) return;
      for (const key of used.current) {
        if (!Object.is(prev[key], next[key])) { rerender(); return; }
      }
    };
    store.listeners.add(listener);
    listener(store.value); // the values may have changed between this render and subscribing
    return () => { store.listeners.delete(listener); };
  }, [store]);

  const view = useRef(null);
  if (!view.current) {
    const readAll = () => { Object.keys(store.value).forEach(k => used.current.add(k)); };
    view.current = new Proxy({}, {
      get: (_, key) => { used.current.add(key); return store.value[key]; },
      has: (_, key) => { used.current.add(key); return key in store.value; },
      ownKeys: () => { readAll(); return Reflect.ownKeys(store.value); },
      getOwnPropertyDescriptor: (_, key) => (key in store.value
        ? { value: store.value[key], enumerable: true, configurable: true, writable: false }
        : undefined)
    });
  }
  return view.current;
};

