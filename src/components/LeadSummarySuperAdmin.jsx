import React, { useState, useMemo, useEffect } from 'react';
import { useShowMore, ShowMoreRow } from '../lib/useShowMore';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { useProgress } from './ProgressPopup';
import {
  ShieldAlert,
  Users,
  Search,
  Filter,
  Trash2,
  UserCheck,
  Calendar,
  Layers,
  CheckCircle2,
  Clock,
  Send,
  Sparkles,
  ChevronLeft,
  ChevronRight,
  Eye,
  FileSpreadsheet,
  PieChart,
  PhoneCall,
  PhoneOff,
  AlertCircle,
  Tag,
  AlertTriangle,
  X,
  Minus,
  Plus,
  Hash
} from 'lucide-react';
import { confirmAsync } from './ConfirmDialog';
import { isUnassignedLead } from '../lib/teamScope';
import { usePagination, TablePager } from './ListControls';
import { buildLeadIndex, unassignedCountFor, assignedCountFor, batchLeads, LARGE_BATCH, ADMIN_TARGET_ROLES } from '../lib/leadIndex';

/** The bulk-upload file a lead came from ('' for leads added one by one without a file). */
export const leadSourceFile = (lead) => lead?.sourceFileName || lead?.sourceFile || lead?.batchName || '';

const pad2 = (n) => String(n).padStart(2, '0');
const localDayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

/** The day (YYYY-MM-DD) a lead was uploaded: its own stamp, the time in its id, or its first history entry. */
export const leadUploadDay = (lead) => {
  if (lead?.uploadedAt) return String(lead.uploadedAt).slice(0, 10);
  const m = /^LD-(\d{12,14})-/.exec(String(lead?.id || ''));
  if (m) return localDayKey(new Date(Number(m[1])));
  const first = (lead?.history || []).find(h => h?.date);
  return first ? String(first.date).slice(0, 10) : '';
};

/**
 * The uploaded files, newest first, each with its lead count and first/last upload day. With a date range
 * only the files that had leads uploaded inside it are listed.
 */
export const uploadedFilesInRange = (leads = [], startDate = '', endDate = '') => {
  const files = new Map();
  leads.forEach(l => {
    const name = leadSourceFile(l);
    if (!name) return;
    const day = leadUploadDay(l);
    if ((startDate || endDate) && (!day || (startDate && day < startDate) || (endDate && day > endDate))) return;
    const f = files.get(name) || { name, count: 0, firstDay: '', lastDay: '' };
    f.count += 1;
    if (day && (!f.firstDay || day < f.firstDay)) f.firstDay = day;
    if (day && (!f.lastDay || day > f.lastDay)) f.lastDay = day;
    files.set(name, f);
  });
  return [...files.values()].sort((a, b) => (b.lastDay || '').localeCompare(a.lastDay || '') || a.name.localeCompare(b.name));
};

/** Adds the server-side pool's leads ([{name, day, count}]) to the browser's file list, within the date range. */
export const mergePoolFiles = (files, poolFiles = [], startDate = '', endDate = '') => {
  const byName = new Map(files.map(f => [f.name, { ...f }]));
  poolFiles.forEach(({ name, day, count }) => {
    if (!name) return;
    if ((startDate || endDate) && (!day || (startDate && day < startDate) || (endDate && day > endDate))) return;
    const f = byName.get(name) || { name, count: 0, firstDay: '', lastDay: '' };
    f.count += count;
    if (day && (!f.firstDay || day < f.firstDay)) f.firstDay = day;
    if (day && (!f.lastDay || day > f.lastDay)) f.lastDay = day;
    byName.set(name, f);
  });
  return [...byName.values()].sort((a, b) => (b.lastDay || '').localeCompare(a.lastDay || '') || a.name.localeCompare(b.name));
};

export const LeadSummarySuperAdmin = () => {
  const {
    simulatedRole,
    currentUser,
    hasPermission,
    users,
    leads,
    dispositions,
    leadRequests,
    assignmentInstances,
    submitLeadRequest,
    fulfillLeadRequest,
    discardLeadRequest,
    deleteAssignmentFiles,
    reassignAssignmentFile,
    granularReassignLeads,
    granularDeleteLeads,
    allocateLeadsByLanguage,
    leadPool,
    watchLeadPool,
    fetchPoolFiles,
    fetchPoolFileLeads,
    fetchPoolFileLanguages
  } = useCRM();

  const { addToast } = useToast();
  const { startProgress } = useProgress();

  // Filters State
  const [selectedUserFilter, setSelectedUserFilter] = useState('ALL');
  const [startDateFilter, setStartDateFilter] = useState('');
  const [endDateFilter, setEndDateFilter] = useState('');
  const [selectedLanguageFilter, setSelectedLanguageFilter] = useState('ALL');
  const [selectedDispositionFilter, setSelectedDispositionFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  // Uploaded File filter: the leads of one bulk-upload file (the date range limits which files are listed)
  const [selectedFileFilter, setSelectedFileFilter] = useState('ALL');
  const [pickedLeadIds, setPickedLeadIds] = useState([]);

  // Pagination & Density
  const [pageSize, setPageSize] = useState(10);
  const [currentPage, setCurrentPage] = useState(1);

  // File Batch Selection State
  const [selectedInstanceIds, setSelectedInstanceIds] = useState([]);
  
  // Modals State
  const [activeInstanceModal, setActiveInstanceModal] = useState(null);
  const [selectedGranularLeadIds, setSelectedGranularLeadIds] = useState([]);
  
  const [showFulfillModal, setShowFulfillModal] = useState(null);
  const [fulfillTargetUserId, setFulfillTargetUserId] = useState('');
  const [fulfillQuantity, setFulfillQuantity] = useState(20);

  const [showReassignFileModal, setShowReassignFileModal] = useState(null);
  const [reassignFileTargetUserId, setReassignFileTargetUserId] = useState('');

  const [showGranularReassignModal, setShowGranularReassignModal] = useState(false);
  const [granularTargetUserId, setGranularTargetUserId] = useState('');

  // Assign Leads by Language in Block 4
  const [b4AssignLang, setB4AssignLang] = useState('Hindi');
  const [b4AssignQty, setB4AssignQty] = useState('10');
  const [b4AssignTargetUserId, setB4AssignTargetUserId] = useState('');
  // Source File: assign only the leads of one uploaded file ('ALL' = any file)
  const [b4SourceFile, setB4SourceFile] = useState('ALL');
  const [b4FileCounts, setB4FileCounts] = useState({ total: 0, byLanguage: {}, loading: false });
  // Live search inside Assign To User: narrows the user list as each character is typed
  const [b4UserSearch, setB4UserSearch] = useState('');

  // One pass over the leads whenever they change; every count on this page reads from it (the old per-user and
  // per-batch scans of all leads made each keystroke take seconds with 50,000+ leads)
  // Unassigned leads stay on the server (100,000+ after a dump): their counts come from leadPool
  const leadIndex = useMemo(() => buildLeadIndex(leads, leadPool), [leads, leadPool]);
  useEffect(() => watchLeadPool(), []);
  const [allocating, setAllocating] = useState(false);
  /** Unassigned leads of a language, within the chosen Source File when one is picked. */
  const b4Available = (lang) => {
    if (b4SourceFile === 'ALL') return unassignedCountFor(leadIndex, lang);
    const key = String(lang || '').trim().toLowerCase();
    return key === 'all' ? b4FileCounts.total : (b4FileCounts.byLanguage[key] || 0);
  };

  const languagesList = ['English', 'Hindi', 'Kannada', 'Tamil', 'Telugu', 'Marathi', 'Malayalam', 'Bengali'];

  useEffect(() => {
    const activeUsers = (users || []).filter(u => u.status === 'Active');
    if (activeUsers.length > 0 && (!b4AssignTargetUserId || !activeUsers.some(u => u.id === b4AssignTargetUserId))) {
      const defaultUser = activeUsers.find(u => u.role === 'Executive') || activeUsers[0];
      setB4AssignTargetUserId(defaultUser.id);
    }
  }, [users, b4AssignTargetUserId]);

  const handleB4AssignLeads = async () => {
    if (allocating) return;
    if (b4AssignQty === undefined || b4AssignQty === null || String(b4AssignQty).trim() === '') {
      addToast('Quantity Validation: Assign Quantity field is required.', 'error');
      return;
    }
    const qty = Number(b4AssignQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      addToast('Quantity Validation: Assign Quantity must be a valid positive integer greater than zero.', 'error');
      return;
    }
    if (!b4AssignTargetUserId) {
      addToast('Validation: Please pick the user to assign the leads to.', 'warning');
      return;
    }
    const targetUser = users.find(u => u.id === b4AssignTargetUserId);
    if (!targetUser) {
      addToast('Validation: Selected user not found.', 'error');
      return;
    }
    const availableCount = b4Available(b4AssignLang);
    const ofFile = b4SourceFile !== 'ALL' ? ` from '${b4SourceFile}'` : '';
    if (availableCount === 0) {
      addToast(`Quantity Validation: There are no unassigned ${b4AssignLang} leads${ofFile} to assign.`, 'error');
      return;
    }
    if (qty > availableCount) {
      addToast(`Quantity Validation: Cannot allocate ${qty} lead(s). Only ${availableCount} unassigned ${b4AssignLang} lead(s)${ofFile} are available.`, 'error');
      return;
    }
    // A big batch, or one to an admin account, is checked once more: on 12 Dec 9,000 leads went to the Super Admin by mistake
    if (qty >= LARGE_BATCH || ADMIN_TARGET_ROLES.has(targetUser.role)) {
      const ok = await confirmAsync(
        `Assign ${qty.toLocaleString('en-IN')} ${b4AssignLang} lead(s)${ofFile} to ${targetUser.name} (${targetUser.role})?`,
        { confirmLabel: 'Assign' });
      if (!ok) return;
    }

    setAllocating(true);
    const task = startProgress({ title: 'Assigning leads', message: `Assigning ${qty.toLocaleString()} ${b4AssignLang} lead(s) to ${targetUser.name}…` });
    try {
      const result = await allocateLeadsByLanguage(b4AssignLang, qty, b4AssignTargetUserId,
        { sourceFile: b4SourceFile !== 'ALL' ? b4SourceFile : undefined });
      if (!result?.success) {
        task.close();
        addToast(result?.error || 'Lead allocation failed. Nothing was assigned.', 'error');
        return;
      }
      task.finish(`Assigned ${Number(result.assigned).toLocaleString()} lead(s) to ${targetUser.name}.`);
      addToast(`Assigned ${result.assigned} ${b4AssignLang} lead(s)${ofFile} to ${targetUser.name} (${targetUser.role}). Remaining unassigned: ${result.remainingUnassigned}.`, 'success');
      if (b4SourceFile !== 'ALL') setB4FileReload(n => n + 1);
      if (result.remainingUnassigned > 0) {
        setB4AssignQty(String(Math.min(result.assigned, result.remainingUnassigned)));
      } else {
        setB4AssignQty('');
      }
    } finally {
      task.close();
      setAllocating(false);
    }
  };

  // Permission Security Check: governed by Super Admin permission delegation
  if (!hasPermission('lead-summary')) {
    return (
      <div className="card" style={{ textAlign: 'center', padding: '3rem 1.5rem', marginTop: '2rem' }}>
        <div style={{ display: 'inline-flex', padding: '1rem', background: 'rgba(239, 68, 68, 0.1)', borderRadius: '50%', color: '#ef4444', marginBottom: '1rem' }}>
          <ShieldAlert size={48} />
        </div>
        <h2 style={{ fontSize: '1.5rem', fontWeight: 600, color: 'var(--text-main)', marginBottom: '0.5rem' }}>
          Access Restricted — Feature Permission Required
        </h2>
        <p style={{ color: 'var(--text-muted)', maxWidth: '500px', margin: '0 auto 1.5rem auto', fontSize: '0.9rem' }}>
          Lead Summary is governed by permissions managed by the Super Admin. Please have a Super Admin enable this capability for your user account in the Feature Access Block.
        </p>
      </div>
    );
  }

  // Derive unique lists for filter dropdowns
  const availableLanguages = useMemo(() => {
    const langs = new Set(['English', 'Hindi', 'Marathi', 'Tamil', 'Telugu', 'Kannada']);
    leads.forEach(l => l.language && langs.add(l.language));
    return Array.from(langs);
  }, [leads]);

  // The pool's leads per file and day, from the server (refetched whenever the pool changes)
  const [poolFiles, setPoolFiles] = useState([]);
  useEffect(() => {
    let live = true;
    fetchPoolFiles().then(files => { if (live) setPoolFiles(files); }).catch(() => {});
    return () => { live = false; };
  }, [leadPool.total, leadPool.newLeads]);
  const uploadedFiles = useMemo(
    () => mergePoolFiles(uploadedFilesInRange(leads, startDateFilter, endDateFilter), poolFiles, startDateFilter, endDateFilter),
    [leads, poolFiles, startDateFilter, endDateFilter]
  );

  // Source File choices for Assign Leads by Language: every uploaded file that still has unassigned leads
  const b4SourceFiles = useMemo(() => {
    const byName = new Map();
    if (leadPool.loaded) {
      poolFiles.forEach(({ name, count }) => { if (name) byName.set(name, (byName.get(name) || 0) + count); });
    } else {
      leads.forEach(l => {
        const name = leadSourceFile(l);
        if (name && isUnassignedLead(l)) byName.set(name, (byName.get(name) || 0) + 1);
      });
    }
    return [...byName.entries()].filter(([, n]) => n > 0).map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [poolFiles, leads, leadPool.loaded]);

  const [b4FileReload, setB4FileReload] = useState(0);
  useEffect(() => {
    if (b4SourceFile === 'ALL') { setB4FileCounts({ total: 0, byLanguage: {}, loading: false }); return undefined; }
    let live = true;
    setB4FileCounts(prev => ({ ...prev, loading: true }));
    fetchPoolFileLanguages(b4SourceFile)
      .then(c => { if (live) setB4FileCounts({ ...c, loading: false }); })
      .catch(err => { if (live) { setB4FileCounts({ total: 0, byLanguage: {}, loading: false }); addToast(err.message, 'error'); } });
    return () => { live = false; };
  }, [b4SourceFile, b4FileReload, leadPool.total, leadPool.loaded ? 0 : leads]); // hosted: the pool total changes with every allocation

  // A source file that has no unassigned leads left drops back to "All files"
  useEffect(() => {
    if (b4SourceFile !== 'ALL' && b4SourceFiles.length > 0 && !b4SourceFiles.some(f => f.name === b4SourceFile)) setB4SourceFile('ALL');
  }, [b4SourceFiles, b4SourceFile]);

  // A file picked earlier but no longer in the list (dates changed, file deleted) is let go
  useEffect(() => {
    if (selectedFileFilter !== 'ALL' && !uploadedFiles.some(f => f.name === selectedFileFilter)) setSelectedFileFilter('ALL');
  }, [uploadedFiles, selectedFileFilter]);

  useEffect(() => { setPickedLeadIds([]); }, [selectedFileFilter]);

  // All leads combined with assignment history filtering
  const filteredLeads = useMemo(() => {
    return leads.filter(lead => {
      if (selectedFileFilter !== 'ALL') {
        if (leadSourceFile(lead) !== selectedFileFilter) return false;
        // The date range picks the leads uploaded on those days from this file
        const day = leadUploadDay(lead);
        if (startDateFilter && day && day < startDateFilter) return false;
        if (endDateFilter && day && day > endDateFilter) return false;
      }
      if (selectedUserFilter !== 'ALL') {
        const targetUserObj = users.find(u => u.id === selectedUserFilter);
        const matchId = lead.assignedToId === selectedUserFilter || lead.assigned_user_id === selectedUserFilter;
        const matchName = targetUserObj && lead.assignedToName && lead.assignedToName.trim().toLowerCase() === targetUserObj.name.trim().toLowerCase();
        if (!matchId && !matchName) return false;
      }
      if (selectedLanguageFilter !== 'ALL' && lead.language?.toLowerCase() !== selectedLanguageFilter.toLowerCase()) return false;
      if (selectedDispositionFilter !== 'ALL' && lead.disposition !== selectedDispositionFilter) return false;
      
      // Date Range Filter (with a file chosen, it was applied to the upload day above)
      if (selectedFileFilter === 'ALL' && (startDateFilter || endDateFilter)) {
        const dates = [];
        if (lead.assignedDate) dates.push(lead.assignedDate);
        if (lead.date) dates.push(lead.date);
        (lead.history || []).forEach(h => {
          if (h.date) dates.push(h.date);
        });
        if (dates.length === 0) return false;
        const matchesRange = dates.some(d => {
          const dStr = String(d).slice(0, 10);
          if (startDateFilter && dStr < startDateFilter) return false;
          if (endDateFilter && dStr > endDateFilter) return false;
          return true;
        });
        if (!matchesRange) return false;
      }

      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const matchName = lead.clientName?.toLowerCase().includes(q) || lead.contactPerson?.toLowerCase().includes(q) || lead.phone?.includes(q) || lead.id?.toLowerCase().includes(q);
        if (!matchName) return false;
      }
      return true;
    });
  }, [leads, selectedUserFilter, selectedLanguageFilter, selectedDispositionFilter, startDateFilter, endDateFilter, searchQuery, selectedFileFilter]);

  // Assignment Instance Files of the chosen uploaded file only
  const visibleInstances = useMemo(() => {
    if (selectedFileFilter === 'ALL') return assignmentInstances;
    const fileLeadIds = new Set(leads.filter(l => leadSourceFile(l) === selectedFileFilter).map(l => l.id));
    return assignmentInstances.filter(inst => {
      const name = inst.sourceFileName || inst.sourceFile || inst.batchName;
      if (name) return name === selectedFileFilter;
      return (inst.leadIds || []).some(id => fileLeadIds.has(id));
    });
  }, [assignmentInstances, leads, selectedFileFilter]);
  // Hundreds of files: one page at a time (newest first, as listed)
  const instancePager = usePagination(visibleInstances, selectedFileFilter);

  // The chosen file's unassigned leads come from the server a page at a time; its assigned leads are this
  // browser's. The table lists the assigned ones first, then the unassigned ones.
  const [poolPage, setPoolPage] = useState({ items: [], total: 0, loading: false, error: '' });
  const [poolReload, setPoolReload] = useState(0);
  const poolQuery = useMemo(() => (selectedFileFilter === 'ALL' || selectedUserFilter !== 'ALL') ? null : {
    file: selectedFileFilter, start: startDateFilter, end: endDateFilter,
    language: selectedLanguageFilter, disposition: selectedDispositionFilter, q: searchQuery.trim(),
  }, [selectedFileFilter, selectedUserFilter, startDateFilter, endDateFilter, selectedLanguageFilter, selectedDispositionFilter, searchQuery]);
  const localCount = filteredLeads.length;
  useEffect(() => {
    if (!poolQuery) { setPoolPage({ items: [], total: 0, loading: false, error: '' }); return undefined; }
    let live = true;
    const start = (currentPage - 1) * pageSize;
    const offset = Math.max(0, start - localCount);
    const limit = Math.min(pageSize, start + pageSize - localCount);
    setPoolPage(prev => ({ ...prev, loading: true, error: '' }));
    const t = setTimeout(() => {
      fetchPoolFileLeads({ ...poolQuery, offset, limit: Math.max(1, limit) })
        .then(body => { if (live) setPoolPage({ items: limit > 0 ? (body.items || []) : [], total: body.total || 0, loading: false, error: '' }); })
        .catch(err => { if (live) setPoolPage({ items: [], total: 0, loading: false, error: err.message || 'Could not load the unassigned leads.' }); });
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [poolQuery, currentPage, pageSize, localCount, poolReload, leadPool.total]);

  // Paginated Leads
  const fileLeadTotal = localCount + poolPage.total;
  const totalPages = Math.ceil(fileLeadTotal / pageSize) || 1;
  const paginatedLeads = useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return [...filteredLeads.slice(start, start + pageSize), ...poolPage.items].slice(0, pageSize);
  }, [filteredLeads, currentPage, pageSize, poolPage.items]);
  // "Select all": this browser's leads of the file and every matching unassigned one on the server
  const allFileLeadIds = async () => {
    const local = filteredLeads.map(l => l.id);
    if (!poolQuery) return local;
    const body = await fetchPoolFileLeads({ ...poolQuery, idsOnly: true });
    return [...local, ...(body.ids || [])];
  };

  // Handle Instance Checkbox selection
  const toggleInstanceSelection = (instId) => {
    setSelectedInstanceIds(prev =>
      prev.includes(instId) ? prev.filter(id => id !== instId) : [...prev, instId]
    );
  };

  const toggleSelectAllInstances = () => {
    const ids = visibleInstances.map(i => i.id);
    if (ids.length > 0 && ids.every(id => selectedInstanceIds.includes(id))) {
      setSelectedInstanceIds(prev => prev.filter(id => !ids.includes(id)));
    } else {
      setSelectedInstanceIds(prev => [...new Set([...prev, ...ids])]);
    }
  };

  // Handle Batch Deletion
  const handleDeleteSelectedInstances = async () => {
    if (selectedInstanceIds.length === 0) return;
    if (await confirmAsync(`Are you sure you want to delete ${selectedInstanceIds.length} assignment file(s)? Associated leads will be deleted.`, { danger: true, confirmLabel: 'Delete' })) {
      deleteAssignmentFiles(selectedInstanceIds);
      addToast(`Deleted ${selectedInstanceIds.length} assignment file(s)`, 'success');
      setSelectedInstanceIds([]);
    }
  };

  // Handle Fulfill Request
  const handleConfirmFulfillRequest = async () => {
    if (!showFulfillModal || allocating) return;
    setAllocating(true);
    const task = startProgress({
      title: 'Fulfilling lead request',
      message: `Assigning ${showFulfillModal.language || ''} leads to ${showFulfillModal.requestedByName}…`.replace('  ', ' '),
    });
    try {
      const targetUser = users.find(u => u.id === fulfillTargetUserId) || users.find(u => u.name === showFulfillModal.requestedByName);
      
      const result = await fulfillLeadRequest(showFulfillModal.id, fulfillQuantity, targetUser?.id, showFulfillModal.language);
      const { assigned, requested, error } = result || {};
      if (!error && assigned > 0) task.finish(`Assigned ${Number(assigned).toLocaleString()} lead(s) to ${showFulfillModal.requestedByName}.`);
      else task.close();

      if (error) {
        addToast(error, 'error');
      } else if (assigned >= requested) {
        addToast(`Leads assigned successfully to ${showFulfillModal.requestedByName}.`, 'success');
      } else {
        const notAssigned = (requested || 0) - (assigned || 0);
        addToast(
          `${assigned} lead(s) assigned to ${showFulfillModal.requestedByName}. ${notAssigned} lead(s) could not be assigned due to insufficient available leads.`,
          assigned > 0 ? 'warning' : 'error'
        );
      }
    } catch (err) {
      console.error('Error fulfilling request:', err);
      addToast('The request could not be fulfilled. Nothing was assigned.', 'error');
    } finally {
      task.close();
      setAllocating(false);
      setShowFulfillModal(null);
    }
  };

  // Handle Batch Reassign
  const handleConfirmReassignFile = () => {
    if (!showReassignFileModal || !reassignFileTargetUserId) return;
    reassignAssignmentFile(showReassignFileModal.id, reassignFileTargetUserId);
    const targetUser = users.find(u => u.id === reassignFileTargetUserId);
    addToast(`Reassigned file batch to ${targetUser?.name || 'User'}`, 'success');
    setShowReassignFileModal(null);
  };

  // Handle Granular Lead Selection inside Instance Modal
  const toggleGranularLeadSelection = (leadId) => {
    setSelectedGranularLeadIds(prev =>
      prev.includes(leadId) ? prev.filter(id => id !== leadId) : [...prev, leadId]
    );
  };

  // Reassign / delete of selected leads, with the progress pop-up. Leads held in this browser change at once;
  // unassigned ones on the server are sent 2,000 at a time and move the bar.
  const runLeadBatch = async ({ title, message, doneText, count, run }) => {
    const task = startProgress({ title, message, total: count, unit: 'leads' });
    try {
      const result = await run((done, total) => task.update(count - total + done));
      if (result?.error) task.close();
      else task.finish(doneText);
      return result;
    } catch (err) {
      return { error: err?.message || `${title} stopped unexpectedly.` };
    } finally {
      task.close();
    }
  };

  const handleGranularReassign = async () => {
    if (selectedGranularLeadIds.length === 0 || !granularTargetUserId) return;
    const targetUser = users.find(u => u.id === granularTargetUserId);
    const count = selectedGranularLeadIds.length;
    setShowGranularReassignModal(false);
    const result = await runLeadBatch({
      title: 'Reassigning leads',
      message: `Moving ${count.toLocaleString()} lead(s) to ${targetUser?.name || 'the selected user'}…`,
      doneText: `Reassigned ${count.toLocaleString()} lead(s) to ${targetUser?.name || 'the selected user'}.`,
      count,
      run: (onProgress) => granularReassignLeads(selectedGranularLeadIds, granularTargetUserId, onProgress),
    });
    if (result?.error) addToast(result.error, 'error');
    else addToast(`Reassigned ${count} lead(s) to ${targetUser?.name}`, 'success');
    setSelectedGranularLeadIds([]);
    setPickedLeadIds([]);
    setPoolReload(n => n + 1);
  };

  const handleGranularDelete = async () => {
    if (selectedGranularLeadIds.length === 0) return;
    const count = selectedGranularLeadIds.length;
    if (await confirmAsync(`Permanently delete ${count} selected lead(s)?`, { danger: true, confirmLabel: 'Delete' })) {
      const result = await runLeadBatch({
        title: 'Deleting leads',
        message: `Deleting ${count.toLocaleString()} selected lead(s)…`,
        doneText: `Deleted ${count.toLocaleString()} lead(s).`,
        count,
        run: (onProgress) => granularDeleteLeads(selectedGranularLeadIds, onProgress),
      });
      if (result?.error) addToast(result.error, 'error');
      else addToast(`Deleted ${count} lead(s)`, 'success');
      setSelectedGranularLeadIds([]);
      setPoolReload(n => n + 1);
    }
  };

  // Helper stats for active instance modal
  const instanceStats = useMemo(() => {
    if (!activeInstanceModal) return null;
    const currentInst = assignmentInstances.find(i => i.id === activeInstanceModal.id) || activeInstanceModal;
    // The batch's leads that are still with the user it was given to (not reassigned away)
    const instLeads = batchLeads(leadIndex, currentInst);
    const total = instLeads.length;
    const dialed = instLeads.filter(l => l.disposition && l.disposition !== 'New Lead').length;
    const uncontacted = Math.max(0, total - dialed);

    const dispositionBreakdown = {};
    dispositions.forEach(d => { dispositionBreakdown[d.name] = 0; });
    instLeads.forEach(l => {
      const disp = l.disposition || 'New Lead';
      dispositionBreakdown[disp] = (dispositionBreakdown[disp] || 0) + 1;
    });

    return { total, dialed, uncontacted, instLeads, dispositionBreakdown };
  }, [activeInstanceModal, assignmentInstances, leadIndex, dispositions]);
  const instanceRows = useShowMore(instanceStats?.instLeads);

  return (
    <div className="lead-summary-container" style={{ display: 'flex', flexDirection: 'column', gap: '1.5rem' }}>
      
      {/* Top Banner / Hero Header */}
      <div className="card" style={{ background: 'linear-gradient(135deg, rgba(147, 51, 234, 0.12) 0%, rgba(59, 130, 246, 0.08) 100%)', border: '1px solid rgba(147, 51, 234, 0.3)', padding: '1.25rem 1.5rem' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '1rem' }}>
          <div>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem', background: 'var(--accent-glow)', color: 'var(--accent)', padding: '0.25rem 0.75rem', borderRadius: '12px', fontSize: '0.78rem', fontWeight: 600, marginBottom: '0.5rem' }}>
              <Sparkles size={14} /> BLOCK 4: SUPER ADMIN LEAD MANAGEMENT
            </div>
            <h1 style={{ fontSize: '1.4rem', fontWeight: 700, margin: 0, color: 'var(--text-main)' }}>
              Lead Summary & Post-Assignment Operations Hub
            </h1>
            <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem', margin: '0.25rem 0 0 0' }}>
              Track inbound lead requests, monitor real-time disposition metrics, and perform batch or granular lead reassignments & deletions.
            </p>
          </div>
        </div>
      </div>

      {/* LANGUAGE-BASED LEAD ASSIGNMENT ENGINE (BLOCK 1 ROUTING) */}
      {(() => {
        const currentLangAvailableCount = b4Available(b4AssignLang);
        const searchNeedle = b4UserSearch.trim().toLowerCase();
        const activeUsers = (users || []).filter(u => u.status === 'Active');
        const matchingUsers = searchNeedle
          ? activeUsers.filter(u => [u.name, u.role, u.employeeId, u.email].some(v => String(v || '').toLowerCase().includes(searchNeedle)))
          : activeUsers;
        // The picked user stays listed while it still matches; otherwise the first match is shown as picked
        const shownTargetId = matchingUsers.some(u => u.id === b4AssignTargetUserId) ? b4AssignTargetUserId : (matchingUsers[0]?.id || '');
        const parsedQty = Number(b4AssignQty);
        const isQtyEmpty = b4AssignQty === undefined || b4AssignQty === null || String(b4AssignQty).trim() === '';
        const isQtyValid = !isQtyEmpty && Number.isInteger(parsedQty) && parsedQty > 0;
        const isQtyExceeded = isQtyValid && parsedQty > currentLangAvailableCount;
        const canAllocate = !allocating && currentLangAvailableCount > 0 && isQtyValid && !isQtyExceeded && Boolean(shownTargetId) && shownTargetId === b4AssignTargetUserId && !(b4SourceFile !== 'ALL' && b4FileCounts.loading);

        return (
          <div className="card" style={{ padding: '1.25rem 1.5rem', border: '1px solid var(--border-color)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '8px' }}>
              <h3 style={{ fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '8px', margin: 0, fontWeight: 700, color: 'var(--text-main)' }}>
                <UserCheck size={18} color="var(--accent)" /> Assign Leads by Language
              </h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="badge" style={{ backgroundColor: currentLangAvailableCount > 0 ? 'rgba(59, 130, 246, 0.15)' : 'rgba(239, 68, 68, 0.12)', color: currentLangAvailableCount > 0 ? '#3b82f6' : '#ef4444', fontWeight: 700, padding: '4px 10px', fontSize: '0.78rem' }}>
                  <Tag size={12} /> {b4AssignLang}: {currentLangAvailableCount} Unassigned Available
                </span>
                <span className="badge" style={{ backgroundColor: 'var(--bg-input)', color: 'var(--text-muted)', fontSize: '0.76rem', padding: '4px 8px' }}>
                  Total Queue: {leadIndex.unassignedTotal}
                </span>
              </div>
            </div>

            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '16px' }}>
              Super Admin allocates unassigned uploaded leads to users. The batch size is strictly limited to the exact numeric value specified in <strong>Assign Quantity</strong> and validated against available unassigned leads.
            </p>

            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '16px', alignItems: 'start' }}>
              {/* Source File: which uploaded file the leads are taken from */}
              <div className="form-group">
                <label style={{ fontWeight: 600, fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', color: 'var(--text-main)', marginBottom: '6px' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}><FileSpreadsheet size={13} /> Source File:</span>
                  {b4SourceFile !== 'ALL' && (
                    <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>
                      {b4FileCounts.loading ? 'Counting…' : `${b4FileCounts.total} unassigned`}
                    </span>
                  )}
                </label>
                <select
                  value={b4SourceFile}
                  onChange={(e) => {
                    setB4SourceFile(e.target.value);
                    setB4AssignQty('');
                  }}
                  title={b4SourceFile !== 'ALL' ? b4SourceFile : 'Leads from every uploaded file'}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '6px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-main)', textOverflow: 'ellipsis' }}
                >
                  <option value="ALL">All files ({leadIndex.unassignedTotal} unassigned)</option>
                  {b4SourceFiles.map(f => (
                    <option key={f.name} value={f.name}>{f.name} ({f.count} unassigned)</option>
                  ))}
                </select>
              </div>

              {/* Active Language Filter */}
              <div className="form-group">
                <label style={{ fontWeight: 600, fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', color: 'var(--text-main)', marginBottom: '6px' }}>
                  <span>Filter by Language:</span>
                  <span style={{ color: currentLangAvailableCount > 0 ? '#3b82f6' : '#ef4444', fontWeight: 700 }}>
                    {currentLangAvailableCount} in Queue
                  </span>
                </label>
                <select 
                  value={b4AssignLang} 
                  onChange={(e) => {
                    const newLang = e.target.value;
                    setB4AssignLang(newLang);
                    const newAvail = b4Available(newLang);
                    if (newAvail > 0) {
                      setB4AssignQty(String(Math.min(10, newAvail)));
                    } else {
                      setB4AssignQty('');
                    }
                  }}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '6px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-main)' }}
                >
                  {languagesList.map(lang => {
                    const count = b4Available(lang);
                    return (
                      <option key={lang} value={lang}>
                        {lang} ({count} unassigned)
                      </option>
                    );
                  })}
                </select>
              </div>

              {/* Assign Quantity with Real-time Validation */}
              <div className="form-group" style={{ display: 'flex', flexDirection: 'column' }}>
                <label style={{ fontWeight: 600, fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', alignItems: 'center', color: 'var(--text-main)', marginBottom: '6px' }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                    <Hash size={13} color="var(--accent-primary)" /> Assign Quantity:
                  </span>
                  <span style={{ fontSize: '0.74rem', color: currentLangAvailableCount > 0 ? 'var(--accent-primary)' : 'var(--text-muted)', fontWeight: currentLangAvailableCount > 0 ? 600 : 400 }}>
                    Max: <strong>{currentLangAvailableCount}</strong>
                  </span>
                </label>

                {/* Custom Stepper Input Control */}
                <div
                  className="quantity-input-wrapper"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    background: 'var(--bg-input, #121318)',
                    border: `1px solid ${isQtyExceeded || (isQtyEmpty && b4AssignQty !== '') ? '#ef4444' : isQtyValid ? '#10b981' : 'var(--border-color)'}`,
                    borderRadius: 'var(--radius-md, 8px)',
                    overflow: 'hidden',
                    height: '38px',
                    transition: 'border-color 0.2s, box-shadow 0.2s'
                  }}
                >
                  <button
                    type="button"
                    onClick={() => {
                      const current = parseInt(b4AssignQty, 10);
                      if (isNaN(current) || current <= 1) {
                        setB4AssignQty('');
                      } else {
                        setB4AssignQty(String(current - 1));
                      }
                    }}
                    disabled={!b4AssignQty || parseInt(b4AssignQty, 10) <= 0 || currentLangAvailableCount === 0}
                    title="Decrease quantity by 1"
                    style={{
                      width: '36px',
                      height: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'transparent',
                      border: 'none',
                      borderRight: '1px solid var(--border-default, #2A2D37)',
                      color: (!b4AssignQty || parseInt(b4AssignQty, 10) <= 0 || currentLangAvailableCount === 0) ? 'var(--text-muted)' : 'var(--text-secondary)',
                      cursor: (!b4AssignQty || parseInt(b4AssignQty, 10) <= 0 || currentLangAvailableCount === 0) ? 'not-allowed' : 'pointer',
                      opacity: (!b4AssignQty || parseInt(b4AssignQty, 10) <= 0 || currentLangAvailableCount === 0) ? 0.35 : 1,
                      transition: 'all 0.15s ease'
                    }}
                    onMouseEnter={(e) => {
                      if (b4AssignQty && parseInt(b4AssignQty, 10) > 0 && currentLangAvailableCount > 0) {
                        e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                        e.currentTarget.style.color = 'var(--text-primary)';
                      }
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                      e.currentTarget.style.color = (!b4AssignQty || parseInt(b4AssignQty, 10) <= 0 || currentLangAvailableCount === 0) ? 'var(--text-muted)' : 'var(--text-secondary)';
                    }}
                  >
                    <Minus size={13} />
                  </button>

                  <input
                    type="number"
                    min="1"
                    max={currentLangAvailableCount || 1}
                    value={b4AssignQty}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === '') {
                        setB4AssignQty('');
                      } else {
                        const num = Math.max(1, parseInt(val, 10) || 1);
                        setB4AssignQty(String(num));
                      }
                    }}
                    placeholder={currentLangAvailableCount > 0 ? `1 to ${currentLangAvailableCount}` : "0 available"}
                    style={{
                      flex: 1,
                      minWidth: 0,
                      height: '100%',
                      background: 'transparent',
                      border: 'none',
                      boxShadow: 'none',
                      padding: '0 8px',
                      textAlign: 'center',
                      fontSize: '0.86rem',
                      fontWeight: b4AssignQty ? 600 : 400,
                      color: isQtyExceeded ? '#ef4444' : isQtyValid ? '#10b981' : 'var(--text-primary)',
                      outline: 'none',
                      fontVariantNumeric: 'tabular-nums'
                    }}
                  />

                  {b4AssignQty !== '' && (
                    <button
                      type="button"
                      onClick={() => setB4AssignQty('')}
                      title="Clear quantity"
                      style={{
                        width: '26px',
                        height: '100%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        background: 'transparent',
                        border: 'none',
                        color: 'var(--text-muted)',
                        cursor: 'pointer',
                        transition: 'color 0.15s ease'
                      }}
                      onMouseEnter={(e) => { e.currentTarget.style.color = '#ef4444'; }}
                      onMouseLeave={(e) => { e.currentTarget.style.color = 'var(--text-muted)'; }}
                    >
                      <X size={13} />
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => {
                      if (currentLangAvailableCount === 0) return;
                      const current = parseInt(b4AssignQty, 10);
                      if (isNaN(current) || current <= 0) {
                        setB4AssignQty('1');
                      } else {
                        setB4AssignQty(String(Math.min(currentLangAvailableCount, current + 1)));
                      }
                    }}
                    disabled={currentLangAvailableCount === 0 || (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) >= currentLangAvailableCount)}
                    title="Increase quantity by 1"
                    style={{
                      width: '36px',
                      height: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      background: 'transparent',
                      border: 'none',
                      borderLeft: '1px solid var(--border-default, #2A2D37)',
                      color: (currentLangAvailableCount === 0 || (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) >= currentLangAvailableCount)) ? 'var(--text-muted)' : 'var(--text-secondary)',
                      cursor: (currentLangAvailableCount === 0 || (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) >= currentLangAvailableCount)) ? 'not-allowed' : 'pointer',
                      opacity: (currentLangAvailableCount === 0 || (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) >= currentLangAvailableCount)) ? 0.35 : 1,
                      transition: 'all 0.15s ease'
                    }}
                    onMouseEnter={(e) => {
                      if (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) < currentLangAvailableCount) {
                        e.currentTarget.style.background = 'rgba(255, 255, 255, 0.06)';
                        e.currentTarget.style.color = 'var(--text-primary)';
                      }
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.background = 'transparent';
                      e.currentTarget.style.color = (currentLangAvailableCount === 0 || (currentLangAvailableCount > 0 && parseInt(b4AssignQty, 10) >= currentLangAvailableCount)) ? 'var(--text-muted)' : 'var(--text-secondary)';
                    }}
                  >
                    <Plus size={13} />
                  </button>
                </div>

                {/* Quick Preset Pills */}
                {currentLangAvailableCount > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: '5px', marginTop: '6px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.70rem', color: 'var(--text-muted)', fontWeight: 500 }}>Quick:</span>
                    {[5, 10, 25, 50].filter(q => q <= currentLangAvailableCount).map(qty => {
                      const isSelected = b4AssignQty === String(qty);
                      return (
                        <button
                          key={qty}
                          type="button"
                          onClick={() => setB4AssignQty(isSelected ? '' : String(qty))}
                          style={{
                            padding: '2px 7px',
                            fontSize: '0.72rem',
                            fontWeight: isSelected ? 600 : 500,
                            borderRadius: '5px',
                            border: isSelected ? '1px solid var(--accent-primary, #10b981)' : '1px solid var(--border-default, #2A2D37)',
                            background: isSelected ? 'rgba(16, 185, 129, 0.15)' : 'rgba(255, 255, 255, 0.03)',
                            color: isSelected ? 'var(--accent-primary, #10b981)' : 'var(--text-secondary)',
                            cursor: 'pointer',
                            transition: 'all 0.15s ease'
                          }}
                        >
                          {qty}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setB4AssignQty(b4AssignQty === String(currentLangAvailableCount) ? '' : String(currentLangAvailableCount))}
                      title="Assign all available leads in this language"
                      style={{
                        padding: '2px 8px',
                        fontSize: '0.72rem',
                        fontWeight: b4AssignQty === String(currentLangAvailableCount) ? 600 : 500,
                        borderRadius: '5px',
                        border: b4AssignQty === String(currentLangAvailableCount) ? '1px solid var(--accent-primary, #10b981)' : '1px solid var(--border-default, #2A2D37)',
                        background: b4AssignQty === String(currentLangAvailableCount) ? 'rgba(16, 185, 129, 0.22)' : 'rgba(16, 185, 129, 0.08)',
                        color: 'var(--accent-primary, #10b981)',
                        cursor: 'pointer',
                        transition: 'all 0.15s ease'
                      }}
                    >
                      All ({currentLangAvailableCount})
                    </button>
                  </div>
                )}

                {/* Validation Status Messages */}
                {currentLangAvailableCount === 0 && (
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    No unassigned {b4AssignLang} leads to assign right now.
                  </div>
                )}
                {isQtyExceeded && currentLangAvailableCount > 0 && (
                  <div style={{ fontSize: '0.72rem', color: '#ef4444', fontWeight: 600, marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <AlertTriangle size={12} /> Only {currentLangAvailableCount} {b4AssignLang} {currentLangAvailableCount === 1 ? 'lead is' : 'leads are'} available.
                  </div>
                )}
                {!isQtyValid && !isQtyEmpty && (
                  <div style={{ fontSize: '0.72rem', color: '#ef4444', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <AlertTriangle size={12} /> Must be a positive whole number &gt; 0
                  </div>
                )}
                {isQtyValid && !isQtyExceeded && (
                  <div style={{ fontSize: '0.72rem', color: '#10b981', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                    <CheckCircle2 size={12} /> Strictly allocates exactly {parsedQty} {b4AssignLang} lead(s) ({currentLangAvailableCount - parsedQty} remaining)
                  </div>
                )}
              </div>

              {/* Assign To User */}
              <div className="form-group">
                <label style={{ fontWeight: 600, fontSize: '0.82rem', color: 'var(--text-main)', marginBottom: '6px', display: 'flex', justifyContent: 'space-between' }}>
                  <span>Assign To User:</span>
                  {searchNeedle && (
                    <span style={{ color: matchingUsers.length ? 'var(--text-muted)' : '#ef4444', fontWeight: 600 }}>
                      {matchingUsers.length} match{matchingUsers.length === 1 ? '' : 'es'}
                    </span>
                  )}
                </label>
                <div style={{ position: 'relative', marginBottom: '6px' }}>
                  <Search size={13} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
                  <input
                    type="search"
                    value={b4UserSearch}
                    onChange={(e) => {
                      const text = e.target.value;
                      setB4UserSearch(text);
                      // Pick the first match as soon as the picked user no longer matches what is typed
                      const needle = text.trim().toLowerCase();
                      const hits = needle
                        ? activeUsers.filter(u => [u.name, u.role, u.employeeId, u.email].some(v => String(v || '').toLowerCase().includes(needle)))
                        : activeUsers;
                      if (hits.length && !hits.some(u => u.id === b4AssignTargetUserId)) setB4AssignTargetUserId(hits[0].id);
                    }}
                    placeholder="Type a name to search…"
                    aria-label="Search users to assign to"
                    style={{ width: '100%', padding: '7px 10px 7px 30px', borderRadius: '6px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-main)', fontSize: '0.82rem' }}
                  />
                </div>
                <select 
                  value={shownTargetId} 
                  onChange={(e) => setB4AssignTargetUserId(e.target.value)}
                  disabled={matchingUsers.length === 0}
                  style={{ width: '100%', padding: '8px 12px', borderRadius: '6px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-main)' }}
                >
                  {matchingUsers.length === 0 && <option value="">No user matches "{b4UserSearch.trim()}"</option>}
                  {matchingUsers.map(u => {
                    const userAssignedCount = assignedCountFor(leadIndex, u);
                    return (
                      <option key={u.id} value={u.id}>
                        {u.name} ({u.role}) — {userAssignedCount} Assigned Leads
                      </option>
                    );
                  })}
                </select>
              </div>

              {/* Allocation Action Button */}
              <div className="form-group">
                <label style={{ visibility: 'hidden', fontSize: '0.82rem', marginBottom: '6px', display: 'block' }}>Action</label>
                <button 
                  type="button" 
                  className="btn btn-primary" 
                  onClick={handleB4AssignLeads} 
                  disabled={!canAllocate}
                  style={{ 
                    width: '100%', 
                    justifyContent: 'center',
                    padding: '8px 16px',
                    opacity: canAllocate ? 1 : 0.6,
                    cursor: canAllocate ? 'pointer' : 'not-allowed',
                    fontWeight: 600
                  }}
                >
                  {allocating
                    ? 'Assigning…'
                    : currentLangAvailableCount === 0 
                    ? 'No Leads Available' 
                    : isQtyExceeded 
                    ? 'Quantity Exceeded' 
                    : isQtyValid 
                    ? `Allocate Exactly ${parsedQty} Leads` 
                    : 'Assign Confirmed Leads'}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Sub-Block 2: Inbound Lead Requests Queue (With Auto-Disappear Rule) */}
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.75rem' }}>
            <div style={{ background: 'rgba(59, 130, 246, 0.15)', color: '#3b82f6', padding: '0.5rem', borderRadius: '8px' }}>
              <Clock size={20} />
            </div>
            <div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 600, color: 'var(--text-main)' }}>
                Inbound Lead Requests Queue
              </h3>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                Auto-Disappear Rule: Requests automatically disappear upon Super Admin assignment fulfillment.
              </span>
            </div>
          </div>
          <span className="badge badge-info" style={{ fontSize: '0.8rem', padding: '0.3rem 0.75rem' }}>
            {leadRequests.length} Pending Request{leadRequests.length !== 1 ? 's' : ''}
          </span>
        </div>

        {leadRequests.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '2rem 1rem', color: 'var(--text-muted)', fontSize: '0.9rem' }}>
            <CheckCircle2 size={36} style={{ color: '#10b981', marginBottom: '0.5rem', display: 'block', margin: '0 auto 0.5rem auto' }} />
            All inbound lead requests have been fulfilled! (Queue cleared via Auto-Disappear Rule)
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: '1rem' }}>
            {leadRequests.map(req => (
              <div key={req.id} style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', borderRadius: '10px', padding: '1rem', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: '0.5rem' }}>
                    <div>
                      <strong style={{ color: 'var(--text-main)', fontSize: '0.95rem' }}>{req.requestedByName}</strong>
                      <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{req.role} • {req.team}</div>
                    </div>
                    <span className="badge badge-purple" style={{ fontSize: '0.75rem' }}>{req.language}</span>
                  </div>

                  <div style={{ fontSize: '0.85rem', color: 'var(--text-main)', margin: '0.5rem 0', background: 'rgba(255, 255, 255, 0.03)', padding: '0.5rem', borderRadius: '6px' }}>
                    Requested: <strong style={{ color: 'var(--accent)' }}>{req.quantity} leads</strong>
                    {req.note && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '0.25rem', italic: 'true' }}>"{req.note}"</div>}
                  </div>
                </div>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '0.75rem', paddingTop: '0.5rem', borderTop: '1px solid var(--border-color)', gap: '0.5rem', flexWrap: 'wrap' }}>
                  <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Requested: {req.date}</span>
                  <div style={{ display: 'flex', gap: '0.5rem' }}>
                    <button
                      className="btn btn-sm"
                      onClick={async () => {
                        if (await confirmAsync(`Are you sure you want to discard the lead request for ${req.quantity} (${req.language}) leads from ${req.requestedByName}?`, { danger: true, confirmLabel: 'Discard request' })) {
                          discardLeadRequest(req.id);
                          addToast('Lead request discarded.', 'info');
                        }
                      }}
                      style={{ fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem', background: 'rgba(239, 68, 68, 0.1)', color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.3)' }}
                    >
                      <X size={14} /> Discard
                    </button>
                    <button
                      className="btn btn-sm btn-success"
                      onClick={() => {
                        setShowFulfillModal(req);
                        const defaultTarget = users.find(u => u.name === req.requestedByName)?.id || users[0]?.id;
                        setFulfillTargetUserId(defaultTarget);
                        setFulfillQuantity(req.quantity);
                      }}
                      style={{ fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
                    >
                      <UserCheck size={14} /> Fulfill & Assign
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Sub-Block 3 & 4: Lead Assignment History, Advanced Filtering & Real-time Disposition Tracking */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
        {/* Section Header */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: '1rem', paddingBottom: '1rem', borderBottom: '1px solid var(--border-color)' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', marginBottom: '0.3rem' }}>
              <div style={{ background: 'rgba(110, 86, 207, 0.12)', color: 'var(--accent)', padding: '0.4rem', borderRadius: '8px', display: 'flex' }}>
                <Filter size={16} />
              </div>
              <h3 style={{ margin: 0, fontSize: '1.05rem', fontWeight: 700, color: 'var(--text-main)', letterSpacing: '-0.02em' }}>
                Assignment History & Multi-Criteria Filtering
              </h3>
            </div>
            <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--text-muted)', paddingLeft: '2rem' }}>
              Filter by user, date, language, team, or disposition — individually or in combination.
            </p>
          </div>
        </div>

        {/* Multi-Criteria Filters Bar */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '0.75rem' }}>

          {/* User Filter */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Users size={11} /> Assigned User
            </label>
            <select
              className="form-select"
              value={selectedUserFilter}
              onChange={(e) => { setSelectedUserFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: selectedUserFilter !== 'ALL' ? 600 : 400 }}
            >
              <option value="ALL">All Users</option>
              {users.map(u => (
                <option key={u.id} value={u.id}>{u.name} ({u.role})</option>
              ))}
            </select>
          </div>

          {/* Date Range: From Date & To Date */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Calendar size={11} /> From Date
            </label>
            <input
              type="date"
              className="form-control"
              value={startDateFilter}
              onChange={(e) => { setStartDateFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: startDateFilter ? 600 : 400 }}
            />
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Calendar size={11} /> To Date
            </label>
            <input
              type="date"
              className="form-control"
              value={endDateFilter}
              onChange={(e) => { setEndDateFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: endDateFilter ? 600 : 400 }}
            />
          </div>

          {/* Uploaded File: the files uploaded within the From / To dates */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label htmlFor="lead-summary-file-filter" style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <FileSpreadsheet size={11} /> Uploaded File
            </label>
            <select
              id="lead-summary-file-filter"
              className="form-select"
              value={selectedFileFilter}
              onChange={(e) => { setSelectedFileFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: selectedFileFilter !== 'ALL' ? 600 : 400 }}
              title={startDateFilter || endDateFilter ? 'Files uploaded between the From and To dates' : 'Every uploaded file'}
            >
              <option value="ALL">{uploadedFiles.length ? `All Files (${uploadedFiles.length})` : (startDateFilter || endDateFilter ? 'No file uploaded in these dates' : 'No uploaded files')}</option>
              {uploadedFiles.map(f => (
                <option key={f.name} value={f.name}>
                  {f.name} · {f.count} lead{f.count === 1 ? '' : 's'}{f.lastDay ? ` · ${f.firstDay === f.lastDay ? f.lastDay : `${f.firstDay} to ${f.lastDay}`}` : ''}
                </option>
              ))}
            </select>
          </div>

          {/* Language Filter */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Sparkles size={11} /> Language
            </label>
            <select
              className="form-select"
              value={selectedLanguageFilter}
              onChange={(e) => { setSelectedLanguageFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: selectedLanguageFilter !== 'ALL' ? 600 : 400 }}
            >
              <option value="ALL">All Languages</option>
              {availableLanguages.map(l => (
                <option key={l} value={l}>{l}</option>
              ))}
            </select>
          </div>

          {/* Disposition Filter */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <CheckCircle2 size={11} /> Disposition
            </label>
            <select
              className="form-select"
              value={selectedDispositionFilter}
              onChange={(e) => { setSelectedDispositionFilter(e.target.value); setCurrentPage(1); }}
              style={{ fontSize: '0.82rem', width: '100%', fontWeight: selectedDispositionFilter !== 'ALL' ? 600 : 400 }}
            >
              <option value="ALL">All Dispositions</option>
              {dispositions.map(d => (
                <option key={d.id} value={d.name}>{d.name}</option>
              ))}
            </select>
          </div>

          {/* Search Query */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
            <label style={{ fontSize: '0.68rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.07em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
              <Search size={11} /> Search
            </label>
            <div style={{ position: 'relative' }}>
              <input
                type="text"
                className="form-control"
                placeholder="Name, phone, ID…"
                value={searchQuery}
                onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
                style={{ fontSize: '0.82rem', paddingLeft: '2.1rem', width: '100%', fontWeight: searchQuery ? 600 : 400 }}
              />
              <Search size={13} style={{ position: 'absolute', left: '0.65rem', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
            </div>
          </div>
        </div>

        {selectedFileFilter !== 'ALL' && (
          <FileLeadsPanel
            fileName={selectedFileFilter}
            total={fileLeadTotal}
            loading={poolPage.loading}
            error={poolPage.error}
            allIds={allFileLeadIds}
            pageLeads={paginatedLeads}
            page={currentPage}
            totalPages={totalPages}
            setPage={setCurrentPage}
            dateRange={[startDateFilter, endDateFilter]}
            picked={pickedLeadIds}
            setPicked={setPickedLeadIds}
            onReassign={() => { setSelectedGranularLeadIds(pickedLeadIds); setGranularTargetUserId(''); setShowGranularReassignModal(true); }}
            onDelete={async () => {
              if (!pickedLeadIds.length) return;
              const count = pickedLeadIds.length;
              if (await confirmAsync(`Permanently delete ${count} selected lead(s) from '${selectedFileFilter}'?`, { danger: true, confirmLabel: 'Delete' })) {
                const result = await runLeadBatch({
                  title: 'Deleting leads',
                  message: `Deleting ${count.toLocaleString()} lead(s) of '${selectedFileFilter}'…`,
                  doneText: `Deleted ${count.toLocaleString()} lead(s).`,
                  count,
                  run: (onProgress) => granularDeleteLeads(pickedLeadIds, onProgress),
                });
                if (result?.error) addToast(result.error, 'error');
                else addToast(`Deleted ${count} lead(s)`, 'success');
                setPickedLeadIds([]);
                setPoolReload(n => n + 1);
              }
            }}
            onClear={() => setSelectedFileFilter('ALL')}
          />
        )}

        {/* File Level Batch Operations Toolbar */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'linear-gradient(135deg, rgba(110, 86, 207, 0.06) 0%, rgba(59, 130, 246, 0.04) 100%)', padding: '0.7rem 1rem', borderRadius: '10px', border: '1px solid rgba(110, 86, 207, 0.2)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '0.6rem' }}>
            <div style={{ background: 'rgba(110, 86, 207, 0.15)', color: 'var(--accent)', padding: '0.35rem', borderRadius: '7px', display: 'flex' }}>
              <FileSpreadsheet size={15} />
            </div>
            <div>
              <span style={{ fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-main)' }}>Assignment Instance Files</span>
              <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginLeft: '0.5rem' }}>
                ({selectedFileFilter === 'ALL' ? `${assignmentInstances.length} total` : `${visibleInstances.length} of ${assignmentInstances.length} for this file`})
              </span>
            </div>
            {selectedInstanceIds.length > 0 && (
              <span className="badge badge-purple">
                {selectedInstanceIds.length} selected
              </span>
            )}
          </div>

          <div style={{ display: 'flex', gap: '0.5rem' }}>
            {selectedInstanceIds.length > 0 && (
              <button
                className="btn btn-sm btn-danger"
                onClick={handleDeleteSelectedInstances}
                style={{ fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}
              >
                <Trash2 size={13} /> Delete Selected
              </button>
            )}
          </div>
        </div>

        {/* Assignment Instance Files Table */}
        <div className="table-container">
          <table className="table" style={{ fontSize: '0.84rem' }}>
            <thead>
              <tr style={{ borderBottom: '2px solid var(--border-color)' }}>
                <th style={{ width: '44px', textAlign: 'center', padding: '0.85rem 0.5rem', verticalAlign: 'middle' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                    <input
                      type="checkbox"
                      checked={visibleInstances.length > 0 && visibleInstances.every(i => selectedInstanceIds.includes(i.id))}
                      onChange={toggleSelectAllInstances}
                      title="Select all assignment instance files"
                      aria-label="Select all"
                    />
                  </div>
                </th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', whiteSpace: 'nowrap', verticalAlign: 'middle' }}>Source File</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', whiteSpace: 'nowrap', verticalAlign: 'middle' }}>Assigned To</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', verticalAlign: 'middle' }}>Language</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', verticalAlign: 'middle' }}>Team</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', whiteSpace: 'nowrap', verticalAlign: 'middle' }}>Date Assigned</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', textAlign: 'center', verticalAlign: 'middle' }}>Leads</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', textAlign: 'center', whiteSpace: 'nowrap', verticalAlign: 'middle' }}>Dialed / Remaining</th>
                <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.85rem 1rem', textAlign: 'right', verticalAlign: 'middle' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {instancePager.pageItems.map(inst => {
                const instLeads = batchLeads(leadIndex, inst);
                const total = instLeads.length;
                const dialed = instLeads.filter(l => l.disposition && l.disposition !== 'New Lead').length;
                const uncontacted = Math.max(0, total - dialed);
                const isSelected = selectedInstanceIds.includes(inst.id);

                // Source file must be the same name as the bulk upload file name
                const displayFileName = inst.sourceFileName || inst.sourceFile || inst.batchName || (() => {
                  const matched = instLeads.find(l => l.sourceFileName || l.sourceFile || l.batchName);
                  if (matched) return matched.sourceFileName || matched.sourceFile || matched.batchName;
                  return localStorage.getItem('crm_last_bulk_upload_filename') || 'Sample_Bulk_Leads.csv';
                })();

                return (
                  <tr key={inst.id} style={{ background: isSelected ? 'rgba(110, 86, 207, 0.08)' : 'transparent', transition: 'background 0.15s ease', borderLeft: isSelected ? '3px solid var(--accent)' : '3px solid transparent' }}>
                    <td style={{ textAlign: 'center', padding: '0.85rem 0.5rem', verticalAlign: 'middle' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={() => toggleInstanceSelection(inst.id)}
                          title={`Select ${displayFileName}`}
                          aria-label={`Select ${displayFileName}`}
                        />
                      </div>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', verticalAlign: 'middle' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.45rem', padding: '0.28rem 0.65rem', borderRadius: '6px', background: 'rgba(99, 102, 241, 0.08)', border: '1px solid rgba(99, 102, 241, 0.22)', maxWidth: '240px' }}>
                        <FileSpreadsheet size={13} style={{ color: '#818cf8', flexShrink: 0 }} />
                        <span style={{ fontWeight: 600, color: 'var(--text-main)', fontSize: '0.8rem', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={displayFileName}>
                          {displayFileName}
                        </span>
                      </div>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', verticalAlign: 'middle' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
                        <div style={{
                          width: '24px',
                          height: '24px',
                          borderRadius: '50%',
                          background: 'linear-gradient(135deg, var(--accent) 0%, #3b82f6 100%)',
                          color: '#fff',
                          fontSize: '0.65rem',
                          fontWeight: 700,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          flexShrink: 0,
                          letterSpacing: '0.02em'
                        }}>
                          {inst.assignedToName?.slice(0, 2).toUpperCase()}
                        </div>
                        <span style={{ fontWeight: 600, fontSize: '0.83rem', color: 'var(--text-main)', letterSpacing: '0.01em' }}>
                          {inst.assignedToName}
                        </span>
                      </div>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', verticalAlign: 'middle' }}>
                      <span className="badge badge-purple" style={{ fontSize: '0.72rem', fontWeight: 600, padding: '0.2rem 0.55rem' }}>
                        {inst.language}
                      </span>
                    </td>
                    <td style={{ fontSize: '0.79rem', color: 'var(--text-secondary)', padding: '0.85rem 1rem', maxWidth: '140px', verticalAlign: 'middle' }}>
                      <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: '0.35rem' }}>
                        <Users size={12} style={{ opacity: 0.6 }} />
                        {inst.team}
                      </div>
                    </td>
                    <td style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', padding: '0.85rem 1rem', whiteSpace: 'nowrap', verticalAlign: 'middle', fontFamily: 'monospace' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                        <Calendar size={12} style={{ opacity: 0.6 }} />
                        {inst.date}
                      </span>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', textAlign: 'center', verticalAlign: 'middle' }}>
                      <span style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        minWidth: '32px',
                        padding: '0.2rem 0.5rem',
                        borderRadius: '12px',
                        background: 'var(--bg-app)',
                        border: '1px solid var(--border-color)',
                        fontSize: '0.82rem',
                        fontWeight: 700,
                        color: 'var(--text-main)'
                      }}>
                        {total}
                      </span>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', textAlign: 'center', verticalAlign: 'middle' }}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem', fontSize: '0.74rem' }}>
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.2rem',
                          color: '#10b981',
                          fontWeight: 700,
                          background: 'rgba(16, 185, 129, 0.12)',
                          border: '1px solid rgba(16, 185, 129, 0.25)',
                          padding: '0.18rem 0.5rem',
                          borderRadius: '20px'
                        }} title="Dialed / Contacted">
                          ✓ {dialed}
                        </span>
                        <span style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '0.2rem',
                          color: '#f59e0b',
                          fontWeight: 700,
                          background: 'rgba(245, 158, 11, 0.12)',
                          border: '1px solid rgba(245, 158, 11, 0.25)',
                          padding: '0.18rem 0.5rem',
                          borderRadius: '20px'
                        }} title="Remaining / Uncontacted">
                          ⏳ {uncontacted}
                        </span>
                      </div>
                    </td>
                    <td style={{ padding: '0.85rem 1rem', textAlign: 'right', verticalAlign: 'middle' }}>
                      <div style={{ display: 'flex', gap: '0.35rem', justifyContent: 'flex-end', alignItems: 'center' }}>
                        <button
                          className="btn btn-sm btn-secondary"
                          onClick={() => setActiveInstanceModal(inst)}
                          title="View Real-time Disposition Tracking"
                          style={{ padding: '0.28rem 0.6rem', fontSize: '0.74rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', whiteSpace: 'nowrap' }}
                        >
                          <Eye size={12} /> View
                        </button>
                        {/* Repeated Reassign button — disabled per request (use View modal for granular lead reassignment) */}
                        {false && (
                          <button
                            className="btn btn-sm btn-secondary"
                            onClick={() => { setShowReassignFileModal(inst); setReassignFileTargetUserId(inst.assignedToId); }}
                            title="Reassign entire file to another user"
                            style={{ padding: '0.28rem 0.6rem', fontSize: '0.74rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem', whiteSpace: 'nowrap' }}
                          >
                            <UserCheck size={12} /> Reassign
                          </button>
                        )}
                        <button
                          className="btn btn-sm btn-danger"
                          onClick={async () => {
                            if (await confirmAsync(`Delete assignment file '${displayFileName}'?`, { danger: true, confirmLabel: 'Delete' })) {
                              deleteAssignmentFiles([inst.id]);
                              addToast(`Deleted assignment file '${displayFileName}'`, 'success');
                            }
                          }}
                          title="Delete this file"
                          style={{ padding: '0.28rem 0.45rem', display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <TablePager pager={instancePager} label="files" />

      </div>

      {/* Sub-Block 4 & 5 Modal: Instance Real-Time Tracking & Granular Lead Operations */}
      {activeInstanceModal && instanceStats && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1000, padding: '1rem' }}>
          <div className="card" style={{ width: '100%', maxWidth: '900px', maxHeight: '90vh', overflowY: 'auto', border: '1px solid var(--border-color)', boxShadow: '0 20px 25px -5px rgba(0,0,0,0.5)' }}>
            
            {/* Modal Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', borderBottom: '1px solid var(--border-color)', paddingBottom: '0.75rem', marginBottom: '1rem' }}>
              <div>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', color: 'var(--accent)', fontSize: '0.78rem', fontWeight: 600 }}>
                  <PieChart size={14} /> REAL-TIME DISPOSITION & INSTANCE TRACKING
                </div>
                <h2 style={{ margin: '0.25rem 0 0 0', fontSize: '1.25rem', fontWeight: 700, color: 'var(--text-main)' }}>
                  {activeInstanceModal.sourceFileName || activeInstanceModal.sourceFile || activeInstanceModal.batchName || activeInstanceModal.fileName || 'Sample_Bulk_Leads.csv'}
                </h2>
                <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '0.25rem' }}>
                  Assigned To: <strong style={{ color: 'var(--text-main)' }}>{activeInstanceModal.assignedToName}</strong> • Language: <strong>{activeInstanceModal.language}</strong> • Date: <strong>{activeInstanceModal.date}</strong>
                </div>
              </div>

              <button
                className="btn btn-sm btn-secondary"
                onClick={() => { setActiveInstanceModal(null); setSelectedGranularLeadIds([]); }}
                style={{ padding: '0.35rem' }}
              >
                <X size={18} />
              </button>
            </div>

            {/* Instance Real-Time Stat Cards */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '0.75rem', marginBottom: '1.25rem' }}>
              <div style={{ background: 'var(--bg-card)', border: '1px solid var(--border-color)', padding: '0.85rem', borderRadius: '8px' }}>
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '0.25rem' }}>Total Leads Uploaded</div>
                <div style={{ fontSize: '1.4rem', fontWeight: 700, color: 'var(--text-main)' }}>{instanceStats.total}</div>
              </div>

              <div style={{ background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.3)', padding: '0.85rem', borderRadius: '8px' }}>
                <div style={{ fontSize: '0.75rem', color: '#10b981', marginBottom: '0.25rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                  <PhoneCall size={14} /> Dialed Leads
                </div>
                <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#10b981' }}>{instanceStats.dialed}</div>
              </div>

              <div style={{ background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.3)', padding: '0.85rem', borderRadius: '8px' }}>
                <div style={{ fontSize: '0.75rem', color: '#f59e0b', marginBottom: '0.25rem', display: 'flex', alignItems: 'center', gap: '0.3rem' }}>
                  <PhoneOff size={14} /> Uncontacted Left
                </div>
                <div style={{ fontSize: '1.4rem', fontWeight: 700, color: '#f59e0b' }}>{instanceStats.uncontacted}</div>
              </div>
            </div>

            {/* Disposition Status Breakdown */}
            <div style={{ marginBottom: '1.25rem', background: 'var(--bg-card)', padding: '1rem', borderRadius: '8px', border: '1px solid var(--border-color)' }}>
              <h4 style={{ margin: '0 0 0.75rem 0', fontSize: '0.88rem', fontWeight: 600, color: 'var(--text-main)' }}>
                Disposition Status Breakdown (Updated by Assigned User)
              </h4>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem' }}>
                {Object.entries(instanceStats.dispositionBreakdown).map(([dispName, count]) => (
                  <div key={dispName} style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', background: 'rgba(255,255,255,0.03)', border: '1px solid var(--border-color)', padding: '0.35rem 0.65rem', borderRadius: '6px', fontSize: '0.78rem' }}>
                    <span style={{ color: 'var(--text-main)', fontWeight: 500 }}>{dispName}:</span>
                    <strong style={{ color: count > 0 ? 'var(--accent)' : 'var(--text-muted)' }}>{count}</strong>
                  </div>
                ))}
              </div>
            </div>

            {/* Granular Lead Operations Toolbar (Sub-block 5) */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.75rem', background: 'rgba(147, 51, 234, 0.08)', padding: '0.6rem 0.85rem', borderRadius: '6px', border: '1px solid rgba(147, 51, 234, 0.2)' }}>
              <div style={{ fontSize: '0.82rem', color: 'var(--text-main)', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <Layers size={15} style={{ color: 'var(--accent)' }} />
                <span>Granular Lead Operations ({selectedGranularLeadIds.length} lead(s) selected)</span>
              </div>

              {selectedGranularLeadIds.length > 0 && (
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button
                    className="btn btn-sm btn-primary"
                    onClick={() => setShowGranularReassignModal(true)}
                    style={{ fontSize: '0.75rem' }}
                  >
                    Reassign Selected ({selectedGranularLeadIds.length})
                  </button>
                  <button
                    className="btn btn-sm btn-danger"
                    onClick={handleGranularDelete}
                    style={{ fontSize: '0.75rem' }}
                  >
                    Delete Selected ({selectedGranularLeadIds.length})
                  </button>
                </div>
              )}
            </div>

            {/* Instance Leads List Table */}
            <div className="table-container">
              <table className="table" style={{ fontSize: '0.84rem' }}>
                <thead>
                  <tr style={{ borderBottom: '2px solid var(--border-color)' }}>
                    <th style={{ width: '44px', textAlign: 'center', padding: '0.8rem 0.5rem', verticalAlign: 'middle' }}>
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                        <input
                          type="checkbox"
                          checked={selectedGranularLeadIds.length === instanceStats.instLeads.length && instanceStats.instLeads.length > 0}
                          onChange={() => {
                            if (selectedGranularLeadIds.length === instanceStats.instLeads.length) {
                              setSelectedGranularLeadIds([]);
                            } else {
                              setSelectedGranularLeadIds(instanceStats.instLeads.map(l => l.id));
                            }
                          }}
                          aria-label="Select all granular leads"
                        />
                      </div>
                    </th>
                    <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.8rem 1rem' }}>Lead ID</th>
                    <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.8rem 1rem' }}>Contact Person</th>
                    <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.8rem 1rem' }}>Phone</th>
                    <th style={{ fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.8rem 1rem' }}>Disposition Status</th>
                  </tr>
                </thead>
                <tbody>
                  {instanceRows.visible.map(l => (
                    <tr key={l.id} style={{ transition: 'background 0.15s ease' }}>
                      <td style={{ textAlign: 'center', padding: '0.8rem 0.5rem', verticalAlign: 'middle' }}>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                          <input
                            type="checkbox"
                            checked={selectedGranularLeadIds.includes(l.id)}
                            onChange={() => toggleGranularLeadSelection(l.id)}
                            aria-label={`Select lead ${l.id}`}
                          />
                        </div>
                      </td>
                      <td style={{ padding: '0.8rem 1rem' }}><code style={{ fontSize: '0.78rem', color: 'var(--accent)', background: 'var(--accent-soft)', padding: '0.15rem 0.45rem', borderRadius: '5px', fontWeight: 600 }}>{l.id}</code></td>
                      <td style={{ padding: '0.8rem 1rem', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>{l.contactPerson}</td>
                      <td>{l.phone}</td>
                      <td>
                        <span className={`badge ${l.disposition === 'New Lead' ? 'badge-info' : 'badge-success'}`}>
                          {l.disposition || 'New Lead'}
                        </span>
                      </td>
                    </tr>
                  ))}
                  <ShowMoreRow more={instanceRows} />
                </tbody>
              </table>
            </div>

          </div>
        </div>
      )}

      {/* Fulfill Inbound Request Modal */}
      {showFulfillModal && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1100 }}>
          <div className="card" style={{ width: '100%', maxWidth: '440px', border: '1px solid var(--border-color)' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: 'var(--text-main)' }}>Fulfill Inbound Lead Request</h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
              Assign requested {showFulfillModal.quantity} ({showFulfillModal.language}) leads to target user. Request will automatically disappear upon confirmation.
            </p>

            <div className="form-group" style={{ marginBottom: '1rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Target User</label>
              <select
                className="form-select"
                value={fulfillTargetUserId}
                onChange={(e) => setFulfillTargetUserId(e.target.value)}
              >
                {users.map(u => (
                  <option key={u.id} value={u.id}>{u.name} ({u.role})</option>
                ))}
              </select>
            </div>

            <div className="form-group" style={{ marginBottom: '1.25rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Quantity to Assign</label>
              <input
                type="number"
                className="form-control"
                value={fulfillQuantity}
                onChange={(e) => setFulfillQuantity(e.target.value)}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button className="btn btn-secondary" onClick={() => setShowFulfillModal(null)}>Cancel</button>
              <button className="btn btn-success" onClick={handleConfirmFulfillRequest} disabled={allocating}>{allocating ? 'Assigning…' : 'Confirm & Fulfill'}</button>
            </div>
          </div>
        </div>
      )}

      {/* Reassign File Level Modal */}
      {showReassignFileModal && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1100 }}>
          <div className="card" style={{ width: '100%', maxWidth: '440px', border: '1px solid var(--border-color)' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: 'var(--text-main)' }}>Reassign Assignment File</h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
              Reassign entire batch file <strong>'{showReassignFileModal.sourceFileName || showReassignFileModal.sourceFile || showReassignFileModal.batchName || showReassignFileModal.fileName || 'Sample_Bulk_Leads.csv'}'</strong> to another user.
            </p>

            <div className="form-group" style={{ marginBottom: '1.25rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Reassign To User</label>
              <select
                className="form-select"
                value={reassignFileTargetUserId}
                onChange={(e) => setReassignFileTargetUserId(e.target.value)}
              >
                {users.map(u => (
                  <option key={u.id} value={u.id}>{u.name} ({u.role})</option>
                ))}
              </select>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button className="btn btn-secondary" onClick={() => setShowReassignFileModal(null)}>Cancel</button>
              <button className="btn btn-primary" onClick={handleConfirmReassignFile}>Confirm Reassign</button>
            </div>
          </div>
        </div>
      )}

      {/* Granular Lead Reassign Modal */}
      {showGranularReassignModal && (
        <div className="modal-backdrop" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', backdropFilter: 'blur(4px)', display: 'flex', justifyContent: 'center', alignItems: 'center', zIndex: 1200 }}>
          <div className="card" style={{ width: '100%', maxWidth: '440px', border: '1px solid var(--border-color)' }}>
            <h3 style={{ margin: '0 0 0.5rem 0', color: 'var(--text-main)' }}>Granular Lead Reassignment</h3>
            <p style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginBottom: '1rem' }}>
              Reassign {selectedGranularLeadIds.length} selected lead(s) to target user.
            </p>

            <div className="form-group" style={{ marginBottom: '1.25rem' }}>
              <label style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>Target User</label>
              <select
                className="form-select"
                value={granularTargetUserId}
                onChange={(e) => setGranularTargetUserId(e.target.value)}
              >
                <option value="">Select target user...</option>
                {users.map(u => (
                  <option key={u.id} value={u.id}>{u.name} ({u.role})</option>
                ))}
              </select>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '0.5rem' }}>
              <button className="btn btn-secondary" onClick={() => setShowGranularReassignModal(false)}>Cancel</button>
              <button className="btn btn-primary" disabled={!granularTargetUserId} onClick={handleGranularReassign}>Confirm Reassign</button>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

/** The leads of one uploaded file (within the chosen dates): view them, tick some or all, reassign or delete. */
const FileLeadsPanel = ({ fileName, total, loading, error, allIds, pageLeads, page, totalPages, setPage, dateRange, picked, setPicked, onReassign, onDelete, onClear }) => {
  const [from, to] = dateRange;
  const [selecting, setSelecting] = useState(false);
  const { startProgress } = useProgress();
  const pickedSet = useMemo(() => new Set(picked), [picked]);
  const allPicked = total > 0 && picked.length >= total;
  const toggle = (id) => setPicked(prev => (prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]));
  const toggleAll = async () => {
    if (allPicked) { setPicked([]); return; }
    setSelecting(true);
    const task = total > 2000
      ? startProgress({ title: 'Selecting leads', message: `Selecting all ${Number(total).toLocaleString()} leads of '${fileName}'…` })
      : null;
    try {
      const ids = await allIds();
      setPicked(ids);
      task?.finish(`Selected ${ids.length.toLocaleString()} lead(s).`);
    } catch { /* the error line below says why */ } finally { task?.close(); setSelecting(false); }
  };
  const th = { fontSize: '0.68rem', letterSpacing: '0.07em', textTransform: 'uppercase', fontWeight: 700, color: 'var(--text-muted)', padding: '0.6rem 0.75rem', whiteSpace: 'nowrap' };
  const td = { padding: '0.6rem 0.75rem', fontSize: '0.8rem', verticalAlign: 'middle' };
  return (
    <div style={{ border: '1px solid rgba(110, 86, 207, 0.25)', borderRadius: '10px', padding: '0.85rem 1rem', display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '0.6rem' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.5rem', flexWrap: 'wrap', minWidth: 0 }}>
          <FileSpreadsheet size={15} style={{ color: '#818cf8', flexShrink: 0 }} />
          <strong style={{ fontSize: '0.86rem', color: 'var(--text-main)', overflowWrap: 'anywhere' }}>{fileName}</strong>
          <span style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
            {total.toLocaleString()} lead{total === 1 ? '' : 's'}{from || to ? ` uploaded ${from || 'from the start'} to ${to || 'today'}` : ''}
            {loading ? ' · loading…' : ''}
          </span>
          {picked.length > 0 && <span className="badge badge-purple">{picked.length} selected</span>}
        </div>
        <div style={{ display: 'flex', gap: '0.45rem', flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-sm btn-secondary" disabled={!total || selecting} onClick={toggleAll} style={{ fontSize: '0.76rem' }}>
            {allPicked ? 'Clear selection' : selecting ? 'Selecting…' : `Select all ${total.toLocaleString()}`}
          </button>
          <button type="button" className="btn btn-sm btn-primary" disabled={!picked.length} onClick={onReassign} style={{ fontSize: '0.76rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
            <UserCheck size={13} /> Reassign Selected
          </button>
          <button type="button" className="btn btn-sm btn-danger" disabled={!picked.length} onClick={onDelete} style={{ fontSize: '0.76rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }}>
            <Trash2 size={13} /> Delete Selected
          </button>
          <button type="button" className="btn btn-sm btn-secondary" onClick={onClear} style={{ fontSize: '0.76rem', display: 'inline-flex', alignItems: 'center', gap: '0.3rem' }} aria-label="Show all files">
            <X size={13} /> All files
          </button>
        </div>
      </div>
      {error && <div role="alert" style={{ fontSize: '0.78rem', color: '#ef4444' }}>{error}</div>}
      <div className="table-container">
        <table className="table" style={{ fontSize: '0.82rem' }}>
          <thead>
            <tr>
              <th style={{ ...th, width: '40px', textAlign: 'center' }}>
                <input type="checkbox" checked={allPicked} disabled={selecting} onChange={toggleAll} aria-label="Select every lead of this file" />
              </th>
              <th style={th}>Lead</th>
              <th style={th}>Phone</th>
              <th style={th}>Language</th>
              <th style={th}>Assigned To</th>
              <th style={th}>Disposition</th>
              <th style={th}>Uploaded</th>
            </tr>
          </thead>
          <tbody>
            {pageLeads.length === 0 ? (
              <tr><td colSpan={7} style={{ ...td, textAlign: 'center', color: 'var(--text-muted)', padding: '1.25rem' }}>No lead of this file matches the filters.</td></tr>
            ) : pageLeads.map(l => (
              <tr key={l.id} style={{ background: pickedSet.has(l.id) ? 'rgba(110, 86, 207, 0.08)' : 'transparent' }}>
                <td style={{ ...td, textAlign: 'center' }}>
                  <input type="checkbox" checked={pickedSet.has(l.id)} onChange={() => toggle(l.id)} aria-label={`Select ${l.contactPerson || l.clientName || l.id}`} />
                </td>
                <td style={td}><div style={{ fontWeight: 600 }}>{l.contactPerson || l.clientName || '—'}</div><div style={{ fontSize: '0.7rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>{l.id}</div></td>
                <td style={td}>{l.phone || '—'}</td>
                <td style={td}>{l.language || '—'}</td>
                <td style={td}>{l.assignedToName || 'Unassigned'}</td>
                <td style={td}>{l.disposition || '—'}</td>
                <td style={{ ...td, fontFamily: 'monospace', whiteSpace: 'nowrap' }}>{leadUploadDay(l) || '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {totalPages > 1 && (
        <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center', gap: '0.5rem', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
          <button type="button" className="btn btn-sm btn-secondary" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Previous page"><ChevronLeft size={13} /></button>
          Page {page} of {totalPages}
          <button type="button" className="btn btn-sm btn-secondary" disabled={page >= totalPages} onClick={() => setPage(page + 1)} aria-label="Next page"><ChevronRight size={13} /></button>
        </div>
      )}
    </div>
  );
};

export default LeadSummarySuperAdmin;
