import React, { useState, useEffect, useRef, useMemo } from 'react';
import { useCRM, NEW_CLIENT, OLD_CLIENT, OPEN_SALE_STATUSES } from '../context/CRMContext';
import { buildSubscriptionHistory, activeSubscriptions, formatDay, paidWithinYear } from '../services/subscriptionHistory';
import { computeServiceEndDate } from '../services/serviceTenure';
import { SubscriptionHistoryPanel } from './SubscriptionHistoryPanel';
import { useToast } from './ToastNotification';
import { isBackendAuthoritative, verifyPasswordWithServer } from '../services/backendConfig';
import { postClientInfoToTelegram } from '../services/clientInfoTelegramService';
import { clientInfoLock } from '../lib/clientInfoLock';
import { PaymentModesSection, emptyPaymentModes, validatePaymentModes, paymentModesPayload, paymentModesFromSaved, grossFromPaymentModes } from './PaymentModesSection';
import { EmployeeSharingSection, emptySharing, validateSharing, sharingPayload, SHARING_PERCENT, SHARING_FIXED } from './EmployeeSharingSection';
import { checkPanExists, normalizePan, PAN_PATTERN, panDuplicateMessage, PAN_BLOCKED_MESSAGE, checkTxnExists, normalizeTxn, TXN_DUPLICATE_MESSAGE, fetchPanDetails, lookupKraName } from '../services/panCheck';
import { 
  X, 
  Lock, 
  UserCheck, 
  Building2, 
  Phone, 
  Mail, 
  MapPin, 
  FileText, 
  CreditCard, 
  CheckCircle2, 
  AlertCircle, 
  Calendar, 
  ShieldCheck, 
  ArrowRight,
  Upload,
  Trash2,
  Plus,
  Send,
  Eye,
  Paperclip,
  KeyRound,
  FileCheck2,
  FileSpreadsheet,
  FileImage,
  Sparkles
} from 'lucide-react';

export const INDIAN_STATES = [
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh',
  'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand', 'Karnataka',
  'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram',
  'Nagaland', 'Odisha', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu',
  'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi (NCT)', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry'
];

export const SERVICE_TENURES = [
  'Demo',
  '1 Month',
  '2 Months',
  '3 Months',
  '4 Months',
  '5 Months',
  '6 Months',
  '7 Months',
  '8 Months',
  '9 Months',
  '10 Months',
  '11 Months',
  '12 Months'
];

// Records saved before the list was re-cased hold e.g. "3 months"; map them onto the current option
export const normalizeTenure = (tenure) => {
  const t = String(tenure || '').trim().toLowerCase();
  return SERVICE_TENURES.find(opt => opt.toLowerCase() === t) || tenure;
};

// Service names come only from the Service Master block; its Value is filled in as the Service Value
const serviceValueOf = (services, name) => {
  const srv = (services || []).find(s => s.name === name);
  return srv && srv.value !== undefined && srv.value !== null ? String(srv.value) : '';
};
const formatServiceValue = (v) => (v === '' || v === undefined || v === null || Number.isNaN(Number(v))
  ? '—' : `₹${Number(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);

// The Max Limit on Gross / Net Sales (System Settings) applies to Individual clients only:
// a Non-Individual (Corporate / Firm) client has no cap of any kind.
export const limitAppliesTo = (clientCategory) => clientCategory !== 'Non-Individual';

// Non-Individual (Corporate / Firm) extras: Firm Name, GSTIN and the GST certificate
export const NON_INDIVIDUAL = 'Non-Individual';
export const GSTIN_PATTERN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/;  // same as backend/client_master.py
const GST_FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'];
const GST_FILE_MAX_BYTES = 1024 * 1024;  // 1 MB
// The server refuses a record over 2,000,000 characters (backend/sync.py MAX_RECORD_CHARS); the uploads
// travel inside the sale, so keep them well under it rather than have the whole submission refused.
const MAX_UPLOAD_CHARS = 1_600_000;
const uploadChars = (files) => files.reduce((n, f) => n + (typeof f?.dataUrl === 'string' ? f.dataUrl.length : 0), 0);
// Leads made without a company name get "<name> Co." / "<name> Org" as a placeholder; never offer it as a firm name
const placeholderFirm = (lead) => !lead?.clientName || lead.clientName === lead.contactPerson
  || lead.clientName === `${lead.contactPerson} Co.` || lead.clientName === `${lead.contactPerson} Org`;

// How a Company Profile bank account is named on the page, in the saved sale and in the Telegram review
export const accountLabel = (a) => [a?.bankName, a?.accountNumber && `A/c ${a.accountNumber}`, a?.ifscCode && `IFSC ${a.ifscCode}`]
  .filter(Boolean).join(' · ');

export const ClientInformationModal = ({ 
  isOpen, 
  onClose, 
  lead = null, 
  dispositionName = 'Paid / Converted',
  onSuccess = null 
}) => {
  const { 
    currentUser,
    users,
    branches,
    services,
    financialSettings, 
    checkDuplicatePhone2,
    submitClientInformationReview,
    leads,
    sales,
    eSignRecords,
    paidClients,
    companyProfile
  } = useCRM();
  // Company bank accounts (Company Profile): the user picks which one the client's money was credited to
  const companyAccounts = useMemo(() => (Array.isArray(companyProfile?.bankAccounts) ? companyProfile.bankAccounts : []), [companyProfile]);
  const { showToast } = useToast();

  const [formData, setFormData] = useState({
    clientType: NEW_CLIENT,       // New Client: e-KYC + Welcome Kit | Old Client: Telegram approval, invoice email only
    panNumber: '',
    clientCategory: 'Individual', // Individual | Non-Individual
    clientPrefix: 'Mr.',          // Mr. | Miss | Mrs.
    clientName: '',
    firmName: '',
    gstin: '',
    gstCertificateFile: null,
    email: '',
    phone1: '',
    phone2: '',
    paymentDate: new Date().toISOString().split('T')[0],
    serviceName: '',
    serviceValue: '',
    serviceTenure: '3 Months',
    creditedAccountId: '',    // Company Profile bank account the funds were credited to
    transactionNumbers: [''], // Up to 5 (min 1)
    grossSales: '',
    netSales: '0.00',
    gst: '0.00',
    clientState: 'Maharashtra'
  });

  const [transactionAttachments, setTransactionAttachments] = useState([]);
  const [employeeSharing, setEmployeeSharing] = useState(emptySharing);
  const [paymentModes, setPaymentModes] = useState(emptyPaymentModes);
  const [fieldErrors, setFieldErrors] = useState({});
  const [phone2Error, setPhone2Error] = useState('');
  const [panError, setPanError] = useState('');
  // Send to Review is disabled from the click until the submission is done (one-time submission)
  const [sending, setSending] = useState(false);
  useEffect(() => { setSending(false); }, [lead?.id, isOpen]);
  const [panChecking, setPanChecking] = useState(false);
  const panCheckSeq = useRef(0);
  const [kraNote, setKraNote] = useState('');
  const kraPan = useRef('');   // the PAN last sent to CVL KRA from this page
  // Transaction / UTR numbers already on another client's record (index -> message)
  const [txnErrors, setTxnErrors] = useState({});
  const txnCheckSeq = useRef(0);
  // Old Client: the PAN whose CRM details were last filled in (so a saved form is not overwritten on open)
  const autofilledPan = useRef('');
  const [panLookup, setPanLookup] = useState('');
  
  // Admin Gross Limit Override Modal State
  const [showOverrideModal, setShowOverrideModal] = useState(false);
  const [overridePasswordInput, setOverridePasswordInput] = useState('');
  const [overridePasswordError, setOverridePasswordError] = useState('');
  const [isLimitOverridden, setIsLimitOverridden] = useState(false);
  const [pendingGrossAmount, setPendingGrossAmount] = useState('');

  // GST Certificate upload ref
  const gstFileInputRef = useRef(null);
  const txnAttachmentInputRef = useRef(null);

  // Prepopulate form when lead changes
  useEffect(() => {
    if (lead) {
      const existing = lead.clientInfo || {};
      const todayStr = new Date().toISOString().split('T')[0];
      const initialServices = services && services.length > 0 ? services[0].name : 'Stock Cash';

      const existingTxnNumbers = existing.transactionNumbers && Array.isArray(existing.transactionNumbers) && existing.transactionNumbers.length > 0
        ? existing.transactionNumbers
        : (existing.transactionId ? [existing.transactionId] : ['']);

      // Gross Sales comes from the Mode of Payment rows; older sales without rows keep their saved value
      const savedModes = paymentModesFromSaved(existing.paymentModes);
      const modesGross = grossFromPaymentModes(savedModes);
      const gross = modesGross > 0 ? String(modesGross) : String(existing.grossSales || existing.saleAmount || '');
      const cFactor = financialSettings?.cDivisorFactor || 1.18;
      const numGross = parseFloat(gross) || 0;
      const calcNet = (numGross / cFactor).toFixed(2);
      const calcGst = (numGross - parseFloat(calcNet)).toFixed(2);

      setFormData({
        clientType: existing.clientType === OLD_CLIENT ? OLD_CLIENT : NEW_CLIENT,
        panNumber: existing.panNumber || '',
        clientCategory: existing.clientCategory || 'Individual',
        clientPrefix: existing.clientPrefix || 'Mr.',
        clientName: existing.clientName || lead.contactPerson || '',
        firmName: existing.firmName || (placeholderFirm(lead) ? '' : lead.clientName),
        gstin: existing.gstin || '',
        gstCertificateFile: existing.gstCertificateFile || null,
        email: existing.email || lead.email || '',
        phone1: lead.phone || existing.phone1 || '',
        phone2: existing.phone2 || '',
        paymentDate: existing.paymentDate || todayStr,
        serviceName: existing.serviceName || initialServices,
        // A submitted sale keeps the value it was sold at; otherwise today's Service Master value
        serviceValue: existing.serviceValue !== undefined && existing.serviceValue !== ''
          ? String(existing.serviceValue) : serviceValueOf(services, existing.serviceName || initialServices),
        serviceTenure: normalizeTenure(existing.serviceTenure) || '3 Months',
        creditedAccountId: existing.creditedAccountId || '',
        transactionNumbers: existingTxnNumbers,
        grossSales: gross,
        netSales: calcNet,
        gst: calcGst,
        clientState: existing.clientState || 'Maharashtra'
      });

      if (existing.transactionAttachments && Array.isArray(existing.transactionAttachments)) {
        setTransactionAttachments(existing.transactionAttachments);
      } else {
        setTransactionAttachments([]);
      }

      // A sale sent back for changes keeps its sharing split
      const savedSharing = existing.employeeSharing;
      setEmployeeSharing(savedSharing?.present ? {
        present: true,
        mode: savedSharing.mode === SHARING_PERCENT ? SHARING_PERCENT : SHARING_FIXED,
        shares: (savedSharing.shares || []).map(s => ({
          userId: s.userId, name: s.name, employeeCode: s.employeeCode || '', branch: s.branch || '', value: String(s.value ?? '')
        }))
      } : emptySharing());
      setPaymentModes(savedModes);

      setFieldErrors({});
      setPhone2Error('');
      setPanError('');
      setTxnErrors({});
      setPanLookup('');
      setKraNote('');
      // A reopened page asks again: a PAN whose KRA is done gets its saved Name back without calling CVL
      kraPan.current = '';
      autofilledPan.current = normalizePan(existing.panNumber || '');
      setIsLimitOverridden(false);
    }
  }, [lead, services, financialSettings]);

  // PAN duplicate check against the whole database, as soon as a complete PAN is typed
  const runPanCheck = async (rawPan) => {
    const seq = ++panCheckSeq.current;
    const pan = normalizePan(rawPan);
    if (!PAN_PATTERN.test(pan)) {
      setPanError('');
      setPanChecking(false);
      return { exists: false };
    }
    setPanChecking(true);
    try {
      const result = await checkPanExists(pan, lead?.id, { leads, sales, eSignRecords, paidClients });
      if (seq === panCheckSeq.current) setPanError(result.exists ? panDuplicateMessage(result.source) : '');
      return result;
    } catch {
      // Server unreachable: do not block the form on a check that could not run
      if (seq === panCheckSeq.current) setPanError('');
      return { exists: false };
    } finally {
      if (seq === panCheckSeq.current) setPanChecking(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return undefined;
    // An Old Client's PAN is expected to be on file already, so only New Client is checked
    if (formData.clientType === OLD_CLIENT) {
      panCheckSeq.current += 1; // drop any check still in flight
      setPanError('');
      setPanChecking(false);
      return undefined;
    }
    const timer = setTimeout(() => { runPanCheck(formData.panNumber); }, 350);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.panNumber, formData.clientType, isOpen, lead?.id]);

  // New Client: once the PAN passes the duplicate check, it goes to CVL KRA (once per client) and the client's
  // Name as held by the KRA fills in Client Name, so every later step (review, e-Sign, Paid, invoices) uses it.
  useEffect(() => {
    if (!isOpen || formData.clientType === OLD_CLIENT) { setKraNote(''); return undefined; }
    const pan = normalizePan(formData.panNumber);
    if (!PAN_PATTERN.test(pan) || panChecking || panError) { if (!PAN_PATTERN.test(pan)) setKraNote(''); return undefined; }
    if (kraPan.current === pan) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      kraPan.current = pan;
      setKraNote('Checking this PAN with CVL KRA…');
      try {
        const res = await lookupKraName(pan, lead?.id);
        if (cancelled) return;
        if (res.unavailable !== undefined) {
          // The server's reason (not set up, CVL busy until a time, CVL's own refusal), not a guess
          const reason = res.unavailable || '';
          setKraNote(!reason ? ''
            : /not set up|not on the server|not connected/i.test(reason) ? 'CVL KRA is not connected yet: enter the Client Name exactly as on the PAN card.'
            : /enter the client name/i.test(reason) ? reason
            : `${reason} Enter the Client Name exactly as on the PAN card.`);
        } else if (res.name) {
          setFormData(prev => ({ ...prev, clientName: res.name }));
          setKraNote(`Client Name filled in from the CVL KRA record${res.kycStatus ? ` (${res.kycStatus})` : ''}.`);
        } else {
          setKraNote('CVL KRA returned no name for this PAN: enter the Client Name exactly as on the PAN card.');
        }
      } catch (err) {
        if (!cancelled) { kraPan.current = ''; setKraNote(`CVL KRA check failed: ${err.message}`); }
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.panNumber, formData.clientType, isOpen, panChecking, panError, lead?.id]);

  // Old Client: a PAN already in the CRM fills in Client Identity & Category and Contact Information
  useEffect(() => {
    if (!isOpen || formData.clientType !== OLD_CLIENT) return undefined;
    const pan = normalizePan(formData.panNumber);
    if (!PAN_PATTERN.test(pan) || pan === autofilledPan.current) return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      setPanLookup('Looking up this PAN in the CRM…');
      try {
        const res = await fetchPanDetails(pan, lead?.id, { leads, sales, eSignRecords, paidClients });
        if (cancelled) return;
        autofilledPan.current = pan;
        if (res.found && res.details) {
          const { phone1: _ignored, ...details } = res.details;
          setFormData(prev => ({ ...prev, ...Object.fromEntries(Object.entries(details).filter(([, v]) => v)) }));
          setPanLookup('Client Identity & Contact details filled in from the CRM. Check them before sending.');
        } else {
          setPanLookup('No client with this PAN is in the CRM yet. Fill in the details, or choose New Client.');
        }
      } catch (err) {
        if (!cancelled) setPanLookup(`Could not look up this PAN: ${err.message}`);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.panNumber, formData.clientType, isOpen, lead?.id]);

  // Transaction / UTR numbers: none may already be on any client's record (New or Old), or repeat on this page
  const runTxnChecks = async (numbers) => {
    const seq = ++txnCheckSeq.current;
    const errors = {};
    const seen = new Map();
    await Promise.all(numbers.map(async (raw, idx) => {
      const txn = normalizeTxn(raw);
      if (!txn) return;
      if (seen.has(txn)) { errors[idx] = 'This transaction number is already entered above.'; return; }
      seen.set(txn, idx);
      try {
        const res = await checkTxnExists(txn, lead?.id, { leads, sales, eSignRecords, paidClients });
        if (res.exists) errors[idx] = TXN_DUPLICATE_MESSAGE;
      } catch {
        // Server unreachable: do not block the form on a check that could not run
      }
    }));
    if (seq === txnCheckSeq.current) setTxnErrors(errors);
    return errors;
  };

  const txnKey = formData.transactionNumbers.map(normalizeTxn).join('|');
  useEffect(() => {
    if (!isOpen) return undefined;
    const timer = setTimeout(() => { runTxnChecks(formData.transactionNumbers); }, 400);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [txnKey, isOpen, lead?.id]);
  // Old Client: every service this client has had (Paid block + earlier sales), matched by lead, phone or PAN
  const subscriptionHistory = useMemo(() => buildSubscriptionHistory({
    lead: isOpen ? lead : null,
    panNumber: formData.panNumber,
    phones: [formData.phone2],
    paidClients,
    sales,
    openSaleStatuses: OPEN_SALE_STATUSES
  }), [isOpen, lead, formData.panNumber, formData.phone2, paidClients, sales]);
  const activeSubs = useMemo(() => activeSubscriptions(subscriptionHistory), [subscriptionHistory]);
  // Old Client: Max Limit minus what the client has already paid and this payment's Gross Sales
  // Old Client limit: only the payments of the one-year validity period ending today count against it
  const paidThisYear = useMemo(() => paidWithinYear(subscriptionHistory), [subscriptionHistory]);
  const alreadyPaid = paidThisYear.total;
  // A new payment joins the active subscription and keeps its exact expiry date (the latest one by default)
  const [joinedExpiry, setJoinedExpiry] = useState('');
  const joinedSub = activeSubs.find(s => s.endDate === joinedExpiry) || activeSubs[0] || null;
  useEffect(() => { setJoinedExpiry(''); }, [lead]);

  // Recalculate Net Sales & GST whenever grossSales changes
  const calculateFinancials = (grossVal) => {
    const grossNum = parseFloat(grossVal) || 0;
    const cFactor = financialSettings?.cDivisorFactor || 1.18;
    const net = grossNum > 0 ? (grossNum / cFactor).toFixed(2) : '0.00';
    const gstVal = grossNum > 0 ? (grossNum - parseFloat(net)).toFixed(2) : '0.00';
    return { net, gst: gstVal };
  };

  // New Client with a PAN already on file: everything except the PAN and Client Type is locked
  const panBlocked = formData.clientType !== OLD_CLIENT && !!panError;

  // One-time submission (src/lib/clientInfoLock.js, enforced again by the server): pending review locks the
  // whole page; approved / already in the Paid block locks only the New Client type (Old Client stays usable)
  const submitLock = clientInfoLock(lead, sales, paidClients);
  const reviewLocked = submitLock.kind === 'review';
  const formLocked = reviewLocked || (!!submitLock.kind && formData.clientType !== OLD_CLIENT);
  // Old Client: the Maximum Allowable Payment is the Gross Sales limit in Settings less what the client already
  // paid. This payment's Gross Sales may not go over it; nothing can be sent until it is corrected.
  const oldClientCap = formData.clientType === OLD_CLIENT
    ? Math.max(0, Math.round(((financialSettings?.maxGrossSales || 200000) - alreadyPaid) * 100) / 100)
    : null;
  const overOldClientCap = oldClientCap !== null && (parseFloat(formData.grossSales) || 0) > oldClientCap;
  const OLD_CLIENT_CAP_MESSAGE = 'The Gross Sales is above the Maximum Allowable Payment for this client. Contact the Super Admin; nothing can be sent until the amount is corrected.';
  // A repeated Transaction / UTR number blocks everything until it is corrected
  const txnDuplicate = Object.keys(txnErrors).length > 0;
  const sendBlocked = panBlocked || formLocked || sending || overOldClientCap || txnDuplicate;

  if (!isOpen) return null;

  const handleChange = (field, value) => {
    setFormData(prev => {
      const updated = { ...prev, [field]: value };

      if (field === 'grossSales') {
        const { net, gst } = calculateFinancials(value);
        updated.netSales = net;
        updated.gst = gst;

        // Check Limit Rule: Super Admin sets a maximum allowed value (never for Non-Individual clients)
        const maxLimit = financialSettings?.maxGrossSales || 200000;
        const enteredVal = parseFloat(value) || 0;
        if (limitAppliesTo(updated.clientCategory) && enteredVal > maxLimit && !isLimitOverridden) {
          setPendingGrossAmount(value);
          setShowOverrideModal(true);
        }
      }

      return updated;
    });

    // Non-Individual clients have no limit, so a pending "exceeds the limit" prompt no longer applies
    if (field === 'clientCategory' && !limitAppliesTo(value)) {
      setShowOverrideModal(false);
    }

    if (fieldErrors[field]) {
      setFieldErrors(prev => {
        const copy = { ...prev };
        delete copy[field];
        return copy;
      });
    }
  };

  // Checking Rule for Phone Number 2
  const handlePhone2Blur = () => {
    if (!formData.phone2 || formData.phone2.trim() === '') {
      setPhone2Error('');
      return;
    }

    const check = checkDuplicatePhone2(formData.phone2, lead?.id);
    if (check.isDuplicate) {
      setPhone2Error(`Number is already available (Belongs to ${check.originalOwner?.name || 'another lead'})`);
      showToast('Number is already available. Alert sent to original lead owner.', 'error');
    } else {
      setPhone2Error('');
    }
  };

  // Transaction Numbers Handlers (Up to 5, at least 1 compulsory)
  const handleTxnChange = (index, val) => {
    const updated = [...formData.transactionNumbers];
    updated[index] = val;
    setFormData(prev => ({ ...prev, transactionNumbers: updated }));

    if (fieldErrors[`txn_${index}`]) {
      setFieldErrors(prev => {
        const copy = { ...prev };
        delete copy[`txn_${index}`];
        return copy;
      });
    }
  };

  const handleAddTxnField = () => {
    if (formData.transactionNumbers.length >= 5) {
      showToast('Maximum of 5 transaction IDs allowed.', 'warning');
      return;
    }
    setFormData(prev => ({
      ...prev,
      transactionNumbers: [...prev.transactionNumbers, '']
    }));
  };

  const handleRemoveTxnField = (index) => {
    if (formData.transactionNumbers.length <= 1) {
      showToast('At least 1 transaction ID is compulsory.', 'warning');
      return;
    }
    const updated = formData.transactionNumbers.filter((_, i) => i !== index);
    setFormData(prev => ({ ...prev, transactionNumbers: updated }));
  };

  // GST Certificate Soft Copy Handler
  const handleGSTFileChange = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';  // the same file can be picked again after removing it
    if (!file) return;
    if (!GST_FILE_TYPES.includes(file.type)) {
      showToast(`'${file.name}' format not supported. Use PDF, JPG, or PNG.`, 'warning');
      return;
    }
    if (file.size > GST_FILE_MAX_BYTES) {
      showToast(`'${file.name}' is ${(file.size / (1024 * 1024)).toFixed(1)} MB. The GST certificate can be 1 MB at most.`, 'error');
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      setFieldErrors(prev => ({ ...prev, gstCertificateFile: undefined }));
      setFormData(prev => ({
        ...prev,
        gstCertificateFile: {
          name: file.name,
          size: (file.size / 1024).toFixed(1) + ' KB',
          type: file.type,
          dataUrl: reader.result
        }
      }));
      showToast(`GST certificate '${file.name}' attached.`, 'success');
    };
    reader.readAsDataURL(file);
  };

  // Transaction Attachments Handler (1 to 5 attachments compulsory)
  const handleAttachmentUpload = (e) => {
    const files = Array.from(e.target.files || []);
    if (!files.length) return;

    if (transactionAttachments.length + files.length > 5) {
      showToast(`Cannot upload more than 5 transaction attachments. (Current: ${transactionAttachments.length})`, 'error');
      return;
    }

    files.forEach(file => {
      const allowed = ['application/pdf', 'image/jpeg', 'image/png', 'image/jpg'];
      if (!allowed.includes(file.type)) {
        showToast(`'${file.name}' format not supported. Use PDF, JPG, or PNG.`, 'warning');
        return;
      }

      const reader = new FileReader();
      reader.onload = () => {
        setTransactionAttachments(prev => [
          ...prev,
          {
            id: 'att-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
            name: file.name,
            size: (file.size / (1024 * 1024)).toFixed(2) + ' MB',
            type: file.type,
            dataUrl: reader.result,
            uploadedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
          }
        ]);
      };
      reader.readAsDataURL(file);
    });

    showToast(`${files.length} attachment(s) added.`, 'info');
  };

  const handleRemoveAttachment = (attId) => {
    setTransactionAttachments(prev => prev.filter(a => a.id !== attId));
  };

  // Password Override for Gross Sales Max Limit
  const handleVerifyOverridePassword = async (e) => {
    e.preventDefault();
    const correctPassword = financialSettings?.adminOverridePassword || 'admin123';
    const authorized = isBackendAuthoritative()
      ? await verifyPasswordWithServer(overridePasswordInput.trim(), 'admin')
      : overridePasswordInput.trim() === correctPassword;
    if (authorized) {
      setIsLimitOverridden(true);
      setShowOverrideModal(false);
      setOverridePasswordInput('');
      setOverridePasswordError('');
      showToast('Administrator override authorized. High-value sale unlocked.', 'success');
    } else {
      setOverridePasswordError('Incorrect administrator password. Contact Super Admin to override.');
    }
  };

  // Send to Review: disabled the moment it is clicked, and for good once the submission went through
  const handleSendToReview = async (e) => {
    e.preventDefault();
    if (sending) return;
    if (formLocked) {
      showToast(submitLock.message, 'error');
      return;
    }
    setSending(true);
    try {
      await sendToReview();
    } finally {
      setSending(false);
    }
  };

  // Send to Review Validation & Submission
  const sendToReview = async () => {

    const errors = {};

    // A New Client whose PAN is already on file cannot be sent at all
    if (panBlocked) {
      showToast(PAN_BLOCKED_MESSAGE, 'error');
      return;
    }

    // An Old Client payment above the Maximum Allowable Payment cannot be sent
    if (overOldClientCap) {
      setFieldErrors(prev => ({ ...prev, grossSales: 'Above the Maximum Allowable Payment' }));
      showToast(OLD_CLIENT_CAP_MESSAGE, 'error');
      return;
    }

    // 1. Mandatory Core Fields (per PDF Matrix)
    if (!formData.panNumber?.trim()) {
      errors.panNumber = 'Fill details';
    } else if (formData.clientType !== OLD_CLIENT) {
      // Checking Rule: a PAN already on file elsewhere in the database blocks a New Client submission
      const panCheck = await runPanCheck(formData.panNumber);
      if (panCheck.exists) {
        errors.panNumber = 'PAN already exists';
        showToast(panDuplicateMessage(panCheck.source), 'error');
      }
    }
    if (!formData.clientName?.trim()) errors.clientName = 'Fill details';
    if (!formData.email?.trim()) errors.email = 'Fill details';
    if (!formData.paymentDate?.trim()) errors.paymentDate = 'Fill details';
    if (!formData.serviceName?.trim()) errors.serviceName = 'Fill details';
    if (!formData.serviceTenure?.trim()) errors.serviceTenure = 'Fill details';
    if (!formData.grossSales || parseFloat(formData.grossSales) <= 0) errors.grossSales = 'Fill details';
    if (!formData.clientState?.trim()) errors.clientState = 'Fill details';

    // 2. Conditional Fields for "Non-Individual"
    if (formData.clientCategory === 'Non-Individual') {
      if (!formData.firmName?.trim()) errors.firmName = 'Fill details';
      if (!formData.gstin?.trim()) errors.gstin = 'Fill details';
      else if (!GSTIN_PATTERN.test(formData.gstin.trim().toUpperCase())) errors.gstin = 'Enter a valid 15-character GSTIN';
      if (!formData.gstCertificateFile) errors.gstCertificateFile = 'Fill details';
    }
    const nonIndividual = formData.clientCategory === NON_INDIVIDUAL;
    if (uploadChars([...transactionAttachments, ...(nonIndividual ? [formData.gstCertificateFile] : [])]) > MAX_UPLOAD_CHARS) {
      errors.uploads = 'The attachments are too large together (about 1.2 MB at most). Use smaller files.';
    }

    // 3. Transaction Numbers (At least 1 compulsory)
    const validTxns = formData.transactionNumbers.filter(t => t && t.trim() !== '');
    if (validTxns.length === 0) {
      errors.transactionNumbers = 'Fill details';
      errors.txn_0 = 'Fill details';
    } else {
      // Checking Rule: a transaction number already on any client's record blocks the submission
      const dupes = await runTxnChecks(formData.transactionNumbers);
      if (Object.keys(dupes).length) {
        Object.keys(dupes).forEach(i => { errors[`txn_${i}`] = dupes[i]; });
        showToast(TXN_DUPLICATE_MESSAGE, 'error');
      }
    }

    // 3b. The company account the funds were credited to (when the Company Profile lists any)
    if (companyAccounts.length && !companyAccounts.some(a => a.id === formData.creditedAccountId)) {
      errors.creditedAccountId = 'Fill details';
    }

    // 4. Checking Rule: Phone 2 Duplicate Block
    if (formData.phone2 && formData.phone2.trim() !== '') {
      const check = checkDuplicatePhone2(formData.phone2, lead?.id);
      if (check.isDuplicate) {
        errors.phone2 = 'Number is already available';
        setPhone2Error(`Number is already available (Belongs to ${check.originalOwner?.name || 'another lead'})`);
        showToast('Number is already available. Alert sent to original lead owner.', 'error');
      }
    }

    // 5. Gross Limit Rule check (no cap of any kind for Non-Individual clients)
    const maxLimit = financialSettings?.maxGrossSales || 200000;
    if (limitAppliesTo(formData.clientCategory) && parseFloat(formData.grossSales) > maxLimit && !isLimitOverridden) {
      errors.grossSales = 'Kindly contact administrator';
      setShowOverrideModal(true);
      showToast('Kindly contact administrator: Amount exceeds maximum threshold.', 'error');
      return;
    }

    // 6. Extra Options: Transaction Attachments (1 to 5 compulsory)
    if (transactionAttachments.length < 1) {
      errors.attachments = 'Please upload at least 1 transaction attachment (up to 5 allowed)';
    }

    // 7. Employee Sharing: total cannot exceed Gross Sales (fixed) or 100% (percentage)
    const sharingError = validateSharing(employeeSharing, formData.netSales);
    if (sharingError) errors.employeeSharing = sharingError;

    // 8. Mode of Payment: 1 to 10 modes, each named with an amount; total cannot exceed Gross Sales
    const paymentModeErrors = validatePaymentModes(paymentModes, formData.grossSales);
    if (Object.keys(paymentModeErrors).length) errors.paymentModes = paymentModeErrors;

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      const onlyError = Object.keys(errors).length === 1 ? Object.keys(errors)[0] : '';
      const toastText = onlyError === 'employeeSharing' ? errors.employeeSharing
        : onlyError === 'paymentModes' && errors.paymentModes.total ? errors.paymentModes.total
        : onlyError === 'uploads' ? errors.uploads
        : onlyError === 'gstin' ? errors.gstin
        : 'Fill details';
      showToast(toastText, 'error');

      // Scroll to first error field
      setTimeout(() => {
        const firstErr = document.querySelector('.client-form-input-error');
        if (firstErr) {
          firstErr.scrollIntoView({ behavior: 'smooth', block: 'center' });
          firstErr.focus?.();
        }
      }, 50);

      return;
    }

    // All Validated -> Submit for Review
    const creditedAccount = companyAccounts.find(a => a.id === formData.creditedAccountId);
    const finalData = {
      ...formData,
      // An Individual client has no firm: nothing typed there before switching category goes downstream
      ...(formData.clientCategory === NON_INDIVIDUAL
        ? { firmName: formData.firmName.trim(), gstin: formData.gstin.trim().toUpperCase() }
        : { firmName: '', gstin: '', gstCertificateFile: null }),
      creditedAccount: creditedAccount ? accountLabel(creditedAccount) : '',
      transactionNumbers: validTxns,
      employeeSharing: sharingPayload(employeeSharing, formData.netSales),
      paymentModes: paymentModesPayload(paymentModes),
      phone1: formData.phone1 || lead?.phone,
      agentName: currentUser?.name || 'Executive',
      agentId: currentUser?.id || 'usr-5'
    };

    const oldClient = formData.clientType === OLD_CLIENT;
    if (oldClient) {
      // Paying while a subscription is live: the payment ends on that subscription's exact expiry date.
      // Otherwise it runs its own tenure from the payment date.
      finalData.serviceEndDate = joinedSub?.endDate || computeServiceEndDate(formData.paymentDate, formData.serviceTenure) || '';
      finalData.expiryInherited = !!joinedSub;
      finalData.linkedSubscriptionId = joinedSub?.id || '';
    }
    const submitted = lead?.id ? await submitClientInformationReview(lead.id, finalData, transactionAttachments) : null;

    if (submitted?.id && oldClient) {
      // Old Client: the review group gets every detail, marked OLD, with Approve / Reject buttons; approval emails
      // only the invoice (no e-KYC or e-Sign)
      postClientInfoToTelegram({ saleId: submitted.id, leadId: lead.id, clientInfo: finalData, attachments: transactionAttachments, oldClient: true })
        .then(res => { if (res && !res.skipped) showToast('Old Client details posted to the Telegram review group (Approve / Reject). Once approved, only the invoice is emailed: no e-Sign.', 'success'); })
        .catch(err => showToast(`Telegram group not updated, so nobody can approve this Old Client sale yet: ${err.message}. Open the form and send it again.`, 'error'));
    } else if (submitted?.id && !submitted.viaTelegram) {
      // With the Approve / Reject review group on, the server posts the submission (with the e-KYC link)
      // itself; otherwise the page posts it to the Client Information group as before.
      postClientInfoToTelegram({ saleId: submitted.id, leadId: lead.id, clientInfo: finalData, attachments: transactionAttachments })
        .then(res => { if (res && !res.skipped) showToast('Client details posted to the Telegram group with the e-KYC link.', 'success'); })
        .catch(err => showToast(`Telegram group not updated: ${err.message}`, 'warning'));
    }

    showToast(oldClient
      ? 'Old Client sale submitted for Telegram approval (no e-KYC or Welcome Kit).'
      : submitted?.viaTelegram
      ? 'Client Information sent to the Telegram review group. It reaches the Sale Approval queue once approved there.'
      : 'Client Information submitted! Automated approval email sent to Super Admin.', 'success');

    if (onSuccess) {
      onSuccess(finalData);
    }
    onClose();
  };

  return (
    <div 
      className="modal-overlay" 
      style={{ 
        zIndex: 1200, 
        backgroundColor: 'rgba(5, 7, 12, 0.92)', 
        backdropFilter: 'blur(12px)',
        padding: '20px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    >
      <div 
        className="modal-content" 
        style={{ 
          maxWidth: '890px', 
          width: '100%', 
          maxHeight: '94vh',
          display: 'flex',
          flexDirection: 'column',
          backgroundColor: 'var(--bg-modal)',
          border: '1px solid var(--accent-border)',
          boxShadow: '0 25px 80px -10px rgba(0, 0, 0, 0.9), 0 0 40px rgba(99, 102, 241, 0.18)',
          borderRadius: 'var(--radius-lg)',
          overflow: 'hidden'
        }}
      >
        {/* Header */}
        <div 
          className="modal-header" 
          style={{ 
            padding: '16px 24px', 
            background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.14) 0%, rgba(16, 185, 129, 0.08) 100%)',
            borderBottom: '1px solid var(--border-default)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between'
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
            <div style={{
              width: '42px',
              height: '42px',
              borderRadius: 'var(--radius-md)',
              background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              boxShadow: '0 4px 14px rgba(99, 102, 241, 0.35)',
              color: '#ffffff'
            }}>
              <ShieldCheck size={24} />
            </div>

            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <h3 style={{ margin: 0, fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '-0.3px' }}>
                  Client Information Page
                </h3>
                <span 
                  className="badge" 
                  style={{ 
                    backgroundColor: 'rgba(16, 185, 129, 0.15)', 
                    color: '#10b981', 
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '5px',
                    fontSize: '0.74rem',
                    fontWeight: 600,
                    padding: '3px 8px'
                  }}
                >
                  <Lock size={11} /> Locked: {dispositionName}
                </span>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', fontWeight: 500 }}>
                  sCRM Spec v2.4.0
                </span>
              </div>
              <p style={{ margin: '3px 0 0 0', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                Target Lead: <strong style={{ color: 'var(--text-primary)' }}>{lead?.contactPerson || 'Selected Lead'}</strong> ({lead?.phone || 'No phone'}) • Language: <strong>{lead?.language || 'English'}</strong>
              </p>
            </div>
          </div>

          <button 
            type="button" 
            className="modal-close-btn" 
            onClick={onClose}
            title="Dismiss / Exit Workflow"
            style={{
              width: '32px',
              height: '32px',
              borderRadius: 'var(--radius-sm)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              background: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid var(--border-subtle)',
              color: 'var(--text-muted)',
              cursor: 'pointer'
            }}
          >
            <X size={18} />
          </button>
        </div>

        {/* Spec Requirement Alert Banner */}
        <div style={{
          padding: '10px 24px',
          background: 'rgba(239, 68, 68, 0.08)',
          borderBottom: '1px solid rgba(239, 68, 68, 0.22)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px'
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <AlertCircle size={16} color="#ef4444" style={{ flexShrink: 0 }} />
            <span style={{ fontSize: '0.79rem', color: '#fca5a5', fontWeight: 500 }}>
              <strong>Strict Requirement:</strong> All fields displayed on this form are mandatory upon submission unless marked optional. Leaving any required field blank will trigger: <em>"Fill details"</em>.
            </span>
          </div>
          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
            Press Esc to exit
          </span>
        </div>

        {/* Form Body */}
        <form onSubmit={handleSendToReview} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
          <div 
            className="modal-body" 
            style={{ 
              flex: 1, 
              overflowY: 'auto', 
              padding: '18px 24px', 
              display: 'flex', 
              flexDirection: 'column', 
              gap: '16px' 
            }}
          >
            {/* ─── Client Type: New (e-KYC + Welcome Kit) or Old (Telegram approval, invoice only) ─── */}
            <div style={{
              background: 'var(--bg-input)',
              border: `1px solid ${formData.clientType === OLD_CLIENT ? 'rgba(245, 158, 11, 0.45)' : 'var(--border-default)'}`,
              borderRadius: 'var(--radius-md)',
              padding: '12px 16px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '10px 16px'
            }}>
              <span style={{ fontSize: '0.84rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                Client Type <span style={{ color: '#ef4444' }}>*</span>
              </span>
              <div role="radiogroup" aria-label="Client Type" style={{ display: 'inline-flex', border: '1px solid var(--border-default)', borderRadius: 'var(--radius-sm)', overflow: 'hidden' }}>
                {[NEW_CLIENT, OLD_CLIENT].map(type => {
                  const active = formData.clientType === type;
                  return (
                    <button
                      key={type}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={reviewLocked || (type === NEW_CLIENT && !!submitLock.kind && !active)}
                      onClick={() => handleChange('clientType', type)}
                      style={{
                        padding: '7px 16px',
                        fontSize: '0.82rem',
                        fontWeight: 600,
                        border: 'none',
                        cursor: reviewLocked || (type === NEW_CLIENT && submitLock.kind) ? 'not-allowed' : 'pointer',
                        opacity: !active && (reviewLocked || (type === NEW_CLIENT && submitLock.kind)) ? 0.5 : 1,
                        background: active ? (type === OLD_CLIENT ? '#d97706' : '#4f46e5') : 'transparent',
                        color: active ? '#ffffff' : 'var(--text-secondary)'
                      }}
                    >
                      {type}
                    </button>
                  );
                })}
              </div>
              <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)', flex: '1 1 260px' }}>
                {formData.clientType === OLD_CLIENT
                  ? 'No e-KYC and no Welcome Kit. Sent to the Telegram group for approval; once approved, only the invoice is emailed to the client.'
                  : 'Goes to Super Admin review, then e-KYC & E-Sign and the Welcome Kit.'}
              </span>
              {submitLock.kind && (reviewLocked || formData.clientType === NEW_CLIENT) && (
                <span role="alert" style={{ flexBasis: '100%', display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.78rem', fontWeight: 600, color: '#ef4444' }}>
                  <Lock size={12} /> {submitLock.message}
                </span>
              )}
              {formData.clientType === NEW_CLIENT && subscriptionHistory.length > 0 && !submitLock.kind && (
                <span style={{ flexBasis: '100%', fontSize: '0.76rem', color: '#f59e0b' }}>
                  This client already has {subscriptionHistory.length} service{subscriptionHistory.length === 1 ? '' : 's'} on record
                  {activeSubs.length ? `, active until ${formatDay(activeSubs[0].endDate)}` : ''}. Choose Old Client to see the history.
                </span>
              )}
            </div>

            {/* ─── Old Client: previously opted and currently live services ─── */}
            {formData.clientType === OLD_CLIENT && <SubscriptionHistoryPanel history={subscriptionHistory} />}

            {/* ─── SECTION 1: Identity & Category Matrix ─── */}
            <div style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-md)',
              padding: '14px 16px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '6px' }}>
                <UserCheck size={16} color="var(--accent-primary)" />
                <h4 style={{ margin: 0, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  1. Client Identity & Category
                </h4>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                {/* 1. PAN Number */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>PAN Number <span style={{ color: '#ef4444' }}>*</span></span>
                    {panError
                      ? <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>PAN already exists</span>
                      : panChecking
                      ? <span style={{ color: 'var(--text-muted)', fontSize: '0.72rem' }}>Checking…</span>
                      : fieldErrors.panNumber && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <input
                    type="text"
                    value={formData.panNumber}
                    onChange={(e) => handleChange('panNumber', e.target.value.toUpperCase())}
                    disabled={formLocked}
                    placeholder="e.g. ABCDE1234F"
                    maxLength={10}
                    className={fieldErrors.panNumber || panError ? 'client-form-input-error' : ''}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      textTransform: 'uppercase',
                      borderColor: fieldErrors.panNumber || panError ? '#ef4444' : undefined
                    }}
                  />
                  {panError && (
                    <span role="alert" style={{ fontSize: '0.74rem', color: '#ef4444', marginTop: '3px', display: 'block', fontWeight: panBlocked ? 700 : 400 }}>
                      ⚠️ {panBlocked ? PAN_BLOCKED_MESSAGE : panError}
                    </span>
                  )}
                  {panBlocked && (
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px', display: 'block' }}>
                      {panError} Every other field on this page is locked.
                    </span>
                  )}
                  {formData.clientType !== OLD_CLIENT && kraNote && (
                    <span data-testid="kra-note" style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '3px', display: 'block' }}>
                      {kraNote}
                    </span>
                  )}
                  {formData.clientType === OLD_CLIENT && panLookup && (
                    <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '3px', display: 'block' }}>
                      {panLookup}
                    </span>
                  )}
                  {oldClientCap !== null && (() => {
                    const inr = (n) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
                    const maxLimit = financialSettings?.maxGrossSales || 200000;
                    const gross = parseFloat(formData.grossSales) || 0;
                    return (
                      <div
                        data-testid="old-client-max-allowable"
                        style={{
                          marginTop: '6px', padding: '7px 10px', borderRadius: 'var(--radius-sm)',
                          background: overOldClientCap ? 'rgba(239, 68, 68, 0.08)' : 'rgba(16, 185, 129, 0.08)',
                          border: `1px solid ${overOldClientCap ? 'rgba(239, 68, 68, 0.4)' : 'rgba(16, 185, 129, 0.28)'}`
                        }}
                      >
                        <div style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-muted)' }}>Maximum Allowable Payment</div>
                        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '6px', marginTop: '4px' }}>
                          <div>
                            <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Total limit (Settings)</div>
                            <div style={{ fontSize: '0.86rem', fontWeight: 700 }}>₹ {inr(maxLimit)}</div>
                          </div>
                          <div>
                            <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Paid in this 1-year period</div>
                            <div style={{ fontSize: '0.86rem', fontWeight: 700 }}>₹ {inr(alreadyPaid)}</div>
                          </div>
                          <div>
                            <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>Remaining this year</div>
                            <div style={{ fontSize: '0.92rem', fontWeight: 700, color: overOldClientCap ? '#ef4444' : '#10b981' }}>₹ {inr(oldClientCap)}</div>
                          </div>
                        </div>
                        <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '3px' }}>
                          Validity period {formatDay(paidThisYear.from)} to {formatDay(paidThisYear.to)} · {paidThisYear.count} payment{paidThisYear.count === 1 ? '' : 's'} counted
                        </div>
                        {overOldClientCap && (
                          <div role="alert" style={{ fontSize: '0.74rem', color: '#ef4444', fontWeight: 700, marginTop: '4px' }}>
                            ⚠️ Gross Sales ₹{inr(gross)} is above this limit. Contact the Super Admin. Nothing can be sent until the amount is corrected.
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>

                <fieldset disabled={panBlocked || formLocked} style={{ display: 'contents', border: 0, margin: 0, padding: 0, minWidth: 0 }}>
                {/* 2. Client Category (Individual / Non-Individual) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px' }}>
                    Client Category <span style={{ color: '#ef4444' }}>*</span>
                  </label>
                  <select
                    value={formData.clientCategory}
                    onChange={(e) => handleChange('clientCategory', e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                  >
                    <option value="Individual">Individual</option>
                    <option value="Non-Individual">Non-Individual (Corporate / Firm)</option>
                  </select>
                </div>

                {/* 3. Prefix & Client Name */}
                <div className="form-group" style={{ margin: 0, gridColumn: 'span 2' }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Client Name (Exactly as shown on PAN Card) <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.clientName && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <select
                      value={formData.clientPrefix}
                      onChange={(e) => handleChange('clientPrefix', e.target.value)}
                      style={{ width: '90px', padding: '8px 10px', fontSize: '0.84rem' }}
                    >
                      <option value="Mr.">Mr.</option>
                      <option value="Miss">Miss</option>
                      <option value="Mrs.">Mrs.</option>
                    </select>
                    <input
                      type="text"
                      value={formData.clientName}
                      onChange={(e) => handleChange('clientName', e.target.value)}
                      placeholder="e.g. Harshal Parmar"
                      className={fieldErrors.clientName ? 'client-form-input-error' : ''}
                      style={{
                        flex: 1,
                        padding: '8px 12px',
                        fontSize: '0.84rem',
                        borderColor: fieldErrors.clientName ? '#ef4444' : undefined
                      }}
                    />
                  </div>
                </div>

                {/* ─── CONDITIONAL NON-INDIVIDUAL FIELDS ─── */}
                {formData.clientCategory === 'Non-Individual' && (
                  <>
                    {/* Firm Name */}
                    <div className="form-group" style={{ margin: 0, gridColumn: 'span 2' }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                        <span>Firm / Company Name <span style={{ color: '#ef4444' }}>*</span></span>
                        {fieldErrors.firmName && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                      </label>
                      <input
                        type="text"
                        value={formData.firmName}
                        onChange={(e) => handleChange('firmName', e.target.value)}
                        placeholder="e.g. Apex Global Securities Pvt Ltd"
                        className={fieldErrors.firmName ? 'client-form-input-error' : ''}
                        style={{
                          width: '100%',
                          padding: '8px 12px',
                          fontSize: '0.84rem',
                          borderColor: fieldErrors.firmName ? '#ef4444' : undefined
                        }}
                      />
                    </div>

                    {/* GSTIN Number */}
                    <div className="form-group" style={{ margin: 0 }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                        <span>GSTIN Number <span style={{ color: '#ef4444' }}>*</span></span>
                        {fieldErrors.gstin && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{fieldErrors.gstin}</span>}
                      </label>
                      <input
                        type="text"
                        value={formData.gstin}
                        onChange={(e) => handleChange('gstin', e.target.value.toUpperCase())}
                        placeholder="e.g. 29AAAAA0000A1Z5"
                        maxLength={15}
                        className={fieldErrors.gstin ? 'client-form-input-error' : ''}
                        style={{
                          width: '100%',
                          padding: '8px 12px',
                          fontSize: '0.84rem',
                          textTransform: 'uppercase',
                          borderColor: fieldErrors.gstin ? '#ef4444' : undefined
                        }}
                      />
                    </div>

                    {/* GSTIN Certificate Soft Copy Upload */}
                    <div className="form-group" style={{ margin: 0 }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                        <span>GST Certificate Soft Copy <span style={{ color: '#ef4444' }}>*</span></span>
                        {fieldErrors.gstCertificateFile && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                      </label>
                      <input
                        type="file"
                        ref={gstFileInputRef}
                        accept=".pdf,.png,.jpg,.jpeg"
                        onChange={handleGSTFileChange}
                        style={{ display: 'none' }}
                      />
                      {formData.gstCertificateFile ? (
                        <div style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          padding: '6px 12px',
                          background: 'rgba(16, 185, 129, 0.1)',
                          border: '1px solid rgba(16, 185, 129, 0.3)',
                          borderRadius: 'var(--radius-sm)',
                          fontSize: '0.8rem'
                        }}>
                          <span style={{ color: '#10b981', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '180px' }}>
                            ✓ {formData.gstCertificateFile.name} ({formData.gstCertificateFile.size})
                          </span>
                          <button
                            type="button"
                            onClick={() => setFormData(prev => ({ ...prev, gstCertificateFile: null }))}
                            style={{ background: 'none', border: 'none', color: '#ef4444', cursor: 'pointer', padding: '2px' }}
                            title="Remove"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => gstFileInputRef.current?.click()}
                          className="btn-secondary"
                          style={{
                            width: '100%',
                            fontSize: '0.8rem',
                            padding: '7px 12px',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            gap: '6px',
                            borderColor: fieldErrors.gstCertificateFile ? '#ef4444' : undefined
                          }}
                        >
                          <Upload size={14} /> Upload GST Copy (PDF/JPG/PNG)
                        </button>
                      )}
                    </div>
                  </>
                )}
                </fieldset>
              </div>
            </div>

            {/* Sections 2 to 4 are locked while a New Client's PAN is already on file */}
            <fieldset disabled={panBlocked || formLocked} style={{ display: 'contents', border: 0, margin: 0, padding: 0, minWidth: 0 }}>
            {/* ─── SECTION 2: Contact Details & Lead Matching ─── */}
            <div style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-md)',
              padding: '14px 16px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '6px' }}>
                <Mail size={16} color="#3b82f6" />
                <h4 style={{ margin: 0, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  2. Contact Information & Phone Duplicate Check
                </h4>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                {/* Email ID */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Email ID <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.email && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <input
                    type="email"
                    value={formData.email}
                    onChange={(e) => handleChange('email', e.target.value)}
                    placeholder="e.g. client@example.com"
                    className={fieldErrors.email ? 'client-form-input-error' : ''}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      borderColor: fieldErrors.email ? '#ef4444' : undefined
                    }}
                  />
                </div>

                {/* Phone Number 1 (Read-only, Cannot be edited) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <span>Phone Number 1</span>
                    <Lock size={11} color="var(--text-muted)" />
                    <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontWeight: 400 }}>(From lead, cannot be edited)</span>
                  </label>
                  <input
                    type="text"
                    value={formData.phone1}
                    readOnly
                    disabled
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      backgroundColor: 'rgba(255, 255, 255, 0.03)',
                      color: 'var(--text-muted)',
                      cursor: 'not-allowed',
                      border: '1px solid var(--border-subtle)'
                    }}
                  />
                </div>

                {/* Phone Number 2 (Optional, with strict checking rule) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Phone Number 2 <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(Optional)</span></span>
                    {phone2Error && <span style={{ color: '#ef4444', fontSize: '0.7rem' }}>Number is already available</span>}
                  </label>
                  <input
                    type="text"
                    value={formData.phone2}
                    onChange={(e) => {
                      handleChange('phone2', e.target.value);
                      if (phone2Error) setPhone2Error('');
                    }}
                    onBlur={handlePhone2Blur}
                    placeholder="Optional 2nd mobile number"
                    className={phone2Error ? 'client-form-input-error' : ''}
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      borderColor: phone2Error ? '#ef4444' : undefined
                    }}
                  />
                  {phone2Error && (
                    <span style={{ fontSize: '0.72rem', color: '#ef4444', marginTop: '3px', display: 'block' }}>
                      ⚠️ {phone2Error}
                    </span>
                  )}
                </div>

                {/* Client State (Based on address proof) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Client State (Address Proof) <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.clientState && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <select
                    value={formData.clientState}
                    onChange={(e) => handleChange('clientState', e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                  >
                    {INDIAN_STATES.map(st => (
                      <option key={st} value={st}>{st}</option>
                    ))}
                  </select>
                </div>
              </div>
            </div>

            {/* ─── SECTION 3: Service, Payment & Financial Formula ─── */}
            <div style={{
              background: 'var(--bg-input)',
              border: '1px solid var(--border-default)',
              borderRadius: 'var(--radius-md)',
              padding: '14px 16px'
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', borderBottom: '1px solid var(--border-subtle)', paddingBottom: '6px' }}>
                <CreditCard size={16} color="#10b981" />
                <h4 style={{ margin: 0, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  3. Service Subscription & Financial Calculations
                </h4>
              </div>

              {/* Mode of Payment: up to 10 custom modes, each with the amount paid through it */}
              <PaymentModesSection
                rows={paymentModes}
                onChange={(next) => {
                  setPaymentModes(next);
                  // Gross Sales (A) follows the payments: their total, less 2% on Credit Card / Payment Gateway
                  const nextGross = grossFromPaymentModes(next);
                  const nextGrossStr = nextGross > 0 ? String(nextGross) : '';
                  if (nextGrossStr !== String(formData.grossSales ?? '')) handleChange('grossSales', nextGrossStr);
                  if (fieldErrors.paymentModes) {
                    setFieldErrors(prev => { const copy = { ...prev }; delete copy.paymentModes; return copy; });
                  }
                }}
                errors={fieldErrors.paymentModes || {}}
              />

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '12px' }}>
                {/* Date of Payment */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Date of Payment <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.paymentDate && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <input
                    type="date"
                    value={formData.paymentDate}
                    onChange={(e) => handleChange('paymentDate', e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                  />
                </div>

                {/* Service Name (Super Admin Managed) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Service Name <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.serviceName && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <select
                    value={formData.serviceName}
                    onChange={(e) => {
                      const name = e.target.value;
                      setFormData(prev => ({ ...prev, serviceName: name, serviceValue: serviceValueOf(services, name) }));
                      setFieldErrors(prev => (prev.serviceName ? { ...prev, serviceName: undefined } : prev));
                    }}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                  >
                    {!formData.serviceName && <option value="">Select a service</option>}
                    {formData.serviceName && !(services || []).some(s => s.name === formData.serviceName) && (
                      // Saved before custom names were removed: kept as it is, but cannot be picked for a new sale
                      <option value={formData.serviceName}>{formData.serviceName} (not in Service Master)</option>
                    )}
                    {(services || []).map(srv => (
                      <option key={srv.id} value={srv.name}>{srv.name}</option>
                    ))}
                  </select>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', marginTop: '6px', padding: '6px 10px', borderRadius: '8px', border: '1px solid var(--border-default)', fontSize: '0.78rem' }}>
                    <span style={{ color: 'var(--text-muted)' }}>Service Value</span>
                    <strong style={{ fontVariantNumeric: 'tabular-nums' }}>{formatServiceValue(formData.serviceValue)}</strong>
                  </div>
                  <div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    New service names are added in the Service Master block.
                  </div>
                </div>

                {/* Service Tenure */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Service Tenure <span style={{ color: '#ef4444' }}>*</span></span>
                    {fieldErrors.serviceTenure && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                  </label>
                  <select
                    value={formData.serviceTenure}
                    onChange={(e) => handleChange('serviceTenure', e.target.value)}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                  >
                    {SERVICE_TENURES.map(t => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>

                {/* Old Client: Service Expiry Date, locked to the active subscription's expiry */}
                {formData.clientType === OLD_CLIENT && (
                  <div className="form-group" style={{ margin: 0 }}>
                    <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                      <Lock size={11} color="var(--text-muted)" /> Service Expiry Date
                    </label>
                    {activeSubs.length > 1 ? (
                      <select
                        value={joinedSub?.endDate || ''}
                        onChange={(e) => setJoinedExpiry(e.target.value)}
                        style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem' }}
                      >
                        {activeSubs.map(s => (
                          <option key={s.endDate} value={s.endDate}>{formatDay(s.endDate)} ({s.serviceName})</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type="text"
                        readOnly
                        value={joinedSub
                          ? formatDay(joinedSub.endDate)
                          : formatDay(computeServiceEndDate(formData.paymentDate, formData.serviceTenure) || '')}
                        style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem', cursor: 'not-allowed', opacity: 0.85 }}
                      />
                    )}
                    <span style={{ display: 'block', marginTop: '4px', fontSize: '0.7rem', color: joinedSub ? '#10b981' : 'var(--text-muted)' }}>
                      {joinedSub
                        ? `Same as the active ${joinedSub.serviceName} subscription. This payment ends with it.`
                        : 'No active subscription: runs the Service Tenure from the Payment Date.'}
                    </span>
                  </div>
                )}

                {/* Gross Sales (A) */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                    <span>Gross Sales (A) ₹ <span style={{ color: '#ef4444' }}>*</span></span>
                    {(fieldErrors.grossSales || overOldClientCap) && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>{fieldErrors.grossSales || 'Above the Maximum Allowable Payment'}</span>}
                  </label>
                  <div style={{ position: 'relative' }}>
                    <span style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', fontSize: '0.84rem', fontWeight: 600 }}>₹</span>
                    <input
                      type="number"
                      value={formData.grossSales}
                      readOnly
                      title="Filled from the Mode of Payment"
                      placeholder="Enter the Mode of Payment"
                      className={fieldErrors.grossSales || overOldClientCap ? 'client-form-input-error' : ''}
                      style={{
                        width: '100%',
                        padding: '8px 12px 8px 24px',
                        fontSize: '0.84rem',
                        borderColor: fieldErrors.grossSales || overOldClientCap ? '#ef4444' : undefined
                      }}
                    />
                  </div>
                  <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: '2px', display: 'block' }}>
                    Auto from Mode of Payment (2% off Credit Card / Payment Gateway) · {limitAppliesTo(formData.clientCategory)
                      ? <>Max limit: ₹{financialSettings?.maxGrossSales?.toLocaleString('en-IN') || '2,00,000'} {isLimitOverridden && '(Override Active)'}</>
                      : 'No limit (Non-Individual)'}
                  </span>
                </div>

                {/* Old Client: Permissible Amount Left = Max Limit − already paid − this Gross Sales */}
                {formData.clientType === OLD_CLIENT && (() => {
                  const maxLimit = financialSettings?.maxGrossSales || 200000;
                  const gross = parseFloat(formData.grossSales) || 0;
                  const left = Math.round((maxLimit - alreadyPaid - gross) * 100) / 100;
                  const over = left < 0;
                  const inr = (n) => n.toLocaleString('en-IN', { maximumFractionDigits: 2 });
                  return (
                    <div className="form-group" style={{ margin: 0 }}>
                      <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'block' }}>
                        Permissible Amount Left for Client
                      </label>
                      <div style={{
                        padding: '8px 12px',
                        borderRadius: 'var(--radius-sm)',
                        background: over ? 'rgba(239, 68, 68, 0.08)' : 'rgba(16, 185, 129, 0.08)',
                        border: `1px solid ${over ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.25)'}`,
                        fontSize: '0.9rem',
                        fontWeight: 700,
                        color: over ? '#ef4444' : '#10b981'
                      }}>
                        {over ? '− ' : ''}₹ {inr(Math.abs(left))}
                      </div>
                      <span style={{ fontSize: '0.7rem', color: over ? '#ef4444' : 'var(--text-muted)', marginTop: '2px', display: 'block' }}>
                        Max ₹{inr(maxLimit)} − paid in this 1-year period ₹{inr(alreadyPaid)} − Gross ₹{inr(gross)}
                        {over ? ' · over the limit' : ''}
                      </span>
                    </div>
                  );
                })()}

                {/* Net Sales (B) - Automatically Calculated A ÷ C */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <span>Net Sales (B)</span>
                    <span style={{ fontSize: '0.68rem', color: 'var(--accent)', fontWeight: 500 }}>(A ÷ C, where C={financialSettings?.cDivisorFactor || 1.18})</span>
                  </label>
                  <div style={{
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'rgba(99, 102, 241, 0.08)',
                    border: '1px solid rgba(99, 102, 241, 0.25)',
                    fontSize: '0.9rem',
                    fontWeight: 700,
                    color: '#818cf8'
                  }}>
                    ₹ {Number(formData.netSales).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </div>
                </div>

                {/* GST - Automatically Calculated A - B */}
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <span>GST (A - B)</span>
                    <span style={{ fontSize: '0.68rem', color: '#10b981', fontWeight: 500 }}>({+((((financialSettings?.cDivisorFactor || 1.18) - 1) * 100).toFixed(2))}% Tax Component)</span>
                  </label>
                  <div style={{
                    padding: '8px 12px',
                    borderRadius: 'var(--radius-sm)',
                    background: 'rgba(16, 185, 129, 0.08)',
                    border: '1px solid rgba(16, 185, 129, 0.25)',
                    fontSize: '0.9rem',
                    fontWeight: 700,
                    color: '#10b981'
                  }}>
                    ₹ {Number(formData.gst).toLocaleString('en-IN', { minimumFractionDigits: 2 })}
                  </div>
                </div>
              </div>

              {/* Company account the funds were credited to (bank accounts from the Company Profile) */}
              <div className="form-group" style={{ margin: '14px 0 0', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
                <label htmlFor="credited-account" style={{ fontSize: '0.78rem', fontWeight: 600, marginBottom: '5px', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Funds Credited To (Company Account) {companyAccounts.length > 0 && <span style={{ color: '#ef4444' }}>*</span>}</span>
                  {fieldErrors.creditedAccountId && <span style={{ color: '#ef4444', fontSize: '0.72rem' }}>Fill details</span>}
                </label>
                {companyAccounts.length ? (
                  <select
                    id="credited-account"
                    value={formData.creditedAccountId}
                    onChange={(e) => handleChange('creditedAccountId', e.target.value)}
                    className={fieldErrors.creditedAccountId ? 'client-form-input-error' : ''}
                    style={{ width: '100%', padding: '8px 12px', fontSize: '0.84rem', borderColor: fieldErrors.creditedAccountId ? '#ef4444' : undefined }}
                  >
                    <option value="">-- Select the company account the payment was credited to --</option>
                    {companyAccounts.map(a => <option key={a.id} value={a.id}>{accountLabel(a)}</option>)}
                  </select>
                ) : (
                  <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                    No company bank account is set up yet. A Super Admin adds them in Settings → Company Profile.
                  </div>
                )}
              </div>

              {/* Transaction Numbers List (Up to 5, at least 1 compulsory) */}
              <div style={{ marginTop: '14px', borderTop: '1px solid var(--border-subtle)', paddingTop: '10px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, margin: 0 }}>
                    Transaction / UTR Reference Numbers (1 to 5 IDs, min 1 compulsory) <span style={{ color: '#ef4444' }}>*</span>
                  </label>
                  {formData.transactionNumbers.length < 5 && (
                    <button
                      type="button"
                      onClick={handleAddTxnField}
                      style={{
                        background: 'none',
                        border: 'none',
                        color: 'var(--accent)',
                        fontSize: '0.76rem',
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px'
                      }}
                    >
                      <Plus size={13} /> Add Transaction ID ({formData.transactionNumbers.length}/5)
                    </button>
                  )}
                </div>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '8px' }}>
                  {formData.transactionNumbers.map((txn, idx) => (
                    <div key={idx} style={{ display: 'flex', flexDirection: 'column', gap: '3px' }}>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <input
                        type="text"
                        value={txn}
                        onChange={(e) => handleTxnChange(idx, e.target.value)}
                        placeholder={`Transaction ID ${idx + 1}${idx === 0 ? ' (Compulsory) *' : ''}`}
                        aria-invalid={!!(fieldErrors[`txn_${idx}`] || txnErrors[idx])}
                        className={fieldErrors[`txn_${idx}`] || txnErrors[idx] ? 'client-form-input-error' : ''}
                        style={{
                          flex: 1,
                          padding: '7px 10px',
                          fontSize: '0.82rem',
                          borderColor: fieldErrors[`txn_${idx}`] || txnErrors[idx] ? '#ef4444' : undefined
                        }}
                      />
                      {idx > 0 && (
                        <button
                          type="button"
                          onClick={() => handleRemoveTxnField(idx)}
                          style={{
                            background: 'rgba(239, 68, 68, 0.1)',
                            border: '1px solid rgba(239, 68, 68, 0.25)',
                            color: '#ef4444',
                            borderRadius: 'var(--radius-sm)',
                            padding: '6px',
                            cursor: 'pointer'
                          }}
                          title="Remove this Transaction ID"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                    {txnErrors[idx] && (
                      <span role="alert" style={{ fontSize: '0.72rem', color: '#ef4444' }}>⚠️ {txnErrors[idx]}</span>
                    )}
                    </div>
                  ))}
                  {txnDuplicate && (
                    <div role="alert" style={{ marginTop: '4px', padding: '8px 10px', borderRadius: 'var(--radius-sm)', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.4)', color: '#ef4444', fontSize: '0.76rem', fontWeight: 700 }}>
                      ⚠️ {TXN_DUPLICATE_MESSAGE}. Nothing can be sent until the Transaction / UTR number is corrected.
                    </div>
                  )}
                </div>
              </div>

              {/* Sharing Present: up to 5 employees share the Gross Sales (fixed ₹ or %) */}
              <EmployeeSharingSection
                sharing={employeeSharing}
                onChange={(next) => {
                  setEmployeeSharing(next);
                  if (fieldErrors.employeeSharing) {
                    setFieldErrors(prev => { const copy = { ...prev }; delete copy.employeeSharing; return copy; });
                  }
                }}
                netSales={formData.netSales}
                users={users || []}
                branches={branches || []}
                error={fieldErrors.employeeSharing || ''}
              />
            </div>

            {/* ─── SECTION 4: EXTRA OPTIONS - TRANSACTION ATTACHMENTS ─── */}
            <div style={{
              background: 'linear-gradient(135deg, rgba(99, 102, 241, 0.04) 0%, rgba(16, 185, 129, 0.04) 100%)',
              border: `1px solid ${fieldErrors.attachments ? '#ef4444' : 'var(--accent-border)'}`,
              borderRadius: 'var(--radius-md)',
              padding: '16px'
            }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <Paperclip size={16} color="var(--accent-primary)" />
                  <h4 style={{ margin: 0, fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                    Extra Options: Transaction Attachments (1 to 5 Compulsory) <span style={{ color: '#ef4444' }}>*</span>
                  </h4>
                </div>

                <span style={{
                  fontSize: '0.75rem',
                  padding: '3px 10px',
                  borderRadius: 'var(--radius-full)',
                  background: transactionAttachments.length >= 1 ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)',
                  color: transactionAttachments.length >= 1 ? '#10b981' : '#ef4444',
                  fontWeight: 600
                }}>
                  {transactionAttachments.length} of 5 Files Attached (Min 1 Compulsory)
                </span>
              </div>

              <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '0 0 12px 0' }}>
                Upload payment proofs, UTR receipts, or bank debit advice screenshots (Formats: PDF, JPG, PNG). At least 1 file is compulsory before sending to Super Admin review.
              </p>

              {/* Upload Input & Trigger */}
              <input
                type="file"
                ref={txnAttachmentInputRef}
                multiple
                accept=".pdf,.jpg,.jpeg,.png"
                onChange={handleAttachmentUpload}
                style={{ display: 'none' }}
              />

              <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center', marginBottom: '10px' }}>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => txnAttachmentInputRef.current?.click()}
                  disabled={transactionAttachments.length >= 5}
                  style={{
                    padding: '7px 14px',
                    fontSize: '0.8rem',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    opacity: transactionAttachments.length >= 5 ? 0.6 : 1
                  }}
                >
                  <Upload size={14} /> Upload Attachments (PDF / JPG / PNG)
                </button>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                  Max 5 MB per attachment
                </span>
              </div>

              {/* Attachments List */}
              {transactionAttachments.length === 0 ? (
                <div style={{
                  padding: '16px',
                  textAlign: 'center',
                  border: '1px dashed var(--border-subtle)',
                  borderRadius: 'var(--radius-sm)',
                  color: fieldErrors.attachments ? '#ef4444' : 'var(--text-muted)',
                  fontSize: '0.8rem'
                }}>
                  {fieldErrors.attachments || 'No transaction attachments uploaded yet. At least 1 file is compulsory.'}
                </div>
              ) : (
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '8px' }}>
                  {transactionAttachments.map((att, i) => (
                    <div 
                      key={att.id || i}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 12px',
                        background: 'var(--bg-surface)',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: 'var(--radius-sm)',
                        fontSize: '0.78rem'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', overflow: 'hidden' }}>
                        {att.type?.includes('pdf') ? (
                          <FileText size={16} color="#ef4444" />
                        ) : (
                          <FileImage size={16} color="#3b82f6" />
                        )}
                        <div style={{ overflow: 'hidden' }}>
                          <div style={{ fontWeight: 600, color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                            {att.name}
                          </div>
                          <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{att.size}</span>
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => handleRemoveAttachment(att.id)}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: 'var(--text-muted)',
                          cursor: 'pointer',
                          padding: '4px'
                        }}
                        title="Remove attachment"
                      >
                        <Trash2 size={13} color="#ef4444" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            </fieldset>
          </div>

          {/* Footer Controls */}
          <div 
            className="modal-footer" 
            style={{ 
              padding: '14px 24px', 
              borderTop: '1px solid var(--border-default)', 
              background: 'var(--bg-table-head)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px'
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                Disposition: <strong style={{ color: '#10b981' }}>{dispositionName}</strong>
              </span>
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>•</span>
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                Net: <strong>₹{Number(formData.netSales).toLocaleString('en-IN')}</strong> | GST: <strong>₹{Number(formData.gst).toLocaleString('en-IN')}</strong>
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              {/* Exit Workflow Button */}
              <button 
                type="button" 
                className="btn-secondary" 
                onClick={onClose}
                style={{ padding: '8px 16px', fontSize: '0.84rem' }}
              >
                Cancel / Exit
              </button>

              {/* Send to Review Button */}
              <button 
                type="submit" 
                className="btn-primary" 
                disabled={sendBlocked}
                title={formLocked ? submitLock.message : panBlocked ? PAN_BLOCKED_MESSAGE : txnDuplicate ? TXN_DUPLICATE_MESSAGE : overOldClientCap ? OLD_CLIENT_CAP_MESSAGE : undefined}
                style={{
                  opacity: sendBlocked ? 0.5 : 1,
                  cursor: sendBlocked ? 'not-allowed' : 'pointer',
                  padding: '8px 22px', 
                  fontSize: '0.86rem', 
                  fontWeight: 600, 
                  background: 'linear-gradient(135deg, #6366f1 0%, #4f46e5 100%)',
                  boxShadow: '0 4px 16px rgba(99, 102, 241, 0.4)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px'
                }}
              >
                <Send size={15} /> {sending ? 'Sending…' : formData.clientType === OLD_CLIENT ? 'Send to Telegram Review' : 'Send to Review'}
              </button>
            </div>
          </div>
        </form>

        {/* ─── POPUP: "Kindly contact administrator" (Admin Override Password Modal) ─── */}
        {showOverrideModal && (
          <div 
            style={{
              position: 'fixed',
              inset: 0,
              zIndex: 1300,
              backgroundColor: 'rgba(0, 0, 0, 0.85)',
              backdropFilter: 'blur(8px)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '16px'
            }}
          >
            <div 
              style={{
                maxWidth: '440px',
                width: '100%',
                background: 'var(--bg-modal)',
                border: '1px solid rgba(239, 68, 68, 0.4)',
                borderRadius: 'var(--radius-lg)',
                padding: '24px',
                boxShadow: '0 25px 60px rgba(0, 0, 0, 0.9), 0 0 30px rgba(239, 68, 68, 0.2)'
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
                <div style={{
                  width: '38px',
                  height: '38px',
                  borderRadius: 'var(--radius-md)',
                  background: 'rgba(239, 68, 68, 0.15)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#ef4444'
                }}>
                  <AlertCircle size={22} />
                </div>
                <div>
                  <h3 style={{ margin: 0, fontSize: '1.1rem', color: '#ef4444', fontWeight: 700 }}>
                    Kindly contact administrator
                  </h3>
                  <p style={{ margin: '2px 0 0 0', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                    High-Value Gross Sale Threshold Exceeded
                  </p>
                </div>
              </div>

              <div style={{
                background: 'rgba(239, 68, 68, 0.08)',
                padding: '12px 14px',
                borderRadius: 'var(--radius-sm)',
                marginBottom: '16px',
                fontSize: '0.8rem',
                color: '#fca5a5',
                lineHeight: 1.4
              }}>
                The entered Gross Sale of <strong>₹{Number(formData.grossSales || pendingGrossAmount || 0).toLocaleString('en-IN')}</strong> exceeds the maximum allowed limit of <strong>₹{financialSettings?.maxGrossSales?.toLocaleString('en-IN') || '2,00,000'}</strong> set by the Super Admin.
                <br /><br />
                <em>An administrator password is required to override this restriction and continue.</em>
              </div>

              <form onSubmit={handleVerifyOverridePassword}>
                <div className="form-group" style={{ marginBottom: '14px' }}>
                  <label style={{ fontSize: '0.78rem', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <KeyRound size={13} /> Administrator Override Password
                  </label>
                  <input
                    type="password"
                    value={overridePasswordInput}
                    onChange={(e) => {
                      setOverridePasswordInput(e.target.value);
                      setOverridePasswordError('');
                    }}
                    placeholder={isBackendAuthoritative() ? 'Enter an Admin or Super Admin account password' : 'Enter Admin Password (e.g. admin123)'}
                    autoFocus
                    style={{
                      width: '100%',
                      padding: '8px 12px',
                      fontSize: '0.84rem',
                      borderColor: overridePasswordError ? '#ef4444' : undefined
                    }}
                  />
                  {overridePasswordError && (
                    <span style={{ fontSize: '0.74rem', color: '#ef4444', marginTop: '4px', display: 'block' }}>
                      {overridePasswordError}
                    </span>
                  )}
                </div>

                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px' }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => {
                      setShowOverrideModal(false);
                      setOverridePasswordInput('');
                      setOverridePasswordError('');
                      // Gross Sales follows the Mode of Payment, so it stays as is: Send to Review blocks it until the amounts are lowered or an override is given
                    }}
                    style={{ fontSize: '0.82rem', padding: '6px 14px' }}
                  >
                    Cancel & Cap to Limit
                  </button>

                  <button
                    type="submit"
                    className="btn-primary"
                    style={{
                      fontSize: '0.82rem',
                      padding: '6px 16px',
                      background: 'linear-gradient(135deg, #ef4444 0%, #dc2626 100%)',
                      borderColor: '#ef4444'
                    }}
                  >
                    Authorize Override
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
