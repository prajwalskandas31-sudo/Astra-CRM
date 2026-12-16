import React, { Suspense, useMemo, useState } from 'react';
import { useShowMore, ShowMoreRow } from '../lib/useShowMore';
import { ScheduleDateTimePicker } from './ScheduleDateTimePicker';
import { useCRM, isPaidOrConvertedDisposition } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import {
  PhoneCall,
  PhoneOff,
  Tag,
  Calendar, 
  UserCheck, 
  Layers, 
  Sliders, 
  Send, 
  Clock, 
  X, 
  Check, 
  History,
  Lock,
  ShieldCheck,
  FileText,
  CheckCircle2,
  AlertCircle,
  Search
} from 'lucide-react';
import { lazyNamed } from '../lib/lazyNamed';
import { postCallLocked, LOCKED_POST_CALL } from '../lib/clientInfoLock';
import '../styles/dashboard.css';

// A history entry that records the lead being given to someone ("Allocated to…", "Reassigned to…", …)
const ASSIGN_NOTE = /\b(re)?assign|allocat/i;
// The day (YYYY-MM-DD) the lead was last assigned: the latest assignment note in its history,
// else when it was uploaded or created. Every stored date starts with an ISO day.
function leadAssignedDay(lead) {
  const history = Array.isArray(lead?.history) ? lead.history : [];
  let day = '';
  for (const h of history) {
    const d = String(h?.date || '').slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && ASSIGN_NOTE.test(h?.text || '') && d > day) day = d;
  }
  if (day) return day;
  const fallback = String(lead?.assignedAt || lead?.uploadedAt || lead?.createdAt || lead?.date || history[0]?.date || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(fallback) ? fallback : '';
}
const fmtDay = (iso) => {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
};

// Loaded when first opened: Lead History brings the Excel library, the client form is large
const LeadHistoryBlock = lazyNamed(() => import('./LeadHistoryBlock'), 'LeadHistoryBlock');
const ClientInformationModal = lazyNamed(() => import('./ClientInformationModal'), 'ClientInformationModal');

/**
 * My Workspace (Leads block): the agent's working page. "Assigned Leads" has the disposition
 * shortcuts as a dropdown on top and the assigned leads below it; "Lead Assignment History" beside it.
 * `initialStage` pre-selects a disposition (the dashboard's Leads by Stage opens it that way).
 */
export const MyWorkspace = ({ initialStage = null }) => {
  const { 
    leads, 
    dispositions, 
    updateLeadDisposition, 
    simulatedRole, 
    currentUser, 
    isShortcutEnabled, 
    toggleUserShortcut, 
    userShortcutSettings,
    submitLeadRequest,
    users,
    sales,
    hasPermission
  } = useCRM();
  const { showToast } = useToast();

  const [selectedDispFilter, setSelectedDispFilter] = useState(initialStage || 'All');
  // Which workspace sub-block is open: 'pipeline' (Assigned Leads) | 'history'
  const [activeSubBlock, setActiveSubBlock] = useState('pipeline');
  // Opened again from the dashboard with another stage while already showing
  React.useEffect(() => {
    if (initialStage) {
      setSelectedDispFilter(initialStage);
      setActiveSubBlock('pipeline');
    }
  }, [initialStage]);
  const [activeCallLead, setActiveCallLead] = useState(null);
  const [callNotes, setCallNotes] = useState('');
  const [selectedOutcomeDisp, setSelectedOutcomeDisp] = useState('');
  const [postCallDate, setPostCallDate] = useState('');
  const [postCallTime, setPostCallTime] = useState('');
  const [timeHour, setTimeHour] = useState('10');
  const [timeMinute, setTimeMinute] = useState('00');
  const [timeAmPm, setTimeAmPm] = useState('AM');
  // The Date & Time pop-up of the Post-Call Outcome page
  const [showSchedulePicker, setShowSchedulePicker] = useState(false);

  // Client Information & Locked Selection States (Block 2 Core Requirement)
  const [isSelectionLocked, setIsSelectionLocked] = useState(false);
  const [showClientInfoModal, setShowClientInfoModal] = useState(false);
  const [clientInfoLead, setClientInfoLead] = useState(null);
  const [clientInfoCompleted, setClientInfoCompleted] = useState(false);
  const clientInfoModalUsed = React.useRef(false);
  if (showClientInfoModal) clientInfoModalUsed.current = true;

  // Manage Shortcuts & Request Leads Modals
  const [showManageShortcuts, setShowManageShortcuts] = useState(false);
  const [showRequestLeadsModal, setShowRequestLeadsModal] = useState(false);
  const [reqLanguage, setReqLanguage] = useState('Hindi');
  const [reqQty, setReqQty] = useState(25);
  const [reqNote, setReqNote] = useState('');

  const isSuperAdmin = simulatedRole === 'Super Admin';
  // 'SELF' = the Super Admin's own leads (default), so a lead re-assigned away leaves this list.
  // 'ALL' = whole company; any other value = one user's id.
  const [adminViewUserFilter, setAdminViewUserFilter] = useState('SELF');
  const [phoneQuery, setPhoneQuery] = useState('');
  // Language filter on the Assigned Leads table ('All' = every language)
  const [languageFilter, setLanguageFilter] = useState('All');
  // Assigned-date range on the Assigned Leads table ('' = open end), as YYYY-MM-DD
  const [assignedFrom, setAssignedFrom] = useState('');
  const [assignedTo, setAssignedTo] = useState('');
  const dateFilterOn = Boolean(assignedFrom || assignedTo);

  // Recomputed only when the leads or the filter change, not on every keystroke in the call form
  const scopedLeads = useMemo(() => {
    const knownUserIds = new Set((users || []).map(u => u.id));
    // Does this lead currently belong to `user`? When the lead's owner id is a known user,
    // that id decides, so name/email/legacy-id fields left over from before a re-assignment
    // can't keep the lead in the previous owner's list. Name/email only match legacy leads
    // whose owner id isn't a user id.
    const ownedBy = (l, user) => {
      if (!user) return false;
      if (knownUserIds.has(l.assignedToId)) return l.assignedToId === user.id;
      const name = (user.name || '').trim().toLowerCase();
      const email = (user.email || '').trim().toLowerCase();
      return (
        (user.id && l.assigned_user_id === user.id) ||
        (name && (l.assignedToName || '').trim().toLowerCase() === name) ||
        (email && !!l.assignedToEmail && l.assignedToEmail.trim().toLowerCase() === email)
      );
    };

    return leads.filter(l => {
      // Unassigned leads should NEVER appear in the Assigned Leads Pipeline
      if (l.isUnassigned || !l.assignedToId || l.assignedToId === 'unassigned' || l.assignedToName === 'Unassigned') {
        return false;
      }
      if (isSuperAdmin && (adminViewUserFilter === 'ALL' || adminViewUserFilter === 'AUTO')) return true;
      if (isSuperAdmin && adminViewUserFilter !== 'SELF') {
        return ownedBy(l, users?.find(u => u.id === adminViewUserFilter) || { id: adminViewUserFilter });
      }
      // Own leads: every role, and the Super Admin's default view
      return ownedBy(l, currentUser);
    });
  }, [leads, users, isSuperAdmin, adminViewUserFilter, currentUser]);

  // Assigned-lead counts for the Super Admin's "Show leads of" picker, in one pass over the leads
  const assignedCounts = useMemo(() => {
    if (!isSuperAdmin) return { all: 0, byUser: new Map() };
    const active = (users || []).filter(u => u.status === 'Active');
    const byId = new Map(active.map(u => [u.id, u]));
    const knownIds = new Set((users || []).map(u => u.id));
    const byName = new Map();
    active.forEach(u => { if (!byName.has(u.name)) byName.set(u.name, []); byName.get(u.name).push(u); });
    const byUser = new Map();
    let all = 0;
    leads.forEach(l => {
      if (l.isUnassigned || l.assignedToName === 'Unassigned') return;
      if (l.assignedToId) all += 1;
      if (l.assignedToId === 'unassigned') return;
      // Same rule as the list: a known owner id decides; name only matches legacy leads
      const owners = new Set();
      if (knownIds.has(l.assignedToId)) {
        if (byId.has(l.assignedToId)) owners.add(byId.get(l.assignedToId));
      } else {
        if (byId.has(l.assigned_user_id)) owners.add(byId.get(l.assigned_user_id));
        (byName.get(l.assignedToName) || []).forEach(u => owners.add(u));
      }
      owners.forEach(u => byUser.set(u.id, (byUser.get(u.id) || 0) + 1));
    });
    return { all, byUser };
  }, [leads, users, isSuperAdmin]);

  // Leads inside the assigned-date range. Every count and filter below starts from this list,
  // so the date range works together with "Show leads of", the shortcuts and the language filter.
  const datedLeads = useMemo(() => {
    if (!dateFilterOn) return scopedLeads;
    return scopedLeads.filter(l => {
      const day = leadAssignedDay(l);
      if (!day) return false;
      if (assignedFrom && day < assignedFrom) return false;
      if (assignedTo && day > assignedTo) return false;
      return true;
    });
  }, [scopedLeads, dateFilterOn, assignedFrom, assignedTo]);
  const applyDatePreset = (preset) => {
    const day = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const now = new Date();
    if (preset === 'today') { setAssignedFrom(day(now)); setAssignedTo(day(now)); }
    else if (preset === '7d') { const s = new Date(now); s.setDate(s.getDate() - 6); setAssignedFrom(day(s)); setAssignedTo(day(now)); }
    else if (preset === 'month') { setAssignedFrom(day(new Date(now.getFullYear(), now.getMonth(), 1))); setAssignedTo(day(now)); }
  };

  // Contact-number search: digits only, so "+91 84949-53754" and "8494953754" both match
  const phoneQueryDigits = phoneQuery.replace(/\D/g, '');
  const leadLanguage = (l) => (l.language || 'English').trim();
  // The languages of the leads in view, with how many of each, for the Language filter
  const languageCounts = useMemo(() => {
    const counts = new Map();
    datedLeads.forEach(l => {
      const lang = leadLanguage(l);
      const key = lang.toLowerCase();
      const entry = counts.get(key) || { label: lang, count: 0 };
      entry.count += 1;
      counts.set(key, entry);
    });
    return [...counts.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => a.label.localeCompare(b.label));
  }, [datedLeads]);
  const filteredLeads = datedLeads.filter(l => {
    if (selectedDispFilter !== 'All' && l.disposition !== selectedDispFilter) return false;
    if (languageFilter !== 'All' && leadLanguage(l).toLowerCase() !== languageFilter) return false;
    if (phoneQueryDigits && !String(l.phone || '').replace(/\D/g, '').includes(phoneQueryDigits)) return false;
    return true;
  });
  const leadRows = useShowMore(filteredLeads);

  // Dynamic counter sync for 'New Lead' status (Block 2 & Block 3 Report requirement)
  const newLeadsCount = scopedLeads.filter(l => l.disposition === 'New Lead').length;

  const selectedDispObj = dispositions.find(d => d.name === selectedOutcomeDisp);
  const requiresDateTime = selectedDispObj?.requiresDateTimePicker || false;

  const handleSimulateCallDisconnect = (lead) => {
    setActiveCallLead(lead);
    const enabledDisps = dispositions.filter(d => isShortcutEnabled(currentUser?.id, d.id));
    const isLeadDispEnabled = lead.disposition && enabledDisps.some(d => d.name === lead.disposition);
    const initialDisp = isLeadDispEnabled 
      ? lead.disposition 
      : (enabledDisps[0]?.name || '');
    setSelectedOutcomeDisp(initialDisp);
    
    // Check if initial disposition is already Paid or Converted
    if (isPaidOrConvertedDisposition(initialDisp)) {
      setIsSelectionLocked(true);
      setClientInfoCompleted(!!lead.clientInfoSubmitted);
    } else {
      setIsSelectionLocked(false);
      setClientInfoCompleted(false);
    }

    // Parse existing scheduled time if present
    if (lead.dispositionScheduledAt) {
      const parts = lead.dispositionScheduledAt.split(' ');
      setPostCallDate(parts[0] || '');
      if (parts[1]) {
        const timeParts = parts[1].split(':');
        let hr = parseInt(timeParts[0], 10) || 10;
        const mn = timeParts[1] ? String(timeParts[1]).padStart(2, '0').slice(0, 2) : '00';
        let ampm = parts[2] || (hr >= 12 ? 'PM' : 'AM');
        if (hr > 12) hr -= 12;
        if (hr === 0) hr = 12;
        const hrStr = String(hr).padStart(2, '0');
        setTimeHour(hrStr);
        setTimeMinute(mn);
        setTimeAmPm(ampm.toUpperCase());
        setPostCallTime(`${hrStr}:${mn} ${ampm.toUpperCase()}`);
      } else {
        setTimeHour('10');
        setTimeMinute('00');
        setTimeAmPm('AM');
        setPostCallTime('10:00 AM');
      }
    } else {
      setPostCallDate('');
      setTimeHour('10');
      setTimeMinute('00');
      setTimeAmPm('AM');
      setPostCallTime('10:00 AM');
    }
    setCallNotes('');
  };

  // Outcome Selection with Automatic Locking & Client Information Launch
  const handleSelectOutcomeDisp = (dispName) => {
    // If selection is already locked to a Paid/Converted disposition, block changing to any other disposition
    if (isSelectionLocked && selectedOutcomeDisp !== dispName) {
      showToast(`Selection is locked to '${selectedOutcomeDisp}'. Changing disposition is prevented.`, 'warning');
      return;
    }

    setSelectedOutcomeDisp(dispName);

    // A disposition with "Enable Date & Time Picker" on opens the Date & Time pop-up straight away
    if (dispositions.find(d => d.name === dispName)?.requiresDateTimePicker) {
      setShowSchedulePicker(true);
    }

    // When an agent selects a "Paid" or "Converted" disposition:
    if (isPaidOrConvertedDisposition(dispName)) {
      setIsSelectionLocked(true);
      setClientInfoLead(activeCallLead);
      setShowClientInfoModal(true);
      showToast(`'${dispName}' selected: Selection locked to prevent changes. Launching Client Information Page...`, 'info');
    }
  };

  // Direct quick conversion trigger from leads table
  const handleDirectConvertToPaid = (lead) => {
    setActiveCallLead(lead);
    setSelectedOutcomeDisp('Paid / Converted');
    setIsSelectionLocked(true);
    setClientInfoLead(lead);
    setShowClientInfoModal(true);
    showToast(`Launching Client Information Page for '${lead.contactPerson}' (Selection Locked: Paid / Converted).`, 'info');
  };

  // View Client Information for converted leads
  const handleViewClientInfo = (lead) => {
    setClientInfoLead(lead);
    setSelectedOutcomeDisp(lead.disposition || 'Paid / Converted');
    setShowClientInfoModal(true);
  };

  // Close post-call modal and clean up state
  const handleClosePostCallModal = () => {
    setShowSchedulePicker(false);
    setActiveCallLead(null);
    setIsSelectionLocked(false);
    setClientInfoCompleted(false);
    setCallNotes('');
    setPostCallDate('');
    setPostCallTime('');
  };

  const handlePostCallSubmit = (e) => {
    e.preventDefault();
    if (!activeCallLead || !selectedOutcomeDisp) return;

    // Strict Enforcement: If Paid or Converted, mandatory Client Information must be completed
    if (isPaidOrConvertedDisposition(selectedOutcomeDisp) && !clientInfoCompleted && !activeCallLead.clientInfoSubmitted) {
      showToast('Please submit the Client Information Page to finalize Paid / Converted disposition.', 'warning');
      setClientInfoLead(activeCallLead);
      setShowClientInfoModal(true);
      return;
    }

    const selectedOutcomeObj = dispositions.find(d => d.name === selectedOutcomeDisp);
    if (selectedOutcomeObj && !isShortcutEnabled(currentUser?.id, selectedOutcomeObj.id)) {
      showToast(`Disposition '${selectedOutcomeDisp}' is disabled in your shortcuts settings.`, 'warning');
      return;
    }

    const selectedTime = (timeHour && timeMinute && timeAmPm) ? `${timeHour}:${timeMinute} ${timeAmPm}` : postCallTime;

    if (requiresDateTime) {
      if (!postCallDate || !selectedTime) {
        showToast('Both Date and Time are mandatory for this disposition outcome.', 'warning');
        return;
      }
    }

    const formattedDateTime = (postCallDate && selectedTime) ? `${postCallDate} ${selectedTime}` : (postCallDate || '');

    updateLeadDisposition(activeCallLead.id, selectedOutcomeDisp, callNotes, formattedDateTime);
    showToast(`Lead '${activeCallLead.contactPerson}' updated to disposition [${selectedOutcomeDisp}].`, 'success');
    handleClosePostCallModal();
  };

  const handleLeadRequestSubmit = (e) => {
    e.preventDefault();
    const qty = parseInt(reqQty, 10);
    if (isNaN(qty) || qty <= 0) {
      showToast('Please enter a valid lead quantity.', 'warning');
      return;
    }
    submitLeadRequest(reqLanguage, qty, reqNote);
    showToast(`Lead request for ${qty} ${reqLanguage} leads submitted to Super Admin.`, 'success');
    setShowRequestLeadsModal(false);
    setReqNote('');
  };

  // User-level shortcuts filter (User_Shortcut_Settings)
  const visibleDispositions = dispositions.filter(d => isShortcutEnabled(currentUser?.id, d.id));

  // Lead count per disposition for the shortcut dropdown, in one pass
  const dispCounts = useMemo(() => {
    const counts = new Map();
    datedLeads.forEach(l => counts.set(l.disposition, (counts.get(l.disposition) || 0) + 1));
    return counts;
  }, [datedLeads]);
  // A stage picked on the dashboard can be a disposition switched off in the shortcuts: keep it selectable
  const filterIsHidden = selectedDispFilter !== 'All' && !visibleDispositions.some(d => d.name === selectedDispFilter);

  const workspaceTabs = [
    { id: 'pipeline', label: 'Assigned Leads', icon: Layers, show: true },
    { id: 'history', label: 'Lead Assignment History', icon: History, show: hasPermission('lead-history') }
  ].filter(t => t.show);

  return (
    <div className="dash-page">
      <div className="dash-workspace-head">
        <h3>My Workspace</h3>
        <div className="dash-pills">
          <span className="dash-pill" title="Leads not yet called. Every uploaded or assigned lead starts as New Lead."><UserCheck size={13} /> New leads waiting <strong>{newLeadsCount}</strong></span>
          <span className="dash-pill" title={`Role scope: ${simulatedRole}`}><Layers size={13} /> In pipeline <strong>{scopedLeads.length}</strong></span>
        </div>
      </div>

      {workspaceTabs.length > 1 && (
        <div className="dash-tabs" role="tablist" aria-label="My Workspace">
          {workspaceTabs.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={activeSubBlock === id}
              className={activeSubBlock === id ? 'is-active' : ''}
              onClick={() => setActiveSubBlock(id)}
            >
              <Icon size={15} /> {label}
            </button>
          ))}
        </div>
      )}

      {activeSubBlock === 'pipeline' && (
      <>
      {/* Disposition Shortcuts: one dropdown on top of the assigned leads */}
      <div className="directory-card ws-shortcuts">
        <div className="ws-shortcuts-field">
          <label htmlFor="ws-disp-filter" className="ws-shortcuts-label">
            <Tag size={13} /> Disposition Shortcuts
          </label>
          <div className="ws-shortcuts-row">
            <select
              id="ws-disp-filter"
              className={`ws-shortcuts-select ${selectedDispFilter !== 'All' ? 'is-filtered' : ''}`}
              value={selectedDispFilter}
              onChange={(e) => setSelectedDispFilter(e.target.value)}
              title="Show only the leads with this disposition"
            >
              <option value="All">All Dispositions ({datedLeads.length})</option>
              {visibleDispositions.map(d => (
                <option key={d.id} value={d.name}>{d.name} ({dispCounts.get(d.name) || 0})</option>
              ))}
              {filterIsHidden && (
                <option value={selectedDispFilter}>{selectedDispFilter} ({dispCounts.get(selectedDispFilter) || 0})</option>
              )}
            </select>
            {selectedDispFilter !== 'All' && (
              <button type="button" className="ws-clear-btn" onClick={() => setSelectedDispFilter('All')} title="Show all dispositions" aria-label="Clear disposition filter">
                <X size={14} />
              </button>
            )}
          </div>
          {visibleDispositions.length === 0 && (
            <span className="ws-shortcuts-hint">All shortcuts are switched off. Use Manage Shortcuts to turn some on.</span>
          )}
        </div>

        <div className="ws-shortcuts-field ws-date-field">
          <span className="ws-shortcuts-label" id="ws-date-label">
            <Calendar size={13} /> Assigned Date Range
          </span>
          <div className={`ws-date-range ${dateFilterOn ? 'is-filtered' : ''}`} role="group" aria-labelledby="ws-date-label">
            <input
              type="date"
              value={assignedFrom}
              max={assignedTo || undefined}
              onChange={(e) => setAssignedFrom(e.target.value)}
              aria-label="Assigned from date"
              title="From date"
            />
            <span className="ws-date-sep">to</span>
            <input
              type="date"
              value={assignedTo}
              min={assignedFrom || undefined}
              onChange={(e) => setAssignedTo(e.target.value)}
              aria-label="Assigned to date"
              title="To date"
            />
            {dateFilterOn && (
              <button type="button" className="ws-date-clear" onClick={() => { setAssignedFrom(''); setAssignedTo(''); }} title="Clear the date range" aria-label="Clear date range">
                <X size={14} />
              </button>
            )}
          </div>
          <div className="ws-date-presets">
            <button type="button" onClick={() => applyDatePreset('today')}>Today</button>
            <button type="button" onClick={() => applyDatePreset('7d')}>Last 7 days</button>
            <button type="button" onClick={() => applyDatePreset('month')}>This month</button>
          </div>
        </div>

        <div className="ws-shortcuts-actions">
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setShowManageShortcuts(true)}
            title="Choose which dispositions appear in your shortcuts and the post-call outcome"
          >
            <Sliders size={13} /> Manage Shortcuts
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => setShowRequestLeadsModal(true)}
            title="Request more leads from the Super Admin"
          >
            <Send size={13} /> Request Leads
          </button>
        </div>
      </div>

      {/* Post-Call Workflow Alert Banner */}
      <div className="alert-box alert-info" style={{ margin: 0, padding: '12px 16px', alignItems: 'center' }}>
        <PhoneOff size={18} style={{ flexShrink: 0 }} />
        <div style={{ flex: 1 }}>
          <strong style={{ fontSize: '0.86rem' }}>After each call:</strong>
          <span style={{ fontSize: '0.8rem', display: 'block', color: 'var(--text-secondary)' }}>
            Click "Call Disconnect" on the lead you just called to record the outcome (and a follow-up date and time if needed).
          </span>
        </div>
      </div>

      {/* Leads Table - Strict Block 2 Schema (5 Columns) */}
      <div className="directory-card">
        <div className="directory-toolbar">
          <div className="directory-title-area">
            <h3>Assigned Leads</h3>
            <p>
              {isSuperAdmin && adminViewUserFilter !== 'SELF'
                ? (adminViewUserFilter === 'ALL' || adminViewUserFilter === 'AUTO'
                    ? `Whole company • ${scopedLeads.length} assigned ${scopedLeads.length === 1 ? 'lead' : 'leads'}`
                    : `${users?.find(u => u.id === adminViewUserFilter)?.name || 'User'} (${users?.find(u => u.id === adminViewUserFilter)?.role || 'User'}) • ${scopedLeads.length} assigned ${scopedLeads.length === 1 ? 'lead' : 'leads'}`)
                : `Your leads • ${scopedLeads.length} assigned ${scopedLeads.length === 1 ? 'lead' : 'leads'}`}
              {selectedDispFilter !== 'All' && ` • showing ${filteredLeads.length} ${selectedDispFilter}`}
              {phoneQueryDigits && ` • ${filteredLeads.length} matching ${phoneQuery.trim()}`}
              {dateFilterOn && ` • ${datedLeads.length} assigned ${assignedFrom && assignedTo ? (assignedFrom === assignedTo ? `on ${fmtDay(assignedFrom)}` : `${fmtDay(assignedFrom)} – ${fmtDay(assignedTo)}`) : assignedFrom ? `since ${fmtDay(assignedFrom)}` : `up to ${fmtDay(assignedTo)}`}`}
              {languageFilter !== 'All' && ` • ${filteredLeads.length} in ${languageCounts.find(c => c.key === languageFilter)?.label || languageFilter}`}
            </p>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>

            <div className="search-input-wrapper" style={{ width: '220px' }}>
              <Search className="search-icon" size={14} />
              <input
                type="search"
                inputMode="tel"
                placeholder="Search by contact number..."
                value={phoneQuery}
                onChange={(e) => setPhoneQuery(e.target.value)}
                style={{ paddingLeft: '32px', height: '34px', fontSize: '0.82rem' }}
                aria-label="Search assigned leads by contact number"
              />
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 600 }}>Language:</span>
              <select
                value={languageFilter}
                onChange={(e) => setLanguageFilter(e.target.value)}
                aria-label="Filter assigned leads by language"
                className={languageFilter !== 'All' ? 'is-filtered' : ''}
                style={{ fontSize: '0.8rem', padding: '5px 10px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: `1px solid ${languageFilter !== 'All' ? 'var(--accent)' : 'var(--border-color)'}`, color: 'var(--text-primary)' }}
              >
                <option value="All">All languages ({datedLeads.length})</option>
                {languageCounts.map(c => (
                  <option key={c.key} value={c.key}>{c.label} ({c.count})</option>
                ))}
                {languageFilter !== 'All' && !languageCounts.some(c => c.key === languageFilter) && (
                  <option value={languageFilter}>{languageFilter} (0)</option>
                )}
              </select>
            </div>

            {isSuperAdmin && (
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 600 }}>Show leads of:</span>
                <select
                  value={adminViewUserFilter}
                  onChange={(e) => setAdminViewUserFilter(e.target.value)}
                  style={{ fontSize: '0.8rem', padding: '5px 10px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-primary)' }}
                >
                  <option value="SELF">My Leads ({adminViewUserFilter === 'SELF' ? scopedLeads.length : (assignedCounts.byUser.get(currentUser?.id) || 0)})</option>
                  <option value="ALL">All Assigned Leads ({assignedCounts.all})</option>
                  <optgroup label="One user">
                    {users?.filter(u => u.status === 'Active').map(u => {
                      const count = assignedCounts.byUser.get(u.id) || 0;
                      return (
                        <option key={u.id} value={u.id}>
                          {u.name} ({u.role}) — {count} Assigned Leads
                        </option>
                      );
                    })}
                  </optgroup>
                </select>
              </div>
            )}
          </div>
        </div>

        <div className="table-responsive">
          <table className="crm-table">
            <thead>
              <tr>
                <th style={{ width: '64px' }}>S. NO.</th>
                <th>CONTACT NAME</th>
                <th>CONTACT NUMBER</th>
                <th>LANGUAGE</th>
                <th>CURRENT DISPOSITION</th>
                <th>POST CALL ACTION</th>
              </tr>
            </thead>
            <tbody>
              {filteredLeads.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                    {dateFilterOn && !phoneQueryDigits && selectedDispFilter === 'All' && languageFilter === 'All'
                      ? 'No leads were assigned in this date range.'
                      : languageFilter !== 'All' && !phoneQueryDigits && selectedDispFilter === 'All'
                      ? 'No assigned leads in this language.'
                      : phoneQueryDigits
                      ? `No assigned lead with a contact number matching "${phoneQuery.trim()}".`
                      : selectedDispFilter === 'All' ? 'No leads assigned yet.' : `No leads with the disposition "${selectedDispFilter}".`}
                  </td>
                </tr>
              ) : (
                leadRows.visible.map((l, idx) => (
                  <tr key={l.id}>
                    {/* S. No.: the lead's position in the list as filtered */}
                    <td style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{idx + 1}</td>

                    {/* 1. CONTACT NAME */}
                    <td style={{ fontWeight: 600 }}>{l.contactPerson}</td>

                    {/* 2. CONTACT NUMBER */}
                    <td>{l.phone}</td>

                    {/* 3. LANGUAGE */}
                    <td>
                      <span className="badge" style={{ backgroundColor: 'var(--bg-input)', border: '1px solid var(--border-color)', fontSize: '0.76rem' }}>
                        {l.language || 'English'}
                      </span>
                    </td>

                    {/* 4. CURRENT DISPOSITION + Scheduled Date/Time directly underneath */}
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '4px' }}>
                        <span 
                          className="badge badge-disposition" 
                          style={{ 
                            fontSize: '0.8rem',
                            backgroundColor: isPaidOrConvertedDisposition(l.disposition) ? 'rgba(16, 185, 129, 0.15)' : undefined,
                            color: isPaidOrConvertedDisposition(l.disposition) ? '#10b981' : undefined,
                            borderColor: isPaidOrConvertedDisposition(l.disposition) ? 'rgba(16, 185, 129, 0.35)' : undefined
                          }}
                        >
                          {isPaidOrConvertedDisposition(l.disposition) ? <ShieldCheck size={11} color="#10b981" /> : <Tag size={11} />} {l.disposition || 'New Lead'}
                        </span>

                        {/* View Client Info Button if converted or details submitted */}
                        {(isPaidOrConvertedDisposition(l.disposition) || l.clientInfoSubmitted || l.clientInfo) && (
                          <button
                            type="button"
                            onClick={() => handleViewClientInfo(l)}
                            className="btn-secondary"
                            style={{
                              padding: '2px 8px',
                              fontSize: '0.72rem',
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '4px',
                              color: '#10b981',
                              borderColor: 'rgba(16, 185, 129, 0.3)'
                            }}
                            title="View submitted client information form"
                          >
                            <FileText size={11} /> Client Info
                          </button>
                        )}

                        {l.dispositionScheduledAt && (
                          <div style={{
                            fontSize: '0.74rem',
                            color: 'var(--text-muted)',
                            marginTop: '2px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '4px'
                          }}>
                            <Calendar size={11} color="var(--accent-primary)" /> {l.dispositionScheduledAt}
                          </div>
                        )}
                      </div>
                    </td>

                    {/* 5. POST CALL ACTION: locked from Send to Review until the client e-Signs (not for the Super Admin) */}
                    <td>
                      {(() => {
                        const locked = !isSuperAdmin && postCallLocked(l, sales);
                        const lockedStyle = locked ? { opacity: 0.5, cursor: 'not-allowed' } : {};
                        return (
                      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }} title={locked ? LOCKED_POST_CALL : undefined}>
                        <button
                          className="btn-primary"
                          style={{ padding: '6px 12px', fontSize: '0.78rem', ...lockedStyle }}
                          disabled={locked}
                          onClick={() => handleSimulateCallDisconnect(l)}
                        >
                          <PhoneOff size={13} /> Call Disconnect
                        </button>

                        {!isPaidOrConvertedDisposition(l.disposition) && (
                          <button
                            type="button"
                            className="btn-secondary"
                            style={{
                              padding: '6px 10px',
                              fontSize: '0.78rem',
                              color: '#10b981',
                              borderColor: 'rgba(16, 185, 129, 0.35)',
                              background: 'rgba(16, 185, 129, 0.08)',
                              ...lockedStyle
                            }}
                            disabled={locked}
                            onClick={() => handleDirectConvertToPaid(l)}
                            title="Lock selection to Paid / Converted and open Client Information Page"
                          >
                            <Lock size={12} /> Convert to Paid
                          </button>
                        )}
                        {locked && (
                          <span style={{ flexBasis: '100%', fontSize: '0.7rem', color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                            <Lock size={10} /> Locked until e-Sign
                          </span>
                        )}
                      </div>
                        );
                      })()}
                    </td>
                  </tr>
                ))
              )}
              <ShowMoreRow more={leadRows} />
            </tbody>
          </table>
        </div>
      </div>
      </>
      )}

      {/* ============================================================ */}
      {/* HISTORY — Lead Assignment History (All Roles)              */}
      {/* ============================================================ */}
      {activeSubBlock === 'history' && hasPermission('lead-history') && <Suspense fallback={null}><LeadHistoryBlock /></Suspense>}

      {/* Post-Call Disconnect Modal */}
      {activeCallLead && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '520px' }}>
            <div className="modal-header">
              <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <PhoneCall size={18} color="var(--accent-primary)" /> Post-Call Outcome & Disposition
              </h3>
              <button className="modal-close-btn" onClick={handleClosePostCallModal} title="Exit Workflow / Close">×</button>
            </div>
            <form onSubmit={handlePostCallSubmit}>
              <div className="modal-body">
                <div className="alert-box alert-info" style={{ marginBottom: '14px' }}>
                  Updating outcome for: <strong>{activeCallLead.contactPerson}</strong> ({activeCallLead.phone}) • Language: <strong>{activeCallLead.language || 'English'}</strong>
                </div>

                {/* Locked Selection Notification Banner */}
                {isSelectionLocked && (
                  <div style={{
                    marginBottom: '16px',
                    padding: '12px 16px',
                    backgroundColor: 'rgba(16, 185, 129, 0.1)',
                    border: '1px solid rgba(16, 185, 129, 0.35)',
                    borderRadius: 'var(--radius-md)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <div style={{
                        width: '32px',
                        height: '32px',
                        borderRadius: '50%',
                        background: 'rgba(16, 185, 129, 0.2)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        color: '#10b981',
                        flexShrink: 0
                      }}>
                        <Lock size={16} />
                      </div>
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                          <strong style={{ fontSize: '0.84rem', color: '#10b981' }}>Selection Locked: {selectedOutcomeDisp}</strong>
                        </div>
                        <p style={{ margin: '2px 0 0 0', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                          {clientInfoCompleted 
                            ? '✓ Mandatory Client Information submitted.' 
                            : 'Selection is locked to prevent changes. Complete mandatory client details to proceed.'}
                        </p>
                      </div>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => {
                          setClientInfoLead(activeCallLead);
                          setShowClientInfoModal(true);
                        }}
                        style={{
                          fontSize: '0.76rem',
                          padding: '6px 12px',
                          background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
                          borderColor: '#10b981',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '5px',
                          boxShadow: '0 2px 8px rgba(16, 185, 129, 0.3)'
                        }}
                        title="Open Client Information Page"
                      >
                        <FileText size={12} /> {clientInfoCompleted ? 'Review Client Form' : 'Launch Client Page'}
                      </button>

                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => {
                          setIsSelectionLocked(false);
                          setClientInfoCompleted(false);
                          setSelectedOutcomeDisp('Interested');
                          showToast('Selection unlocked. Exited client conversion workflow.', 'info');
                        }}
                        style={{ fontSize: '0.74rem', padding: '6px 10px' }}
                        title="Unlock disposition selection to select another outcome"
                      >
                        Unlock
                      </button>
                    </div>
                  </div>
                )}

                <div className="form-group" style={{ marginBottom: '16px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <label style={{ fontWeight: 600, margin: 0 }}>Select Disposition Outcome:</label>
                    {isSelectionLocked && (
                      <span style={{ fontSize: '0.72rem', color: '#10b981', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <Lock size={11} /> Locked to prevent changes
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '8px' }}>
                    {visibleDispositions.map(d => {
                      const isSelected = selectedOutcomeDisp === d.name;
                      const isButtonLocked = isSelectionLocked && !isSelected;

                      return (
                        <button
                          key={d.id}
                          type="button"
                          disabled={isButtonLocked}
                          onClick={() => handleSelectOutcomeDisp(d.name)}
                          style={{
                            padding: '9px 12px',
                            borderRadius: 'var(--radius-md)',
                            border: isSelected ? '1px solid var(--accent-primary)' : '1px solid var(--border-color)',
                            backgroundColor: isSelected ? 'var(--accent-soft)' : 'var(--bg-input)',
                            color: isSelected ? 'var(--accent-primary)' : 'var(--text-primary)',
                            fontWeight: isSelected ? 600 : 400,
                            textAlign: 'left',
                            fontSize: '0.82rem',
                            cursor: isButtonLocked ? 'not-allowed' : 'pointer',
                            opacity: isButtonLocked ? 0.45 : 1,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: '6px',
                            transition: 'all 0.15s ease'
                          }}
                          title={isButtonLocked ? `Selection is locked to '${selectedOutcomeDisp}'` : d.name}
                        >
                          <span style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                            <Tag size={12} /> {d.name}
                          </span>
                          {isSelected && isSelectionLocked && isPaidOrConvertedDisposition(selectedOutcomeDisp) && (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', color: '#10b981', fontSize: '0.72rem', fontWeight: 700 }}>
                              <Lock size={12} /> Locked
                            </span>
                          )}
                          {d.requiresDateTimePicker && (
                            <Calendar size={12} color="var(--warning-color, #f59e0b)" title="Requires Date & Time Picker" />
                          )}
                        </button>
                      );
                    })}
                    {visibleDispositions.length === 0 && (
                      <div style={{
                        gridColumn: '1 / -1',
                        padding: '14px',
                        textAlign: 'center',
                        color: 'var(--text-muted)',
                        fontSize: '0.82rem',
                        background: 'var(--bg-input)',
                        border: '1px dashed var(--border-color)',
                        borderRadius: 'var(--radius-md)'
                      }}>
                        All disposition shortcuts are currently disabled in Manage Shortcuts. Please enable at least one shortcut to select an outcome.
                      </div>
                    )}
                  </div>
                </div>

                {/* Date & Time for dispositions that need one: chosen in the pop-up, summarised here */}
                {requiresDateTime && (
                  <div className="form-group" style={{
                    marginBottom: '16px',
                    padding: '12px 14px',
                    backgroundColor: 'rgba(245, 158, 11, 0.08)',
                    border: '1px solid rgba(245, 158, 11, 0.3)',
                    borderRadius: 'var(--radius-md)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '12px',
                    flexWrap: 'wrap'
                  }}>
                    <div>
                      <label style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px', color: '#f59e0b', fontSize: '0.84rem', margin: 0 }}>
                        <Calendar size={15} /> Date &amp; Time *
                      </label>
                      <div style={{ fontSize: '0.84rem', marginTop: '4px', color: postCallDate ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                        {postCallDate
                          ? <><strong>{new Date(`${postCallDate}T00:00:00`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })}</strong> at <strong>{Number(timeHour)}:{timeMinute} {timeAmPm}</strong></>
                          : `Not set yet. '${selectedOutcomeDisp}' needs a date and time.`}
                      </div>
                    </div>
                    <button type="button" className="btn-secondary" onClick={() => setShowSchedulePicker(true)}
                      style={{ fontSize: '0.78rem', padding: '6px 12px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}>
                      <Clock size={13} /> {postCallDate ? 'Change' : 'Pick Date & Time'}
                    </button>
                  </div>
                )}

                <div className="form-group">
                  <label style={{ fontWeight: 600 }}>Post-Call Interaction Notes</label>
                  <textarea
                    rows={3}
                    value={callNotes}
                    onChange={(e) => setCallNotes(e.target.value)}
                    placeholder="Enter discussion summary, follow-up requirements, or client feedback..."
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn-secondary" onClick={handleClosePostCallModal}>Cancel</button>
                <button 
                  type="submit" 
                  className="btn-primary"
                  disabled={
                    (selectedDispObj && !isShortcutEnabled(currentUser?.id, selectedDispObj.id)) ||
                    (requiresDateTime && (!postCallDate || !timeHour || !timeMinute || !timeAmPm))
                  }
                >
                  Save Disposition Log
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ScheduleDateTimePicker
        open={Boolean(activeCallLead) && showSchedulePicker && requiresDateTime}
        dispositionName={selectedOutcomeDisp}
        leadName={activeCallLead?.contactPerson}
        initialDate={postCallDate}
        initialHour={timeHour}
        initialMinute={timeMinute}
        initialAmPm={timeAmPm}
        onCancel={() => setShowSchedulePicker(false)}
        onConfirm={({ date, hour, minute, ampm }) => {
          setPostCallDate(date);
          setTimeHour(hour);
          setTimeMinute(minute);
          setTimeAmPm(ampm);
          setPostCallTime(`${hour}:${minute} ${ampm}`);
          setShowSchedulePicker(false);
        }}
      />

      {/* ============================================================ */}
      {/* MANAGE SHORTCUTS MODAL (USER_SHORTCUT_SETTINGS ISOLATION)   */}
      {/* ============================================================ */}
      {showManageShortcuts && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '520px' }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Sliders size={18} color="var(--accent-primary)" />
                <h3 style={{ margin: 0 }}>Manage Shortcuts Panel</h3>
              </div>
              <button className="modal-close-btn" onClick={() => setShowManageShortcuts(false)}>×</button>
            </div>

            <div className="modal-body">
              <div className="alert-box alert-info" style={{ marginBottom: '14px', fontSize: '0.78rem' }}>
                <strong>Workspace Configuration ({simulatedRole}):</strong> Toggling off a shortcut removes that quick-action button from your bar and hides that disposition completely from the Post-Call Outcome modal ({currentUser?.name || simulatedRole}). This applies across all profiles and role levels without altering central master dispositions.
              </div>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                {dispositions.map(disp => {
                  const isEnabled = isShortcutEnabled(currentUser?.id, disp.id);

                  return (
                    <div
                      key={disp.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '10px 14px',
                        background: 'var(--bg-input)',
                        border: '1px solid var(--border-color)',
                        borderRadius: 'var(--radius-md)'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                        <Tag size={14} color="var(--accent-primary)" />
                        <div>
                          <strong style={{ fontSize: '0.86rem', color: 'var(--text-primary)' }}>{disp.name}</strong>
                          {disp.requiresDateTimePicker && (
                            <span style={{ fontSize: '0.7rem', color: '#f59e0b', display: 'flex', alignItems: 'center', gap: '3px', marginTop: '2px' }}>
                              <Clock size={10} /> Date & Time Compulsory
                            </span>
                          )}
                        </div>
                      </div>

                      <button
                        type="button"
                        onClick={() => toggleUserShortcut(currentUser?.id, disp.id)}
                        className={isEnabled ? "btn-primary" : "btn-secondary"}
                        style={{
                          fontSize: '0.74rem',
                          padding: '4px 12px',
                          borderRadius: 'var(--radius-full)',
                          minWidth: '95px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          gap: '5px'
                        }}
                      >
                        {isEnabled ? (
                          <>
                            <Check size={12} /> Active
                          </>
                        ) : (
                          'Disabled'
                        )}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
              <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                Preferences saved automatically to User_Shortcut_Settings.
              </span>
              <button type="button" className="btn-primary" onClick={() => setShowManageShortcuts(false)}>
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* REQUEST LEADS MODAL (NON-ADMIN DIRECT INBOUND ACCESS)       */}
      {/* ============================================================ */}
      {showRequestLeadsModal && (
        <div className="modal-overlay">
          <div className="modal-content" style={{ maxWidth: '480px' }}>
            <div className="modal-header">
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <Send size={18} color="var(--accent-primary)" />
                <h3 style={{ margin: 0 }}>Request Inbound Leads</h3>
              </div>
              <button className="modal-close-btn" onClick={() => setShowRequestLeadsModal(false)}>×</button>
            </div>

            <form onSubmit={handleLeadRequestSubmit}>
              <div className="modal-body">
                <div className="alert-box alert-info" style={{ marginBottom: '14px', fontSize: '0.78rem' }}>
                  Submitting as: <strong>{currentUser?.name || 'User'}</strong> ({simulatedRole}). The request goes to the Super Admin's Lead Summary queue.
                </div>

                <div className="form-group" style={{ marginBottom: '12px' }}>
                  <label style={{ fontWeight: 600, fontSize: '0.82rem' }}>Required Language *</label>
                  <select 
                    value={reqLanguage} 
                    onChange={(e) => setReqLanguage(e.target.value)}
                    required
                  >
                    <option value="Hindi">Hindi</option>
                    <option value="English">English</option>
                    <option value="Kannada">Kannada</option>
                    <option value="Marathi">Marathi</option>
                    <option value="Tamil">Tamil</option>
                    <option value="Telugu">Telugu</option>
                    <option value="Malayalam">Malayalam</option>
                    <option value="Bengali">Bengali</option>
                  </select>
                </div>

                <div className="form-group" style={{ marginBottom: '12px' }}>
                  <label style={{ fontWeight: 600, fontSize: '0.82rem' }}>Requested Lead Quantity *</label>
                  <input
                    type="number"
                    min="1"
                    max="500"
                    value={reqQty}
                    onChange={(e) => setReqQty(e.target.value)}
                    required
                  />
                </div>

                <div className="form-group">
                  <label style={{ fontWeight: 600, fontSize: '0.82rem' }}>Campaign / Outreach Note</label>
                  <textarea
                    rows={3}
                    value={reqNote}
                    onChange={(e) => setReqNote(e.target.value)}
                    placeholder="e.g. High dial volume expected today; need fresh inbound pipeline..."
                  />
                </div>
              </div>

              <div className="modal-footer">
                <button type="button" className="btn-secondary" onClick={() => setShowRequestLeadsModal(false)}>
                  Cancel
                </button>
                <button type="submit" className="btn-primary" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Send size={14} /> Send Request to Super Admin
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* CLIENT INFORMATION PAGE MODAL (BLOCK 2 MANDATORY WORKFLOW)  */}
      {/* ============================================================ */}
      {/* Its code loads on first open; it then stays mounted so a half-filled form survives closing */}
      {clientInfoModalUsed.current && <Suspense fallback={null}>
      <ClientInformationModal
        isOpen={showClientInfoModal}
        lead={clientInfoLead || activeCallLead}
        dispositionName={selectedOutcomeDisp || 'Paid / Converted'}
        onClose={() => setShowClientInfoModal(false)}
        onSuccess={(submittedData) => {
          setClientInfoCompleted(true);
          if (activeCallLead) {
            setActiveCallLead(prev => ({
              ...prev,
              disposition: selectedOutcomeDisp || 'Paid / Converted',
              clientInfo: submittedData,
              clientInfoSubmitted: true
            }));
          }
        }}
      />
      </Suspense>}
    </div>
  );
};

