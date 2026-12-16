import React, { useState, useEffect, useMemo } from 'react';
import * as XLSX from 'xlsx';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { useProgress, nextPaint } from './ProgressPopup';
import { 
  Upload, 
  FileSpreadsheet, 
  UserPlus, 
  BarChart3, 
  Download, 
  CheckCircle, 
  AlertTriangle, 
  Tag, 
  ShieldAlert,
  PieChart,
  Filter,
  UserCheck,
  Search,
  FileText
} from 'lucide-react';
import { useCanDownload } from '../lib/downloadAccess';
import { buildLeadIndex, unassignedCountFor, assignedCountFor, totalCountFor, newLeadCountFor, LARGE_BATCH, ADMIN_TARGET_ROLES } from '../lib/leadIndex';
import { confirmAsync } from './ConfirmDialog';
import { readLeadFile, isLeadFile, parseCsvLine, normalizeHeader, LEAD_FILE_ACCEPT } from '../lib/leadFile';

const PREVIEW_ROWS = 50;   // rows of a loaded file shown in the text box

export const LeadUploadModule = () => {
  const canDownload = useCanDownload();
  const { 
    leads = [], 
    addLead, 
    addBulkLeads, 
    simulatedRole, 
    currentUser,
    hasPermission,
    users = [], 
    addMasterRecords, 
    allocateLeadsByLanguage,
    leadPool,
    watchLeadPool,
    uploadBulkLeads,
    fetchMasterRecords,
    phoneAlreadyKnown
  } = useCRM();
  
  const { showToast } = useToast();
  const { startProgress } = useProgress();

  // Permission control: Driven by Super Admin permissions, not hardcoded role
  const canBulkUpload = hasPermission('lead-upload-bulk');
  const canViewReports = hasPermission('lead-upload-reports');
  const isSuperAdmin = canBulkUpload;

  // Active sub-block state: 'master', 'bulk', 'single', 'report'
  const [activeSubBlock, setActiveSubBlock] = useState(canBulkUpload ? 'bulk' : 'single');

  // --- 1. Data Record Upload State ---
  const [masterInputText, setMasterInputText] = useState('');
  const [masterSearch, setMasterSearch] = useState('');
  const [masterError, setMasterError] = useState('');

  // --- 2. Bulk Upload State ---
  const [bulkInputText, setBulkInputText] = useState('');
  const [bulkError, setBulkError] = useState('');
  const [uploadResult, setUploadResult] = useState(null);
  const [csvFileName, setCsvFileName] = useState('');
  const [excelFileName, setExcelFileName] = useState('');
  const csvFileInputRef = React.useRef(null);
  const excelFileInputRef = React.useRef(null);
  // A loaded file's full text is kept out of React state: a 100,000-row file inside the text box made every
  // re-render of this screen (one every few seconds from the background sync) freeze the page for seconds.
  // The box shows only its first rows; the whole file is what gets uploaded.
  const loadedFileTextRef = React.useRef(null);
  const [loadedFileRows, setLoadedFileRows] = useState(0);
  const clearLoadedFile = () => { loadedFileTextRef.current = null; setLoadedFileRows(0); };

  // Dynamic Lead Assignment State (Block 1 Integration)
  const [assignLang, setAssignLang] = useState('Hindi');
  const [assignQty, setAssignQty] = useState('10');
  const [allocating, setAllocating] = useState(false);
  // One pass over the leads per change; the page's counts read from it
  // Unassigned leads stay on the server (100,000+ after a dump): their counts come from leadPool
  const leadIndex = useMemo(() => buildLeadIndex(leads, leadPool), [leads, leadPool]);
  useEffect(() => watchLeadPool(), []);
  const [uploading, setUploading] = useState(null);   // {done, total} while a bulk upload is being sent

  // Master Data: read from the server a page at a time (57,000+ records), searched there
  const MASTER_PAGE = 100;
  const [masterPage, setMasterPage] = useState({ items: [], total: 0, all: 0, loading: false, error: '' });
  const [masterReload, setMasterReload] = useState(0);
  const loadMaster = async (offset, append) => {
    setMasterPage(prev => ({ ...prev, loading: true, error: '' }));
    try {
      const body = await fetchMasterRecords({ q: masterSearch.trim(), offset, limit: MASTER_PAGE });
      setMasterPage(prev => ({ items: append ? [...prev.items, ...(body.items || [])] : (body.items || []),
        total: body.total || 0, all: body.all || 0, loading: false, error: '' }));
    } catch (err) {
      setMasterPage(prev => ({ ...prev, loading: false, error: err.message || 'Could not load Master Data.' }));
    }
  };
  useEffect(() => {
    if (!canBulkUpload && !canViewReports) return undefined;
    const t = setTimeout(() => loadMaster(0, false), 300);
    return () => clearTimeout(t);
  }, [masterSearch, masterReload]);
  const [assignTargetUserId, setAssignTargetUserId] = useState(() => {
    const activeExec = (users || []).find(u => u.status === 'Active' && u.role === 'Executive');
    const firstActive = (users || []).find(u => u.status === 'Active');
    return activeExec?.id || firstActive?.id || '';
  });

  // --- 3. Single Upload Form State ---
  const [singleForm, setSingleForm] = useState({
    contactPerson: '',
    phone: '',
    language: 'English'
  });

  useEffect(() => {
    if (!canBulkUpload && activeSubBlock !== 'single' && (activeSubBlock !== 'report' || !canViewReports)) {
      setActiveSubBlock('single');
    }
  }, [canBulkUpload, canViewReports, activeSubBlock]);

  useEffect(() => {
    const activeUsers = (users || []).filter(u => u.status === 'Active');
    if (activeUsers.length > 0 && (!assignTargetUserId || !activeUsers.some(u => u.id === assignTargetUserId))) {
      const defaultUser = activeUsers.find(u => u.role === 'Executive') || activeUsers[0];
      setAssignTargetUserId(defaultUser.id);
    }
  }, [users, assignTargetUserId]);

  // ==========================================
  // HANDLER: Data Record Upload (Super Admin)
  // ==========================================
  const handleMasterUpload = async (e) => {
    e.preventDefault();
    setMasterError('');

    if (!masterInputText.trim()) {
      showToast('Paste the leads or upload a CSV / Excel file first.', 'warning');
      return;
    }

    const lines = masterInputText.replace(/^﻿/, '').trim().split(/\r\n|\n|\r/).filter(l => l.replace(/,/g, '').trim().length > 0);
    if (lines.length < 1) {
      setMasterError('Invalid File Format');
      showToast('Invalid File Format', 'error');
      return;
    }

    // Strict Order Validation: 1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE
    const headerCols = parseCsvLine(lines[0]).map(normalizeHeader);
    if (headerCols.length < 3 || headerCols[0] !== 'CONTACT NAME' || headerCols[1] !== 'CONTACT NUMBER' || headerCols[2] !== 'LANGUAGE') {
      setMasterError('Invalid File Format: Headers must strictly follow 1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE');
      showToast('Invalid File Format', 'error');
      return;
    }

    const newRecords = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = parseCsvLine(lines[i]);
      if (parts.length >= 2 && parts[0] && parts[1]) {
        newRecords.push({
          contactPerson: parts[0],
          phone: parts[1],
          language: parts[2] || 'English'
        });
      }
    }

    if (newRecords.length === 0) {
      setMasterError('Invalid File Format: No valid data rows found.');
      showToast('Invalid File Format', 'error');
      return;
    }

    const task = startProgress({
      title: 'Saving Master Data',
      message: `Saving ${newRecords.length.toLocaleString()} reference records to the server…`,
      total: newRecords.length, unit: 'records',
    });
    try {
      await addMasterRecords(newRecords, (done) => task.update(done));
      task.finish(`Saved ${newRecords.length.toLocaleString()} Master Data records.`);
    } catch (err) {
      task.close();
      setMasterError(err.message);
      showToast(err.message, 'error');
      return;
    } finally {
      task.close();
    }
    showToast(`Master Data Database updated with ${newRecords.length.toLocaleString()} reference records.`, 'success');
    setMasterInputText('');
    setMasterReload(n => n + 1);
  };

  // ==========================================
  // HANDLER: Lead file upload (.csv, .xlsx, .xls) for Bulk Upload
  // Both buttons accept every format and read it the same way (src/lib/leadFile.js), so a file is never
  // refused or misread depending on which button was used or how Excel saved it.
  // ==========================================
  const handleLeadFileUpload = async (e) => {
    const input = e.target;
    const file = input.files && input.files[0];
    // Reset straight away so choosing the same file again always fires a fresh upload
    input.value = '';
    if (!file) return;
    if (!isLeadFile(file.name)) {
      showToast('Unsupported file. Upload a .csv, .xlsx or .xls file.', 'error');
      return;
    }
    const task = startProgress({ title: 'Reading file', message: `Reading "${file.name}"… Big Excel files can take a few seconds.` });
    try {
      await nextPaint();   // show the pop-up before the file is parsed, which keeps the page busy
      const csvContent = await readLeadFile(file);
      const allLines = csvContent.split('\n');
      const rowCount = Math.max(0, allLines.length - 1);
      task.finish(`"${file.name}" read: ${rowCount.toLocaleString()} row(s).`);
      const isCsv = file.name.toLowerCase().endsWith('.csv');
      setCsvFileName(isCsv ? file.name : '');
      setExcelFileName(isCsv ? '' : file.name);
      loadedFileTextRef.current = csvContent;
      setLoadedFileRows(rowCount);
      setBulkInputText(allLines.slice(0, PREVIEW_ROWS + 1).join('\n'));
      setBulkError('');
      setUploadResult(null);
      showToast(`"${file.name}" loaded (${rowCount.toLocaleString()} row(s)). Review and click Process.`, 'success');
    } catch (err) {
      task.close();
      console.error('Lead file upload failed:', err);
      setCsvFileName('');
      setExcelFileName('');
      clearLoadedFile();      // never upload an earlier file's rows under the wrong name
      setBulkInputText('');
      showToast(err.message || 'The file could not be read.', 'error');
    } finally {
      task.close();
    }
  };

  const handleCsvFileUpload = handleLeadFileUpload;
  const handleExcelFileUpload = handleLeadFileUpload;

  // ==========================================
  // HANDLER: Bulk Upload (Super Admin)
  // ==========================================
  const handleBulkUploadSubmit = async (e) => {
    e.preventDefault();
    setBulkError('');

    const bulkSource = loadedFileTextRef.current ?? bulkInputText;
    if (!bulkSource.trim()) {
      showToast('Paste the leads or upload a CSV / Excel file first.', 'warning');
      return;
    }

    const lines = bulkSource.replace(/^\uFEFF/, '').trim().split(/\r\n|\n|\r/).filter(l => l.replace(/,/g, '').trim().length > 0);
    if (lines.length < 1) {
      setBulkError('Invalid File Format');
      showToast('Invalid File Format', 'error');
      return;
    }

    // Strict Order Validation: 1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE
    const headerCols = parseCsvLine(lines[0]).map(normalizeHeader);
    if (headerCols.length < 3 || headerCols[0] !== 'CONTACT NAME' || headerCols[1] !== 'CONTACT NUMBER' || headerCols[2] !== 'LANGUAGE') {
      setBulkError('Invalid File Format: Column order must strictly follow 1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE');
      showToast('Invalid File Format', 'error');
      return;
    }

    // Determine active source file name from bulk upload block
    const activeBulkFileName = excelFileName || csvFileName || `Bulk_Upload_${new Date().toISOString().split('T')[0]}.csv`;
    try {
      localStorage.setItem('crm_last_bulk_upload_filename', activeBulkFileName);
    } catch (e) {}

    // Rows missing a number or language fail here; the duplicate check (against every lead and Master Data record)
    // runs on the server, which holds the 100,000+ unassigned leads this browser no longer downloads
    const failed = [];
    const toSend = [];
    for (let i = 1; i < lines.length; i++) {
      const parts = parseCsvLine(lines[i]);
      const name = parts[0] || ''; // NAME is optional
      const phone = parts[1];
      const lang = parts[2];
      if (!phone || !lang) {
        failed.push({
          row: i,
          contactPerson: name || '[No Name]',
          phone: phone || '[Missing Phone]',
          language: lang || '[Missing Language]',
          reason: !phone ? 'Missing CONTACT NUMBER' : 'Missing LANGUAGE'
        });
        continue;
      }
      toSend.push({ row: i, contactPerson: name, phone, language: lang });
    }

    setUploading({ done: 0, total: toSend.length });
    const task = startProgress({
      title: 'Uploading leads',
      message: `Saving the leads of "${activeBulkFileName}" and checking every number against existing leads and Master Data…`,
      total: toSend.length, unit: 'rows',
    });
    let outcome;
    try {
      outcome = await uploadBulkLeads(toSend.map(({ contactPerson, phone, language }) => ({ contactPerson, phone, language })),
        activeBulkFileName, (done, total) => { setUploading({ done, total }); task.update(done); });
      if (outcome.error) {
        task.close();
      } else {
        const counts = { added: 0, duplicate: 0 };
        (outcome.results || []).forEach(r => { if (r.status in counts) counts[r.status] += 1; });
        task.finish(`Upload complete: ${counts.added.toLocaleString()} added, ${counts.duplicate.toLocaleString()} duplicate(s), ${(toSend.length - counts.added - counts.duplicate + failed.length).toLocaleString()} failed.`);
      }
    } catch (err) {
      outcome = { results: [], error: err?.message || 'The upload stopped unexpectedly. Nothing after the last saved part was sent.' };
    } finally {
      task.close();
      setUploading(null);
      setMasterReload(n => n + 1);   // added numbers also became Master Data records
    }
    const successful = [];
    const duplicates = [];
    (outcome.results || []).forEach((r, idx) => {
      const row = toSend[idx];
      const entry = { contactPerson: row.contactPerson, phone: row.phone, language: row.language };
      if (r.status === 'added') successful.push({ ...entry, assignedToName: 'Unassigned', sourceFileName: activeBulkFileName });
      else if (r.status === 'duplicate') duplicates.push({ ...entry, reason: r.reason });
      else failed.push({ row: row.row, contactPerson: row.contactPerson || '[No Name]', phone: row.phone, language: row.language, reason: r.reason });
    });

    setUploadResult({
      successCount: successful.length,
      duplicateCount: duplicates.length,
      failedCount: failed.length,
      totalProcessed: lines.length - 1,
      successful,
      duplicates,
      failed
    });

    if (outcome.error) {
      setBulkError(outcome.error);
      showToast(outcome.error, 'error');
      return;
    }
    showToast(`Bulk Upload complete! ${successful.length.toLocaleString()} New Leads added with default disposition [New Lead].`, 'success');
  };

  // CSV Export Helper
  const downloadCSV = (filename, headers, rows) => {
    const csvContent = 'data:text/csv;charset=utf-8,' 
      + [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast(`Downloaded ${filename}`, 'info');
  };

  // ==========================================
  // HANDLER: Single Upload Form (All Users)
  // ==========================================
  const handleSingleSubmit = async (e) => {
    e.preventDefault();
    if (!singleForm.phone) {
      showToast('Contact Number is required.', 'warning');
      return;
    }

    // Duplicate check against every lead and Master Data record (on the server, which holds them all)
    let isDuplicate;
    try {
      isDuplicate = await phoneAlreadyKnown(singleForm.phone);
    } catch (err) {
      showToast(err.message || 'Could not check the number. Try again.', 'error');
      return;
    }
    if (isDuplicate) {
      showToast('Lead already exists, please contact Super Admin.', 'error');
      return;
    }

    if (!currentUser?.id) {
      showToast('Your sign-in could not be read. Please sign in again.', 'error');
      return;
    }

    // A single-upload lead always goes to the person who uploaded it, never to anyone else
    addLead({
      contactPerson: singleForm.contactPerson,
      phone: singleForm.phone,
      language: singleForm.language,
      assignedToId: currentUser.id,
      assignedToName: currentUser.name,
      uploadedByUserId: currentUser.id
    });

    // Sync into central master database
    addMasterRecords([{ contactPerson: singleForm.contactPerson || singleForm.phone, phone: singleForm.phone, language: singleForm.language }])
      .catch(err => showToast(`The lead was added, but its Master Data record was not: ${err.message}`, 'warning'));

    showToast(`Lead '${singleForm.contactPerson}' uploaded and assigned to you with default disposition [New Lead].`, 'success');
    setSingleForm({
      contactPerson: '',
      phone: '',
      language: 'English'
    });
  };

  // ==========================================
  // HANDLER: Dynamic Lead Assignment by Language
  // ==========================================
  // HANDLER: Dynamic Lead Assignment by Language (Block 1 Routing)
  // ==========================================
  const handleAssignLeads = async () => {
    if (allocating) return;
    if (assignQty === undefined || assignQty === null || String(assignQty).trim() === '') {
      showToast('Quantity Validation: Assign Quantity field is required.', 'error');
      return;
    }
    const qty = Number(assignQty);
    if (!Number.isInteger(qty) || qty <= 0) {
      showToast('Quantity Validation: Assign Quantity must be a valid positive integer greater than zero.', 'error');
      return;
    }
    if (!assignTargetUserId) {
      showToast('Validation: Please pick the user to assign the leads to.', 'warning');
      return;
    }
    const targetUser = users.find(u => u.id === assignTargetUserId);
    if (!targetUser) {
      showToast('Validation: Selected user not found.', 'error');
      return;
    }
    const availableCount = unassignedCountFor(leadIndex, assignLang);
    if (availableCount === 0) {
      showToast(`Quantity Validation: There are no unassigned ${assignLang} leads to assign.`, 'error');
      return;
    }
    if (qty > availableCount) {
      showToast(`Quantity Validation: Cannot allocate ${qty} lead(s). Only ${availableCount} unassigned ${assignLang} lead(s) are available.`, 'error');
      return;
    }
    if (qty >= LARGE_BATCH || ADMIN_TARGET_ROLES.has(targetUser.role)) {
      const ok = await confirmAsync(
        `Assign ${qty.toLocaleString('en-IN')} ${assignLang} lead(s) to ${targetUser.name} (${targetUser.role})?`,
        { confirmLabel: 'Assign' });
      if (!ok) return;
    }

    setAllocating(true);
    const task = startProgress({ title: 'Assigning leads', message: `Assigning ${qty.toLocaleString()} ${assignLang} lead(s) to ${targetUser.name}…` });
    try {
      const result = await allocateLeadsByLanguage(assignLang, qty, assignTargetUserId);
      if (!result || !result.success) {
        task.close();
        showToast(result?.error || 'Lead allocation failed. Nothing was assigned.', 'error');
        return;
      }
      task.finish(`Assigned ${Number(result.assigned).toLocaleString()} lead(s) to ${targetUser.name}.`);
      const allocatedCount = result.assigned;
      const remainingCount = result.remainingUnassigned;
      showToast(`Assigned ${allocatedCount} ${assignLang} lead(s) to ${targetUser.name} (${targetUser.role}). Remaining unassigned: ${remainingCount}.`, 'success');
      if (remainingCount > 0) {
        setAssignQty(String(Math.min(allocatedCount, remainingCount)));
      } else {
        setAssignQty('');
      }
    } finally {
      task.close();
      setAllocating(false);
    }
  };

  // ==========================================
  // METRICS & REPORT CALCULATIONS (Block 2 & 3 Sync)
  // ==========================================
  const languagesList = ['English', 'Hindi', 'Kannada', 'Tamil', 'Telugu', 'Marathi', 'Malayalam', 'Bengali'];

  // Super Admin View Section 1: Unassigned leads breakdown language-wise
  const languageBreakdown = languagesList.map(lang => ({
    language: lang,
    unassignedCount: unassignedCountFor(leadIndex, lang),
    totalCount: totalCountFor(leadIndex, lang),
  }));

  // User Level View Section 2: Count of 'New Lead' disposition per user from Block 2
  const userPerformanceList = users.map(u => ({
    user: u,
    newLeadCount: newLeadCountFor(leadIndex, u),
    totalLeadCount: assignedCountFor(leadIndex, u),
  }));

  // Instant PDF / Printable Report Export Handler
  const handleDownloadPDFReport = () => {
    // Everything that comes from stored data is escaped: this HTML runs in a window of the CRM's own origin
    const esc = (value) => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    const printWindow = window.open('', '_blank');
    const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });

    const htmlContent = `
      <!DOCTYPE html>
      <html>
      <head>
        <title>Lead Upload & Performance Report</title>
        <style>
          body { font-family: 'Segoe UI', Arial, sans-serif; color: #1e293b; padding: 40px; margin: 0; line-height: 1.5; }
          .header { border-bottom: 3px solid #3b82f6; padding-bottom: 16px; margin-bottom: 24px; display: flex; justify-content: space-between; align-items: flex-end; }
          .header h1 { margin: 0; color: #0f172a; font-size: 24px; }
          .header p { margin: 4px 0 0 0; color: #64748b; font-size: 13px; }
          .section { margin-bottom: 32px; }
          .section-title { font-size: 16px; font-weight: 700; color: #1e3a8a; border-left: 4px solid #3b82f6; padding-left: 10px; margin-bottom: 14px; text-transform: uppercase; letter-spacing: 0.5px; }
          table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
          th { background: #f1f5f9; color: #334155; text-align: left; padding: 10px; border-bottom: 2px solid #cbd5e1; font-weight: 600; }
          td { padding: 10px; border-bottom: 1px solid #e2e8f0; }
          .badge { display: inline-block; padding: 3px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; background: #e0f2fe; color: #0369a1; }
          .footer { font-size: 11px; color: #94a3b8; margin-top: 40px; text-align: center; border-top: 1px solid #e2e8f0; padding-top: 16px; }
        </style>
      </head>
      <body>
        <div class="header">
          <div>
            <h1>ASTRA CRM - BLOCK 3 REPORT</h1>
            <p>Lead Upload & Disposition Performance</p>
          </div>
          <div style="text-align: right;">
            <p><strong>Generated:</strong> ${today}</p>
            <p><strong>Scope:</strong> Enterprise System Audit</p>
          </div>
        </div>

        <div class="section">
          <div class="section-title">Page 1: Super Admin View - Unassigned Leads Language Breakdown</div>
          <p style="font-size: 13px; color: #475569;">Total Unassigned Leads in Central Database: <strong>${leadIndex.unassignedTotal}</strong></p>
          <table>
            <thead>
              <tr>
                <th>Language</th>
                <th>Unassigned Leads Count</th>
                <th>Total System Leads</th>
                <th>Language Share</th>
              </tr>
            </thead>
            <tbody>
              ${languageBreakdown.map(l => `
                <tr>
                  <td><strong>${esc(l.language)}</strong></td>
                  <td><span class="badge">${l.unassignedCount} Leads</span></td>
                  <td>${l.totalCount}</td>
                  <td>${leadIndex.totalLeads > 0 ? ((l.totalCount / leadIndex.totalLeads) * 100).toFixed(1) + '%' : '0%'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <div class="section">
          <div class="section-title">Page 2: New Leads per User</div>
          <p style="font-size: 13px; color: #475569;">Aggregated count of active leads with <strong>"New Lead"</strong> status assigned under each user's disposition.</p>
          <table>
            <thead>
              <tr>
                <th>User Name</th>
                <th>Role</th>
                <th>"New Lead" Disposition Count</th>
                <th>Total Assigned Leads</th>
                <th>Workload Share</th>
              </tr>
            </thead>
            <tbody>
              ${userPerformanceList.map(u => `
                <tr>
                  <td><strong>${esc(u.user.name)}</strong></td>
                  <td>${esc(u.user.role)}</td>
                  <td><span class="badge" style="background: #dbeafe; color: #1d4ed8;">${u.newLeadCount} New Leads</span></td>
                  <td>${u.totalLeadCount}</td>
                  <td>${leadIndex.totalLeads > 0 ? ((u.totalLeadCount / leadIndex.totalLeads) * 100).toFixed(1) + '%' : '0%'}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>

        <div class="footer">
          Report compiled by Astra CRM • Confidential & Proprietary
        </div>

        <script>
          window.onload = function() { window.print(); }
        </script>
      </body>
      </html>
    `;

    printWindow.document.write(htmlContent);
    printWindow.document.close();
    showToast('The PDF report opened in a new window, ready to print or save.', 'success');
  };


  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      
      {/* Header & Role Navigation Bar */}
      <div className="directory-card" style={{ padding: '16px 22px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '14px' }}>
          <div>
            <h3 style={{ fontSize: '1.05rem', display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              <Upload size={18} color="var(--accent-primary)" /> Lead Upload & Reports
            </h3>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
              Upload leads in bulk or one at a time, and see lead reports by language and user.
            </p>
          </div>

          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            {isSuperAdmin && (
              <>
                <button
                  className={`btn-secondary ${activeSubBlock === 'bulk' ? 'active' : ''}`}
                  onClick={() => setActiveSubBlock('bulk')}
                  style={{ fontSize: '0.8rem', padding: '6px 12px' }}
                >
                  <Upload size={13} /> Bulk Upload & Routing ({leadIndex.unassignedTotal})
                </button>
              </>
            )}

            <button
              className={`btn-secondary ${activeSubBlock === 'single' ? 'active' : ''}`}
              onClick={() => setActiveSubBlock('single')}
              style={{ fontSize: '0.8rem', padding: '6px 12px' }}
            >
              <UserPlus size={13} /> Single Upload
            </button>

            {canViewReports && (
              <button
                className={`btn-secondary ${activeSubBlock === 'report' ? 'active' : ''}`}
                onClick={() => setActiveSubBlock('report')}
                style={{ fontSize: '0.8rem', padding: '6px 12px' }}
              >
                <BarChart3 size={13} /> Reports
              </button>
            )}
          </div>
        </div>

        {!canBulkUpload && (
          <div className="alert-box alert-info" style={{ marginTop: '12px', fontSize: '0.78rem', padding: '8px 12px' }}>
            <ShieldAlert size={14} /> <strong>Permission Scoping Active:</strong> Bulk spreadsheet upload is disabled for your user account. Single customer entry remains available. Contact Super Admin to enable 'Bulk File Upload &amp; Assignment (Block 3)' in the Feature Access Block.
          </div>
        )}
      </div>

      {/* ============================================================ */}
      {/* SUB-BLOCK 1: DATA RECORD UPLOAD OPTION (SUPER ADMIN ONLY)    */}
      {/* ============================================================ */}
      {activeSubBlock === 'master' && isSuperAdmin && (
        <div className="directory-card" style={{ padding: '20px 24px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <div>
              <h4 style={{ fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
                <FileSpreadsheet size={16} color="var(--accent-primary)" /> Master Data Record Upload (Super Admin Central Database)
              </h4>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
                Upload master datasets serving as central reference database for lead comparison.
              </p>
            </div>
            <span className="badge badge-active" style={{ fontSize: '0.78rem' }}>
              {masterPage.all.toLocaleString()} Reference Records Active
            </span>
          </div>

          <div className="alert-box alert-warning" style={{ marginBottom: '16px' }}>
            <strong>Strict Order Requirement:</strong> Excel/CSV column sequence must strictly follow:
            <code style={{ marginLeft: '6px', background: 'rgba(0,0,0,0.2)', padding: '2px 6px', borderRadius: '4px' }}>
              1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE
            </code>
          </div>

          {masterError && (
            <div className="alert-box alert-warning" style={{ marginBottom: '16px', color: '#ef4444', borderColor: '#ef4444' }}>
              <AlertTriangle size={16} /> <strong>Error:</strong> {masterError}
            </div>
          )}

          <form onSubmit={handleMasterUpload} style={{ marginBottom: '24px' }}>
            <div className="form-group" style={{ marginBottom: '12px' }}>
              <label style={{ fontWeight: 600, fontSize: '0.85rem' }}>Paste Excel / CSV Master Dataset:</label>
              <textarea
                rows={4}
                value={masterInputText}
                onChange={(e) => setMasterInputText(e.target.value)}
                placeholder="Paste rows here, one record per line, in this order:&#10;CONTACT NAME, CONTACT NUMBER, LANGUAGE&#10;&#10;Example:  Full Name, 98xxxxxxxx, Hindi"
                style={{ fontFamily: 'monospace', fontSize: '0.82rem' }}
              />
            </div>

            <div style={{ display: 'flex', gap: '10px' }}>
              <button type="submit" className="btn-primary">
                Upload & Process Master Dataset
              </button>
            </div>
          </form>

          {/* Master Records Central Table */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <h4 style={{ fontSize: '0.86rem', color: 'var(--text-secondary)', margin: 0 }}>
              Central Reference Database Records ({masterSearch.trim() ? `${masterPage.total.toLocaleString()} of ${masterPage.all.toLocaleString()}` : masterPage.all.toLocaleString()})
            </h4>
            <div style={{ position: 'relative', width: '220px' }}>
              <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                type="text"
                placeholder="Search master database..."
                value={masterSearch}
                onChange={(e) => setMasterSearch(e.target.value)}
                style={{ paddingLeft: '30px', fontSize: '0.78rem', height: '32px' }}
              />
            </div>
          </div>

          <div className="table-responsive">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>No.</th>
                  <th>CONTACT NAME</th>
                  <th>CONTACT NUMBER</th>
                  <th>LANGUAGE</th>
                  <th>Database Status</th>
                </tr>
              </thead>
              <tbody>
                {masterPage.items.map((m, idx) => (
                  <tr key={m.id || idx}>
                    <td style={{ color: 'var(--text-muted)' }}>{idx + 1}</td>
                    <td style={{ fontWeight: 600 }}>{m.contactPerson}</td>
                    <td>{m.phone}</td>
                    <td><span className="badge" style={{ backgroundColor: 'var(--bg-input)' }}>{m.language}</span></td>
                    <td><span className="badge badge-active"><CheckCircle size={10} /> Central Reference</span></td>
                  </tr>
                ))}
                {!masterPage.loading && masterPage.items.length === 0 && (
                  <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>{masterSearch.trim() ? 'No record matches the search.' : 'No Master Data records yet.'}</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {masterPage.error && <div role="alert" style={{ color: '#ef4444', fontSize: '0.8rem', marginTop: '8px' }}>{masterPage.error}</div>}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            <span>Showing {masterPage.items.length.toLocaleString()} of {masterPage.total.toLocaleString()}</span>
            {masterPage.items.length < masterPage.total && (
              <button type="button" className="btn btn-sm btn-secondary" disabled={masterPage.loading} onClick={() => loadMaster(masterPage.items.length, true)}>
                {masterPage.loading ? 'Loading…' : `Show ${Math.min(MASTER_PAGE, masterPage.total - masterPage.items.length)} more`}
              </button>
            )}
          </div>
        </div>
      )}

      {/* ============================================================ */}
      {/* SUB-BLOCK 2: BULK UPLOAD OPTION (SUPER ADMIN ONLY)          */}
      {/* ============================================================ */}
      {activeSubBlock === 'bulk' && isSuperAdmin && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="directory-card" style={{ padding: '20px 24px' }}>
            <h4 style={{ fontSize: '0.95rem', marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Upload size={16} color="var(--accent-primary)" /> Bulk Upload (Super Admin)
            </h4>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '14px' }}>
              Bulk lead processing engine. Compares uploaded entries against master data record database. All new successful leads initialize with default status <strong>New Lead</strong>.
            </p>

            <div className="alert-box alert-info" style={{ marginBottom: '16px' }}>
              <strong>Strict Order Requirement:</strong> File headers must strictly follow exact order:
              <code style={{ marginLeft: '6px', background: 'rgba(0,0,0,0.2)', padding: '2px 6px', borderRadius: '4px' }}>
                1) CONTACT NAME, 2) CONTACT NUMBER, 3) LANGUAGE
              </code>
            </div>

            {bulkError && (
              <div className="alert-box alert-warning" style={{ marginBottom: '16px', color: '#ef4444', borderColor: '#ef4444' }}>
                <AlertTriangle size={16} /> <strong>Upload Error:</strong> {bulkError}
              </div>
            )}

            <form onSubmit={handleBulkUploadSubmit}>
              {/* File Upload Row: CSV & Excel (.xlsx, .xlxs) */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', marginBottom: '14px', padding: '12px 14px', background: 'var(--bg-input)', border: '1px dashed var(--accent-primary)', borderRadius: '8px' }}>
                <input
                  ref={csvFileInputRef}
                  type="file"
                  accept={LEAD_FILE_ACCEPT}
                  onChange={handleCsvFileUpload}
                  style={{ display: 'none' }}
                  id="bulk-csv-file-input"
                />
                <input
                  ref={excelFileInputRef}
                  type="file"
                  accept={LEAD_FILE_ACCEPT}
                  onChange={handleExcelFileUpload}
                  style={{ display: 'none' }}
                  id="bulk-excel-file-input"
                />

                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => csvFileInputRef.current && csvFileInputRef.current.click()}
                    style={{ fontSize: '0.82rem', padding: '7px 14px', display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap' }}
                  >
                    <Upload size={14} /> Upload .CSV File
                  </button>

                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={() => excelFileInputRef.current && excelFileInputRef.current.click()}
                    style={{ fontSize: '0.82rem', padding: '7px 14px', display: 'flex', alignItems: 'center', gap: '6px', whiteSpace: 'nowrap', borderColor: '#10b981', color: '#10b981' }}
                  >
                    <FileSpreadsheet size={14} /> Upload Excel File (.xlsx / .xls)
                  </button>

                  <div style={{ flex: 1, minWidth: '200px' }}>
                    {csvFileName ? (
                      <span style={{ fontSize: '0.82rem', color: '#10b981', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <CheckCircle size={14} /> CSV: {csvFileName} — loaded into editor below
                      </span>
                    ) : excelFileName ? (
                      <span style={{ fontSize: '0.82rem', color: '#10b981', fontWeight: 600, display: 'flex', alignItems: 'center', gap: '6px' }}>
                        <CheckCircle size={14} /> Excel: {excelFileName} — converted & loaded below
                      </span>
                    ) : (
                      <span style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                        Select a <strong>.csv</strong> or <strong>.xlsx / .xls</strong> file (Columns: CONTACT NAME, CONTACT NUMBER, LANGUAGE)
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="form-group" style={{ marginBottom: '14px' }}>
                <label style={{ fontWeight: 600, fontSize: '0.85rem' }}>Preview / Paste CSV Dataset:</label>
                {loadedFileRows > PREVIEW_ROWS && (
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '2px 0 6px', display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap' }}>
                    <span>Showing the first {PREVIEW_ROWS} of {loadedFileRows.toLocaleString()} rows. All {loadedFileRows.toLocaleString()} rows will be uploaded.</span>
                    <button type="button" className="btn-secondary" style={{ fontSize: '0.75rem', padding: '3px 10px' }}
                      onClick={() => { clearLoadedFile(); setBulkInputText(''); setCsvFileName(''); setExcelFileName(''); }}>
                      Clear file
                    </button>
                  </div>
                )}
                <textarea
                  rows={5}
                  value={bulkInputText}
                  readOnly={loadedFileRows > PREVIEW_ROWS}
                  onChange={(e) => { clearLoadedFile(); setBulkInputText(e.target.value); setCsvFileName(''); setExcelFileName(''); }}
                  placeholder="Paste rows here, one lead per line, in this order:&#10;CONTACT NAME, CONTACT NUMBER, LANGUAGE&#10;&#10;Example:  Full Name, 98xxxxxxxx, Hindi"
                  style={{ fontFamily: 'monospace', fontSize: '0.82rem' }}
                />
              </div>

              <div style={{ display: 'flex', gap: '10px' }}>
                <button type="submit" className="btn-primary" disabled={!!uploading}>
                  {uploading ? `Uploading… ${uploading.done.toLocaleString()} of ${uploading.total.toLocaleString()} rows` : 'Process Bulk Upload Sheet'}
                </button>
              </div>
            </form>
          </div>

          {/* BULK UPLOAD ANALYTICS & EXPORT DASHBOARD */}
          {uploadResult && (() => {
            const total = uploadResult.totalProcessed || 1;
            const successPct = uploadResult.totalProcessed > 0 ? ((uploadResult.successCount / total) * 100).toFixed(1) : '0.0';
            const duplicatePct = uploadResult.totalProcessed > 0 ? ((uploadResult.duplicateCount / total) * 100).toFixed(1) : '0.0';
            const failedPct = uploadResult.totalProcessed > 0 ? ((uploadResult.failedCount / total) * 100).toFixed(1) : '0.0';

            return (
              <div className="directory-card" style={{ padding: '20px 24px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
                  <div>
                    <h4 style={{ fontSize: '0.95rem', display: 'flex', alignItems: 'center', gap: '6px', margin: 0 }}>
                      <BarChart3 size={16} color="var(--accent-primary)" /> Bulk Upload Analytics & Data Export Summary
                    </h4>
                    <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
                      Categorized breakdown of processed records against central master records with direct export options.
                    </p>
                  </div>

                  <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                    Total Rows Processed: <strong>{uploadResult.totalProcessed}</strong>
                  </div>
                </div>

                {/* 3 Analytics Metric Cards with percentage and direct download buttons */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: '16px' }}>
                  {/* SUCCESSFUL LEADS */}
                  <div style={{ padding: '16px', background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.3)', borderRadius: '10px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '0.74rem', color: '#10b981', fontWeight: 700, textTransform: 'uppercase' }}>
                          SUCCESSFUL LEADS
                        </span>
                        <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#10b981', background: 'rgba(16, 185, 129, 0.15)', padding: '2px 8px', borderRadius: '12px' }}>
                          {successPct}%
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '6px' }}>
                        <h2 style={{ color: '#10b981', margin: 0, fontSize: '1.8rem' }}>{uploadResult.successCount}</h2>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>/ {uploadResult.totalProcessed}</span>
                      </div>
                      <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', margin: '4px 0 14px 0' }}>Added with status 'New Lead'</p>
                    </div>

                    {canDownload && (
                      <button
                        className="btn-secondary"
                        disabled={uploadResult.successCount === 0}
                        onClick={() => downloadCSV(
                          'Successful_Leads.csv',
                          ['CONTACT NAME', 'CONTACT NUMBER', 'LANGUAGE', 'DISPOSITION'],
                          uploadResult.successful.map(s => [s.contactPerson, s.phone, s.language, 'New Lead'])
                        )}
                        style={{ fontSize: '0.78rem', width: '100%', justifyContent: 'center', color: uploadResult.successCount > 0 ? '#10b981' : 'inherit', borderColor: uploadResult.successCount > 0 ? 'rgba(16, 185, 129, 0.4)' : undefined }}
                      >
                        <Download size={13} /> Download ({uploadResult.successCount})
                      </button>
                    )}
                  </div>

                  {/* DUPLICATE LEADS */}
                  <div style={{ padding: '16px', background: 'rgba(245, 158, 11, 0.08)', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: '10px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '0.74rem', color: '#f59e0b', fontWeight: 700, textTransform: 'uppercase' }}>
                          DUPLICATE LEADS
                        </span>
                        <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#f59e0b', background: 'rgba(245, 158, 11, 0.15)', padding: '2px 8px', borderRadius: '12px' }}>
                          {duplicatePct}%
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '6px' }}>
                        <h2 style={{ color: '#f59e0b', margin: 0, fontSize: '1.8rem' }}>{uploadResult.duplicateCount}</h2>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>/ {uploadResult.totalProcessed}</span>
                      </div>
                      <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', margin: '4px 0 14px 0' }}>Merged/Deleted from upload</p>
                    </div>

                    {canDownload && (
                      <button
                        className="btn-secondary"
                        disabled={uploadResult.duplicateCount === 0}
                        onClick={() => downloadCSV(
                          'Duplicate_Leads.csv',
                          ['CONTACT NAME', 'CONTACT NUMBER', 'LANGUAGE', 'REASON'],
                          uploadResult.duplicates.map(d => [d.contactPerson, d.phone, d.language, d.reason])
                        )}
                        style={{ fontSize: '0.78rem', width: '100%', justifyContent: 'center', color: uploadResult.duplicateCount > 0 ? '#f59e0b' : 'inherit', borderColor: uploadResult.duplicateCount > 0 ? 'rgba(245, 158, 11, 0.4)' : undefined }}
                      >
                        <Download size={13} /> Download ({uploadResult.duplicateCount})
                      </button>
                    )}
                  </div>

                  {/* FAILED LEADS */}
                  <div style={{ padding: '16px', background: 'rgba(239, 68, 68, 0.08)', border: '1px solid rgba(239, 68, 68, 0.3)', borderRadius: '10px', display: 'flex', flexDirection: 'column', justifyContent: 'space-between' }}>
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ fontSize: '0.74rem', color: '#ef4444', fontWeight: 700, textTransform: 'uppercase' }}>
                          FAILED LEADS
                        </span>
                        <span style={{ fontSize: '0.85rem', fontWeight: 700, color: '#ef4444', background: 'rgba(239, 68, 68, 0.15)', padding: '2px 8px', borderRadius: '12px' }}>
                          {failedPct}%
                        </span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: '8px', marginTop: '6px' }}>
                        <h2 style={{ color: '#ef4444', margin: 0, fontSize: '1.8rem' }}>{uploadResult.failedCount}</h2>
                        <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>/ {uploadResult.totalProcessed}</span>
                      </div>
                      <p style={{ fontSize: '0.72rem', color: 'var(--text-muted)', margin: '4px 0 14px 0' }}>Missing required row data</p>
                    </div>

                    {canDownload && (
                      <button
                        className="btn-secondary"
                        disabled={uploadResult.failedCount === 0}
                        onClick={() => downloadCSV(
                          'Failed_Leads.csv',
                          ['ROW', 'CONTACT NAME', 'CONTACT NUMBER', 'LANGUAGE', 'FAILURE REASON'],
                          uploadResult.failed.map(f => [f.row, f.contactPerson, f.phone, f.language, f.reason])
                        )}
                        style={{ fontSize: '0.78rem', width: '100%', justifyContent: 'center', color: uploadResult.failedCount > 0 ? '#ef4444' : 'inherit', borderColor: uploadResult.failedCount > 0 ? 'rgba(239, 68, 68, 0.4)' : undefined }}
                      >
                        <Download size={13} /> Download ({uploadResult.failedCount})
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })()}

          {/* Language-Based Lead Assignment Engine (Block 1 Routing) — disabled in Lead Upload Module */}
          {false && (() => {
            const currentLangAvailableCount = unassignedCountFor(leadIndex, assignLang);
            const parsedQty = Number(assignQty);
            const isQtyEmpty = assignQty === undefined || assignQty === null || String(assignQty).trim() === '';
            const isQtyValid = !isQtyEmpty && Number.isInteger(parsedQty) && parsedQty > 0;
            const isQtyExceeded = isQtyValid && parsedQty > currentLangAvailableCount;
            const canAllocate = !allocating && currentLangAvailableCount > 0 && isQtyValid && !isQtyExceeded && Boolean(assignTargetUserId);

            return (
              <div className="directory-card" style={{ padding: '22px 24px', border: '1px solid var(--border-color)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '10px', marginBottom: '8px' }}>
                  <h4 style={{ fontSize: '0.98rem', display: 'flex', alignItems: 'center', gap: '8px', margin: 0, fontWeight: 700 }}>
                    <UserCheck size={18} color="var(--accent-primary)" /> Assign Leads by Language
                  </h4>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    <span className="badge" style={{ backgroundColor: currentLangAvailableCount > 0 ? 'rgba(59, 130, 246, 0.15)' : 'rgba(239, 68, 68, 0.12)', color: currentLangAvailableCount > 0 ? '#3b82f6' : '#ef4444', fontWeight: 700, padding: '4px 10px', fontSize: '0.78rem' }}>
                      <Tag size={12} /> {assignLang}: {currentLangAvailableCount} Unassigned Available
                    </span>
                    <span className="badge" style={{ backgroundColor: 'var(--bg-input)', color: 'var(--text-muted)', fontSize: '0.76rem', padding: '4px 8px' }}>
                      Total Queue: {leadIndex.unassignedTotal}
                    </span>
                  </div>
                </div>

                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '16px' }}>
                  Super Admin allocates uploaded leads to users. The batch size is strictly limited to the exact numeric value specified in <strong>Assign Quantity</strong> and validated against available unassigned leads.
                </p>

                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: '16px', alignItems: 'start' }}>
                  {/* Active Language Filter */}
                  <div className="form-group">
                    <label style={{ fontWeight: 600, fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between' }}>
                      <span>Filter by Language:</span>
                      <span style={{ color: currentLangAvailableCount > 0 ? '#3b82f6' : '#ef4444', fontWeight: 700 }}>
                        {currentLangAvailableCount} in Queue
                      </span>
                    </label>
                    <select 
                      value={assignLang} 
                      onChange={(e) => {
                        const newLang = e.target.value;
                        setAssignLang(newLang);
                        const newAvail = unassignedCountFor(leadIndex, newLang);
                        if (newAvail > 0) {
                          setAssignQty(String(Math.min(10, newAvail)));
                        } else {
                          setAssignQty('');
                        }
                      }}
                    >
                      {languagesList.map(lang => {
                        const count = unassignedCountFor(leadIndex, lang);
                        return (
                          <option key={lang} value={lang}>
                            {lang} ({count} unassigned)
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  {/* Assign Quantity with Real-time Validation */}
                  <div className="form-group">
                    <label style={{ fontWeight: 600, fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between' }}>
                      <span>Assign Quantity:</span>
                      <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        Max: <strong>{currentLangAvailableCount}</strong>
                      </span>
                    </label>
                    <input
                      type="number"
                      min="1"
                      max={currentLangAvailableCount || 1}
                      value={assignQty}
                      onChange={(e) => setAssignQty(e.target.value)}
                      placeholder={currentLangAvailableCount > 0 ? `1 to ${currentLangAvailableCount}` : "0 available"}
                      style={{
                        borderColor: isQtyExceeded || (isQtyEmpty && assignQty !== '') ? '#ef4444' : isQtyValid ? '#10b981' : undefined
                      }}
                    />
                    
                    {/* Live Validation Guidance */}
                    {currentLangAvailableCount === 0 && (
                      <div style={{ fontSize: '0.72rem', color: '#f59e0b', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <AlertTriangle size={12} /> No unassigned {assignLang} leads to assign right now.
                      </div>
                    )}
                    {isQtyExceeded && (
                      <div style={{ fontSize: '0.72rem', color: '#ef4444', fontWeight: 600, marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <AlertTriangle size={12} /> Only {currentLangAvailableCount} {assignLang} leads are available.
                      </div>
                    )}
                    {!isQtyValid && !isQtyEmpty && (
                      <div style={{ fontSize: '0.72rem', color: '#ef4444', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <AlertTriangle size={12} /> Must be a positive whole number &gt; 0
                      </div>
                    )}
                    {isQtyValid && !isQtyExceeded && (
                      <div style={{ fontSize: '0.72rem', color: '#10b981', marginTop: '4px', display: 'flex', alignItems: 'center', gap: '4px' }}>
                        <CheckCircle size={12} /> Strictly allocates exactly {parsedQty} {assignLang} lead(s) ({currentLangAvailableCount - parsedQty} remaining)
                      </div>
                    )}
                  </div>

                  {/* Assign To User (Block 1 Hierarchy) */}
                  <div className="form-group">
                    <label style={{ fontWeight: 600, fontSize: '0.82rem' }}>Assign To User:</label>
                    <select value={assignTargetUserId} onChange={(e) => setAssignTargetUserId(e.target.value)}>
                      {users.filter(u => u.status === 'Active').map(u => {
                        const userNewLeadsCount = newLeadCountFor(leadIndex, u);
                        return (
                          <option key={u.id} value={u.id}>
                            {u.name} ({u.role}) — {userNewLeadsCount} New Leads
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  {/* Allocation Confirmation Action */}
                  <div className="form-group">
                    <label style={{ visibility: 'hidden', fontSize: '0.82rem' }}>Action</label>
                    <button 
                      type="button" 
                      className="btn-primary" 
                      onClick={handleAssignLeads} 
                      disabled={!canAllocate}
                      style={{ 
                        width: '100%', 
                        justifyContent: 'center',
                        opacity: canAllocate ? 1 : 0.6,
                        cursor: canAllocate ? 'pointer' : 'not-allowed'
                      }}
                    >
                      {currentLangAvailableCount === 0 
                        ? 'No Leads Available' 
                        : isQtyExceeded 
                        ? 'Quantity Exceeded' 
                        : isQtyValid 
                        ? `Allocate Exactly ${parsedQty} Leads` 
                        : 'Assign Confirmed Leads'}
                    </button>
                  </div>
                </div>

                {/* Real-time Sync & Edge Case Status Banner */}
                <div style={{ marginTop: '14px', padding: '10px 14px', background: 'var(--bg-input)', borderRadius: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <CheckCircle size={14} color="#10b981" />
                    <span><strong>Real-time Sync Active:</strong> Lead allocation directly updates <code>assigned_user_id</code>, adjusts unassigned queues, and synchronizes Block 3 Reports.</span>
                  </div>
                  <div style={{ display: 'flex', gap: '12px' }}>
                    <span>Queue Remaining: <strong style={{ color: 'var(--text-main)' }}>{currentLangAvailableCount}</strong></span>
                    <span>Total Pool: <strong style={{ color: 'var(--text-main)' }}>{leadIndex.unassignedTotal}</strong></span>
                  </div>
                </div>
              </div>
            );
          })()}
        </div>
      )}

      {/* ============================================================ */}
      {/* SUB-BLOCK 3: SINGLE UPLOAD OPTION (ALL USERS ACCESS)        */}
      {/* ============================================================ */}
      {activeSubBlock === 'single' && (
        <div className="directory-card" style={{ padding: '20px 24px', maxWidth: '640px' }}>
          <h4 style={{ fontSize: '0.95rem', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '6px' }}>
            <UserPlus size={16} color="var(--accent-primary)" /> Add a Single Lead
          </h4>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginBottom: '16px' }}>
            Upload an individual lead entry. Entries are automatically checked against the central master data database and initialized with <strong>New Lead</strong> status.
          </p>

          <form onSubmit={handleSingleSubmit} className="form-grid">
            <div className="form-group" style={{ gridColumn: '1 / -1' }}>
              <label style={{ fontWeight: 600 }}>CONTACT NAME *</label>
              <input
                type="text"
                value={singleForm.contactPerson}
                onChange={(e) => setSingleForm({ ...singleForm, contactPerson: e.target.value })}
                placeholder="e.g. Ramesh Chandra"
                required
              />
            </div>

            <div className="form-group">
              <label style={{ fontWeight: 600 }}>CONTACT NUMBER *</label>
              <input
                type="text"
                value={singleForm.phone}
                onChange={(e) => setSingleForm({ ...singleForm, phone: e.target.value })}
                placeholder="e.g. +91 99887 76655"
                required
              />
            </div>

            <div className="form-group">
              <label style={{ fontWeight: 600 }}>LANGUAGE *</label>
              <select
                value={singleForm.language}
                onChange={(e) => setSingleForm({ ...singleForm, language: e.target.value })}
              >
                {languagesList.map(lang => (
                  <option key={lang} value={lang}>{lang}</option>
                ))}
              </select>
            </div>

            <div className="form-group" style={{ gridColumn: '1 / -1' }}>
              <label style={{ fontWeight: 600 }}>Assigned To</label>
              <div style={{ padding: '9px 12px', borderRadius: '8px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', color: 'var(--text-main)', fontSize: '0.86rem' }}>
                {currentUser?.name || 'You'}{currentUser?.role ? ` (${currentUser.role})` : ''} — you
              </div>
              <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '4px', display: 'block' }}>
                A lead you add here is always assigned to you.
              </span>
            </div>

            <div className="form-group" style={{ gridColumn: '1 / -1', marginTop: '10px' }}>
              <button type="submit" className="btn-primary" style={{ width: '100%', justifyContent: 'center' }}>
                Upload Single Lead (Default Status: New Lead)
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ============================================================ */}
      {/* SUB-BLOCK 4: REPORT SUB-BLOCK (SUPER ADMIN & BLOCK 2 SYNC)  */}
      {/* ============================================================ */}
      {activeSubBlock === 'report' && isSuperAdmin && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div className="directory-card" style={{ padding: '20px 24px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '12px', marginBottom: '16px' }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <h4 style={{ fontSize: '0.98rem', display: 'flex', alignItems: 'center', gap: '6px', margin: 0, fontWeight: 700 }}>
                    <BarChart3 size={18} color="var(--accent-primary)" /> Lead Reports
                  </h4>
                  <span className="badge badge-active" style={{ fontSize: '0.74rem', padding: '3px 8px' }}>
                    <CheckCircle size={11} /> Real-Time Synced
                  </span>
                </div>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '4px 0 0 0' }}>
                  Central analytics aggregating unassigned lead queues by language and real-time user-level <strong>New Lead</strong> status from lead assignment and Block 2.
                </p>
              </div>

              {canDownload && (
                <button className="btn-primary" onClick={handleDownloadPDFReport}>
                  <Download size={15} /> Download PDF Report
                </button>
              )}
            </div>

            {/* Overview Summary Badges */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
              <div style={{ padding: '14px 18px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', borderRadius: '8px' }}>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', textTransform: 'uppercase', fontWeight: 600 }}>
                  Total Unassigned Leads
                </span>
                <h2 style={{ color: '#3b82f6', margin: '6px 0 0 0', fontSize: '1.6rem' }}>{leadIndex.unassignedTotal}</h2>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Ready for Language Assignment</span>
              </div>

              <div style={{ padding: '14px 18px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', borderRadius: '8px' }}>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', textTransform: 'uppercase', fontWeight: 600 }}>
                  Total System 'New Lead' Status
                </span>
                <h2 style={{ color: 'var(--accent-primary)', margin: '6px 0 0 0', fontSize: '1.6rem' }}>
                  {leadIndex.newLeadTotal}
                </h2>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Current disposition</span>
              </div>

              <div style={{ padding: '14px 18px', background: 'var(--bg-input)', border: '1px solid var(--border-color)', borderRadius: '8px' }}>
                <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)', textTransform: 'uppercase', fontWeight: 600 }}>
                  Master Database Reference Records
                </span>
                <h2 style={{ color: '#10b981', margin: '6px 0 0 0', fontSize: '1.6rem' }}>{masterPage.all.toLocaleString()}</h2>
                <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Central duplicate prevention pool</span>
              </div>
            </div>
          </div>

          {/* PAGE / SECTION 1: SUPER ADMIN VIEW - UNASSIGNED LEADS BY LANGUAGE */}
          <div className="directory-card" style={{ padding: '20px 24px' }}>
            <h4 style={{ fontSize: '0.9rem', marginBottom: '4px', color: 'var(--text-secondary)' }}>
              Super Admin View (Page / Section 1): Unassigned Leads Language Breakdown
            </h4>
            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '14px' }}>
              Categorized breakdown of unassigned leads based on the <code>LANGUAGE</code> column from uploaded Excel sheets.
            </p>

            <div className="table-responsive">
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>Language</th>
                    <th>Unassigned Leads Count</th>
                    <th>Total Leads in Language</th>
                    <th>Share of Total Database</th>
                  </tr>
                </thead>
                <tbody>
                  {languageBreakdown.map((lb, idx) => (
                    <tr key={idx}>
                      <td style={{ fontWeight: 600 }}>{lb.language}</td>
                      <td>
                        <span className="badge" style={{ backgroundColor: lb.unassignedCount > 0 ? 'rgba(59, 130, 246, 0.15)' : 'var(--bg-input)', color: lb.unassignedCount > 0 ? '#3b82f6' : 'var(--text-muted)', fontWeight: 700 }}>
                          <Tag size={11} /> {lb.unassignedCount} Unassigned
                        </span>
                      </td>
                      <td>{lb.totalCount} Leads</td>
                      <td>
                        {leadIndex.totalLeads > 0 ? ((lb.totalCount / leadIndex.totalLeads) * 100).toFixed(1) + '%' : '0%'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* PAGE / SECTION 2: USER LEVEL VIEW - INTEGRATION WITH BLOCK 2 DISPOSITION */}
          <div className="directory-card" style={{ padding: '20px 24px' }}>
            <h4 style={{ fontSize: '0.9rem', marginBottom: '4px', color: 'var(--text-secondary)' }}>
              New Leads per User
            </h4>
            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: '14px' }}>
              Aggregated count of active leads with <strong>"New Lead"</strong> status for every user.
            </p>

            <div className="table-responsive">
              <table className="crm-table">
                <thead>
                  <tr>
                    <th>User Name</th>
                    <th>Role</th>
                    <th>"New Lead" Count</th>
                    <th>Total Assigned Leads</th>
                    <th>User Pipeline Share</th>
                  </tr>
                </thead>
                <tbody>
                  {userPerformanceList.map((uc, idx) => (
                    <tr key={idx}>
                      <td style={{ fontWeight: 600 }}>{uc.user.name}</td>
                      <td><span className="badge badge-role">{uc.user.role}</span></td>
                      <td>
                        <span className="badge" style={{ backgroundColor: 'rgba(59, 130, 246, 0.15)', color: '#3b82f6', fontWeight: 700 }}>
                          <FileText size={11} /> {uc.newLeadCount} New Leads
                        </span>
                      </td>
                      <td>{uc.totalLeadCount}</td>
                      <td>
                        {leadIndex.totalLeads > 0 ? ((uc.totalLeadCount / leadIndex.totalLeads) * 100).toFixed(1) + '%' : '0%'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

    </div>
  );
};

export default LeadUploadModule;
