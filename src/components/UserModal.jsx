import React, { useState, useRef, useMemo, useEffect } from 'react';
import { readRows, buildRecords, creationOrder, templateRows, BULK_COLUMNS, MIN_PASSWORD } from '../lib/bulkUsers';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { isBackendAuthoritative } from '../services/backendConfig';
import { CompanyAssetsField } from './CompanyAssetsField';
import { ReportingHierarchy, ReportingChain } from './ReportingHierarchy';
import { NismExamSummary, NismExamDetailsPage, EMPTY_NISM } from './NismExamDetails';
import { listNismDocs, uploadNismDoc } from '../services/userNismService';
import { 
  X, 
  UserPlus, 
  Users, 
  AlertCircle, 
  Landmark, 
  FileSpreadsheet, 
  UploadCloud, 
  Download, 
  FileText, 
  CheckCircle2, 
  Trash2, 
  Eye, 
  EyeOff, 
  AlertTriangle,
  Plus,
  Sliders,
  Edit2,
  Tag,
  Check
} from 'lucide-react';
import * as XLSX from 'xlsx';
import { styleHeaderRow, writeReport } from '../lib/reportExcel';
import { confirmAsync } from './ConfirmDialog';

// How a user is paid; must match PAY_TYPES in backend/main.py
const PAY_TYPES = ['Commission', 'Salary', 'Salary plus Incentives'];
// Education background; must match EDUCATION_LEVELS in backend/main.py
const EDUCATION_LEVELS = ['Graduate', 'Non-Graduate'];

// Numeric pay figures asked for under a Pay Type; must match PAY_DETAIL_FIELDS in backend/main.py
const PAY_DETAIL_FIELDS = {
  'Commission': [
    { key: 'commissionPercent', label: 'Commission (%)', placeholder: 'e.g. 10', step: '0.01', max: 100 },
  ],
  'Salary': [
    { key: 'fixedSalary', label: 'Fixed Salary Value (₹)', placeholder: 'e.g. 25000', step: '1' },
    { key: 'targetValue', label: 'Target Value (₹)', placeholder: 'e.g. 300000', step: '1' },
  ],
  'Salary plus Incentives': [
    { key: 'fixedSalary', label: 'Fixed Salary (₹)', placeholder: 'e.g. 25000', step: '1' },
    { key: 'targetValue', label: 'Target (₹)', placeholder: 'e.g. 300000', step: '1' },
    { key: 'incentivePercent', label: 'Incentive (%)', placeholder: 'e.g. 2.5', step: '0.01', max: 100 },
  ],
};

// Saved figures -> form strings
const payDetailsToForm = (details) => {
  const out = {};
  Object.entries(details || {}).forEach(([k, v]) => { if (v !== null && v !== undefined) out[k] = String(v); });
  return out;
};

// Form strings -> numbers for the current Pay Type only, blanks left out
const payDetailsForSave = (payType, details) => {
  const out = {};
  (PAY_DETAIL_FIELDS[payType] || []).forEach(({ key }) => {
    const raw = String(details?.[key] ?? '').trim();
    if (raw !== '') out[key] = Number(raw);
  });
  return out;
};

export const UserModal = ({ isOpen, onClose, userToEdit = null }) => {
  const { 
    users, 
    customRoles, 
    documentTypes = [], 
    userCustomFields = [], 
    addUserCustomField, 
    updateUserCustomField, 
    deleteUserCustomField, 
    simulatedRole,
    currentUser,
    branches = [],
    companyAssets = [],
    addUser, 
    updateUser,
    changeUserPassword,
    downloadUserDocument
  } = useCRM();
  const { showToast } = useToast();

  const isSuperAdmin = simulatedRole === 'Super Admin' || currentUser?.role === 'Super Admin';

  const [mode, setMode] = useState('single');
  const [formData, setFormData] = useState({
    name: userToEdit ? userToEdit.name : '',
    mobile: userToEdit ? userToEdit.mobile : '',
    password: '',
    role: userToEdit ? userToEdit.role : 'Executive',
    email: userToEdit ? userToEdit.email : '',
    reportingTo: userToEdit ? userToEdit.reportingTo : '',
    employeeId: userToEdit ? userToEdit.employeeId : '',
    officeNumber: userToEdit ? (userToEdit.officeNumber || '') : '',
    officialEmail: userToEdit ? (userToEdit.officialEmail || '') : '',
    dateOfBirth: userToEdit ? (userToEdit.dateOfBirth || '') : '',
    dateOfJoining: userToEdit ? (userToEdit.dateOfJoining || '') : '',
    aadhaarNumber: userToEdit ? (userToEdit.aadhaarNumber || '') : '',
    panNumber: userToEdit ? (userToEdit.panNumber || '') : '',
    uanNumber: userToEdit ? (userToEdit.uanNumber || '') : '',
    currentAddress: userToEdit ? (userToEdit.currentAddress || '') : '',
    correspondenceAddress: userToEdit ? (userToEdit.correspondenceAddress || '') : '',
    bankAccountNumber: userToEdit ? (userToEdit.bankAccountNumber || '') : '',
    ifscCode: userToEdit ? (userToEdit.ifscCode || '') : '',
    bankNameAndBranch: userToEdit ? (userToEdit.bankNameAndBranch || '') : '',
    familyReferenceNumber: userToEdit ? (userToEdit.familyReferenceNumber || '') : '',
    referredBy: userToEdit ? (userToEdit.referredBy || '') : '',
    branchId: userToEdit ? (userToEdit.branchId || '') : '',
    payType: userToEdit ? (userToEdit.payType || '') : '',
    education: userToEdit ? (userToEdit.education || '') : '',
    nism: { ...EMPTY_NISM, ...(userToEdit?.nism || {}) },
    payDetails: userToEdit ? payDetailsToForm(userToEdit.payDetails) : {},
    companyAssets: userToEdit && Array.isArray(userToEdit.companyAssets) ? userToEdit.companyAssets : [],
    companyAssetDeviceIds: userToEdit?.companyAssetDeviceIds && typeof userToEdit.companyAssetDeviceIds === 'object' ? { ...userToEdit.companyAssetDeviceIds } : {}
  });

  // NISM Exam Details: its own page inside this modal; files chosen for a new user wait until it is created
  const [nismPageOpen, setNismPageOpen] = useState(false);
  const [pendingNismFiles, setPendingNismFiles] = useState([]);
  const [nismDocCount, setNismDocCount] = useState(0);
  const handleNismChange = (key, value) => setFormData(prev => ({ ...prev, nism: { ...(prev.nism || EMPTY_NISM), [key]: value } }));

  // Attached Documents State (Direct upload on user creation/edit)
  const [attachedDocs, setAttachedDocs] = useState([]);
  const [selectedDocTypeId, setSelectedDocTypeId] = useState('');
  const [docFileToUpload, setDocFileToUpload] = useState(null);
  const [isAttachingDoc, setIsAttachingDoc] = useState(false);
  const docFileInputRef = useRef(null);

  // Custom Profile Fields State (Up to 20 fields with 2 sub-fields each)
  const [customFieldValues, setCustomFieldValues] = useState({});
  const [isAddingCustomField, setIsAddingCustomField] = useState(false);
  const [newFieldForm, setNewFieldForm] = useState({
    fieldName: '',
    subField1Name: '',
    subField2Name: ''
  });
  const [editingFieldId, setEditingFieldId] = useState(null);
  const [editFieldForm, setEditFieldForm] = useState({
    fieldName: '',
    subField1Name: '',
    subField2Name: ''
  });

  // Bulk Upload State
  const [bulkText, setBulkText] = useState('');
  const [uploadedFileName, setUploadedFileName] = useState('');
  const [uploadedFileSize, setUploadedFileSize] = useState('');
  const [fileError, setFileError] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  // Branch for every uploaded row; a "Branch" column in the sheet overrides it per row
  const [bulkBranchId, setBulkBranchId] = useState('');
  const [bulkPassword, setBulkPassword] = useState('');
  const [bulkFailures, setBulkFailures] = useState([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const fileInputRef = useRef(null);

  useEffect(() => {
    if (isOpen) {
      if (userToEdit) {
        setFormData({
          name: userToEdit.name || '',
          mobile: userToEdit.mobile || '',
          password: '',
          role: userToEdit.role || 'Executive',
          email: userToEdit.email || '',
          reportingTo: userToEdit.reportingTo || '',
          employeeId: userToEdit.employeeId || '',
          officeNumber: userToEdit.officeNumber || '',
          officialEmail: userToEdit.officialEmail || '',
          dateOfBirth: userToEdit.dateOfBirth || '',
          dateOfJoining: userToEdit.dateOfJoining || '',
          aadhaarNumber: userToEdit.aadhaarNumber || '',
          panNumber: userToEdit.panNumber || '',
          uanNumber: userToEdit.uanNumber || '',
          currentAddress: userToEdit.currentAddress || '',
          correspondenceAddress: userToEdit.correspondenceAddress || '',
          bankAccountNumber: userToEdit.bankAccountNumber || '',
          ifscCode: userToEdit.ifscCode || '',
          bankNameAndBranch: userToEdit.bankNameAndBranch || '',
          familyReferenceNumber: userToEdit.familyReferenceNumber || '',
          referredBy: userToEdit.referredBy || '',
          branchId: userToEdit.branchId || '',
          payType: userToEdit.payType || '',
          education: userToEdit.education || '',
          nism: { ...EMPTY_NISM, ...(userToEdit.nism || {}) },
          payDetails: payDetailsToForm(userToEdit.payDetails),
          companyAssets: Array.isArray(userToEdit.companyAssets) ? userToEdit.companyAssets : [],
          companyAssetDeviceIds: userToEdit.companyAssetDeviceIds && typeof userToEdit.companyAssetDeviceIds === 'object' ? { ...userToEdit.companyAssetDeviceIds } : {}
        });
        setAttachedDocs(userToEdit.documents ? [...userToEdit.documents] : []);
        setCustomFieldValues(userToEdit.customFieldValues ? { ...userToEdit.customFieldValues } : {});
      } else {
        setFormData({
          name: '',
          mobile: '',
          password: '',
          role: 'Executive',
          email: '',
          reportingTo: '',
          employeeId: '',
          officeNumber: '',
          officialEmail: '',
          dateOfBirth: '',
          dateOfJoining: '',
          aadhaarNumber: '',
          panNumber: '',
          uanNumber: '',
          currentAddress: '',
          correspondenceAddress: '',
          bankAccountNumber: '',
          ifscCode: '',
          bankNameAndBranch: '',
          familyReferenceNumber: '',
          referredBy: '',
          branchId: '',
          payType: '',
          education: '',
          nism: { ...EMPTY_NISM },
          payDetails: {},
          companyAssets: [],
          companyAssetDeviceIds: {}
        });
        setAttachedDocs([]);
        setCustomFieldValues({});
        setBulkText('');
        setUploadedFileName('');
        setUploadedFileSize('');
        setFileError('');
        setShowPreview(false);
        setBulkBranchId('');
        setBulkPassword('');
        setBulkFailures([]);
      }
      setIsAddingCustomField(false);
      setEditingFieldId(null);
      setNewFieldForm({ fieldName: '', subField1Name: '', subField2Name: '' });
      setSelectedDocTypeId(documentTypes[0]?.id || '');
      setNismPageOpen(false);
      setPendingNismFiles([]);
      setNismDocCount(0);
      if (userToEdit?.id && isBackendAuthoritative()) {
        listNismDocs(userToEdit.id).then(r => setNismDocCount((r.documents || []).length)).catch(() => {});
      }
      setDocFileToUpload(null);
      if (docFileInputRef.current) docFileInputRef.current.value = '';
    }
  }, [isOpen, userToEdit, documentTypes]);

  useEffect(() => {
    if (documentTypes.length > 0 && !selectedDocTypeId) {
      setSelectedDocTypeId(documentTypes[0].id);
    }
  }, [documentTypes, selectedDocTypeId]);

  const handleAttachDocument = (e) => {
    if (e) e.preventDefault();
    if (!docFileToUpload) {
      showToast('Please select a document file to attach.', 'warning');
      return;
    }
    const docType = documentTypes.find(dt => dt.id === selectedDocTypeId) || { name: 'Document', id: selectedDocTypeId };
    setIsAttachingDoc(true);

    const reader = new FileReader();
    reader.onload = (event) => {
      const fileData = event.target.result;
      const sizeStr = (docFileToUpload.size / 1024).toFixed(0) + ' KB';
      const newDoc = {
        id: 'doc-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
        documentTypeId: docType.id || selectedDocTypeId || 'doc-custom',
        documentName: docType.name || 'Document',
        fileName: docFileToUpload.name,
        fileType: docFileToUpload.type,
        fileSize: sizeStr,
        fileData: fileData,
        uploadedAt: new Date().toISOString().slice(0, 16).replace('T', ' ')
      };

      setAttachedDocs(prev => {
        const existingIdx = prev.findIndex(d => d.documentTypeId === newDoc.documentTypeId);
        if (existingIdx >= 0) {
          const updated = [...prev];
          updated[existingIdx] = newDoc;
          return updated;
        }
        return [...prev, newDoc];
      });

      setDocFileToUpload(null);
      if (docFileInputRef.current) docFileInputRef.current.value = '';
      setIsAttachingDoc(false);
      showToast(`Document '${docType.name}' attached.`, 'success');
    };
    reader.onerror = () => {
      setIsAttachingDoc(false);
      showToast('Failed to read document file.', 'error');
    };
    reader.readAsDataURL(docFileToUpload);
  };

  const handleRemoveAttachedDoc = (docId) => {
    setAttachedDocs(prev => prev.filter(d => d.id !== docId));
    showToast('Attached document removed.', 'info');
  };

  const handleCustomFieldValueChange = (fieldId, subKey, value) => {
    setCustomFieldValues(prev => ({
      ...prev,
      [fieldId]: {
        ...(prev[fieldId] || {}),
        [subKey]: value
      }
    }));
  };

  const handleCreateCustomField = async (e) => {
    if (e) e.preventDefault();
    if (!newFieldForm.fieldName.trim()) {
      showToast('Please provide a Custom Field Name.', 'warning');
      return;
    }
    if (!newFieldForm.subField1Name.trim() || !newFieldForm.subField2Name.trim()) {
      showToast('Please provide custom names for both Sub-Field 1 and Sub-Field 2.', 'warning');
      return;
    }
    if (userCustomFields.length >= 20) {
      showToast('Maximum limit of 20 custom fields reached. Remove an existing field to add a new one.', 'warning');
      return;
    }

    const res = await addUserCustomField(newFieldForm);
    if (res?.success) {
      showToast(`Custom field '${newFieldForm.fieldName.trim()}' created! (Total: ${userCustomFields.length + 1}/20)`, 'success');
      setNewFieldForm({ fieldName: '', subField1Name: '', subField2Name: '' });
      setIsAddingCustomField(false);
    } else {
      showToast(res?.message || 'Failed to create custom field', 'error');
    }
  };

  const handleStartEditField = (field) => {
    setEditingFieldId(field.id);
    setEditFieldForm({
      fieldName: field.fieldName,
      subField1Name: field.subField1Name,
      subField2Name: field.subField2Name
    });
  };

  const handleCancelEditField = () => {
    setEditingFieldId(null);
    setEditFieldForm({ fieldName: '', subField1Name: '', subField2Name: '' });
  };

  const handleSaveEditField = async (fieldId) => {
    if (!editFieldForm.fieldName.trim() || !editFieldForm.subField1Name.trim() || !editFieldForm.subField2Name.trim()) {
      showToast('Field Name and both Sub-Field names are required.', 'warning');
      return;
    }

    const res = await updateUserCustomField(fieldId, editFieldForm);
    if (res?.success) {
      showToast('Custom field names updated successfully.', 'success');
      setEditingFieldId(null);
    } else {
      showToast(res?.message || 'Failed to update custom field', 'error');
    }
  };

  const handleDeleteCustomField = async (fieldId, fieldName) => {
    if (await confirmAsync(`Are you sure you want to delete custom field '${fieldName}'?`, { danger: true, confirmLabel: 'Delete' })) {
      await deleteUserCustomField(fieldId);
      showToast(`Custom field '${fieldName}' deleted.`, 'info');
      setCustomFieldValues(prev => {
        const copy = { ...prev };
        delete copy[fieldId];
        return copy;
      });
    }
  };

  const managementUsers = useMemo(() => {
    return users.filter(u => 
      ['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Team Lead'].includes(u.role) &&
      (!userToEdit || u.id !== userToEdit.id)
    );
  }, [users, userToEdit]);

  const dedicatedManagers = useMemo(() => {
    return users.filter(u => 
      u.role === 'Manager' &&
      (!userToEdit || u.id !== userToEdit.id)
    );
  }, [users, userToEdit]);

  const seniorLeadership = useMemo(() => {
    return users.filter(u => 
      ['Admin', 'Super Admin'].includes(u.role) &&
      (!userToEdit || u.id !== userToEdit.id)
    );
  }, [users, userToEdit]);

  const handleChange = (e) => {
    const { name, value } = e.target;
    if (name === 'role') {
      setFormData(prev => ({
        ...prev,
        role: value,
        reportingTo: ''
      }));
      return;
    }
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const branchName = (id) => (id && branches.find(b => b.id === id)?.name) || '';

  // Every row is checked with the Add User form's rules (lib/bulkUsers.js); nothing is sent while a row has errors
  const bulkRoles = useMemo(() => ['Executive', 'Team Leader', 'Manager', 'Admin', 'Super Admin', ...(customRoles || []).map(cr => cr.roleName)], [customRoles]);
  const bulkParse = useMemo(() => readRows(bulkText), [bulkText]);
  const parsedRecords = useMemo(
    () => buildRecords(bulkParse.rows, { users, branches, roles: bulkRoles, assets: companyAssets, defaults: { branchId: bulkBranchId, password: bulkPassword } }),
    [bulkParse, users, branches, bulkRoles, bulkBranchId, bulkPassword, companyAssets]
  );
  const invalidRecords = useMemo(() => parsedRecords.filter(r => r.errors.length), [parsedRecords]);
  const hasDetectedHeader = bulkParse.hasHeader;

  // Read Excel (.xlsx, .xls) or CSV file and convert to CSV formatted text
  const handleFileUpload = (file) => {
    if (!file) return;
    setFileError('');

    const validExtensions = ['.xlsx', '.xls', '.csv'];
    const fileName = file.name.toLowerCase();
    const isValid = validExtensions.some(ext => fileName.endsWith(ext));

    if (!isValid) {
      setFileError('Invalid file format. Please upload an Excel (.xlsx, .xls) or CSV (.csv) file.');
      showToast('Please select a valid Excel or CSV file.', 'warning');
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        const data = new Uint8Array(e.target.result);
        const workbook = XLSX.read(data, { type: 'array', cellDates: true, dateNF: 'yyyy-mm-dd' });
        const sheetName = workbook.SheetNames[0];
        if (!sheetName) {
          setFileError('The uploaded workbook contains no readable sheets.');
          return;
        }
        const worksheet = workbook.Sheets[sheetName];
        
        // Convert sheet directly to CSV format text
        const csvContent = XLSX.utils.sheet_to_csv(worksheet, { blankrows: false, dateNF: 'yyyy-mm-dd' });
        
        if (!csvContent || !csvContent.trim()) {
          setFileError('The uploaded sheet contains no data.');
          showToast('Uploaded spreadsheet is empty.', 'warning');
          return;
        }

        const trimmedCsv = csvContent.trim();
        setBulkText(trimmedCsv);
        setUploadedFileName(file.name);
        setUploadedFileSize((file.size / 1024).toFixed(1) + ' KB');

        const lines = trimmedCsv.split(/\r?\n/).filter(l => l.trim().length > 0);
        showToast(`Successfully read ${lines.length} lines from "${file.name}" into CSV format.`, 'success');
      } catch (err) {
        console.error('Error reading Excel file:', err);
        setFileError('Failed to parse Excel file. Please ensure it is a valid spreadsheet.');
        showToast('Error reading Excel file.', 'error');
      }
    };
    reader.onerror = () => {
      setFileError('Failed to read the file.');
      showToast('File read error.', 'error');
    };
    reader.readAsArrayBuffer(file);
  };

  const handleFileInputChange = (e) => {
    if (e.target.files && e.target.files[0]) {
      handleFileUpload(e.target.files[0]);
    }
  };

  const handleClearUploadedFile = () => {
    setUploadedFileName('');
    setUploadedFileSize('');
    setBulkText('');
    setFileError('');
    setShowPreview(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  // Generate & download Excel Template (.xlsx)
  const handleDownloadTemplate = () => {
    try {
      const ws = XLSX.utils.json_to_sheet(templateRows(), { header: BULK_COLUMNS.map(c => c.header) });
      ws['!cols'] = BULK_COLUMNS.map(c => ({ wch: Math.max(14, c.header.length + 4) }));
      const wb = XLSX.utils.book_new();
      styleHeaderRow(ws);
      XLSX.utils.book_append_sheet(wb, ws, 'Bulk_Users_Template');
      writeReport(wb, 'Bulk_Users_Upload_Template.xlsx');
      showToast('Excel template downloaded successfully.', 'info');
    } catch (err) {
      console.error('Template download error:', err);
      showToast('Failed to download template.', 'error');
    }
  };

  // Populate sample CSV data
  const handleLoadSampleCSV = () => {
    const header = BULK_COLUMNS.map(c => c.header);
    const quote = (v) => (/[",]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const sample = [header.join(', '), ...templateRows().map(r => header.map(h => quote(r[h] ?? '')).join(', '))].join('\n');
    setBulkText(sample);
    setUploadedFileName('sample_bulk_users.csv');
    setUploadedFileSize('0.4 KB');
    setFileError('');
    showToast('Sample user records loaded into CSV format.', 'info');
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (mode === 'single') {
      if (!formData.name || !formData.mobile) {
        showToast('Please provide User Name and Contact Number.', 'warning');
        return;
      }

      if (formData.role === 'Executive' && !formData.reportingTo) {
        showToast('Executive assignment rule: Please select a Reporting Team Leader or Manager.', 'warning');
        return;
      }

      if (['Team Leader', 'Team Lead'].includes(formData.role) && !formData.reportingTo) {
        showToast('Team Leader assignment rule: Please select a Reporting Manager.', 'warning');
        return;
      }

      const badFigure = (PAY_DETAIL_FIELDS[formData.payType] || []).find(({ key, max }) => {
        const raw = String(formData.payDetails?.[key] ?? '').trim();
        if (raw === '') return false;
        const n = Number(raw);
        return !Number.isFinite(n) || n < 0 || (max !== undefined && n > max);
      });
      if (badFigure) {
        showToast(`${badFigure.label} must be ${badFigure.max !== undefined ? `between 0 and ${badFigure.max}` : '0 or more'}.`, 'warning');
        return;
      }
      const payDetails = payDetailsForSave(formData.payType, formData.payDetails);

      if (userToEdit) {
        const { password: newPassword, ...profileFields } = formData;
        try {
          await updateUser(userToEdit.id, {
            ...profileFields,
            payDetails,
            documents: attachedDocs,
            customFieldValues
          });
          // The profile update ignores passwords; a new one typed here goes through the password endpoint.
          if (newPassword) await changeUserPassword(userToEdit.id, newPassword);
        } catch (err) {
          showToast(err.message || 'Failed to update user.', 'error');
          return;
        }
        showToast(`User '${formData.name}' details${newPassword ? ' and password' : ''} updated.`, 'success');
      } else {
        const cleanName = (formData.name || 'User').trim();
        const autoEmail = formData.email && formData.email.trim() 
          ? formData.email.trim() 
          : `${cleanName.toLowerCase().replace(/[^a-z0-9]/g, '')}@company.com`;
        const autoPass = formData.password || (isBackendAuthoritative() ? '' : '123456');
        
        let created;
        try {
          created = await addUser({
            ...formData,
            payDetails,
            name: cleanName,
            email: autoEmail,
            password: autoPass,
            documents: attachedDocs,
            customFieldValues
          });
        } catch (err) {
          showToast(err.message || 'Failed to create user.', 'error');
          return;
        }
        // NISM documents chosen before the user existed go up now that it has an id
        if (pendingNismFiles.length) {
          if (!created?.id) {
            showToast('User created, but the NISM documents could not be uploaded: no user ID came back. Open Edit User to add them.', 'warning');
          } else {
            const failed = [];
            for (const p of pendingNismFiles) {
              try { await uploadNismDoc(created.id, p.file); } catch (err) { failed.push(`${p.file.name} (${err.message})`); }
            }
            if (failed.length) showToast(`User created, but these NISM documents did not upload: ${failed.join('; ')}. Open Edit User to retry.`, 'warning');
          }
        }
        showToast(`User '${cleanName}' created successfully. Login with Name (${cleanName}), Email (${autoEmail}), or Mobile!`, 'success');
      }
    } else {
      if (parsedRecords.length === 0) {
        showToast('Please upload an Excel file or provide valid user records in CSV format.', 'warning');
        return;
      }
      if (invalidRecords.length > 0) {
        const r = invalidRecords[0];
        showToast(`${invalidRecords.length} row${invalidRecords.length === 1 ? '' : 's'} need fixing before import. Row ${r.line}: ${r.errors[0]}.`, 'warning');
        setShowPreview(true);
        return;
      }

      // One at a time, bosses first: each user is created exactly as the Add User form creates one
      setBulkBusy(true);
      const failures = [];
      let created = 0;
      for (const rec of creationOrder(parsedRecords)) {
        try {
          await addUser(rec.user);
          created += 1;
        } catch (err) {
          failures.push({ line: rec.line, name: rec.user.name, error: err.message || 'server error' });
        }
      }
      setBulkBusy(false);
      if (failures.length > 0) {
        setBulkFailures(failures);
        // Keep only the rows that did not go in, so they can be corrected and imported again
        const failedLines = new Set(failures.map(f => f.line));
        const lines = bulkText.split(/\r?\n/).filter(l => l.trim());
        const keep = lines.filter((l, i) => (bulkParse.hasHeader && i === 0) || failedLines.has(i + 1));
        setBulkText(keep.join('\n'));
        setShowPreview(true);
        showToast(`${created} of ${parsedRecords.length} users created. ${failures.length} not created: row ${failures[0].line} (${failures[0].name}): ${failures[0].error}`, created ? 'warning' : 'error');
        return;
      }
      showToast(`Successfully created ${created} users, each set up like a single Add User.`, 'success');
      setBulkText('');
      setBulkFailures([]);
      setUploadedFileName('');
      setUploadedFileSize('');
      setShowPreview(false);
    }

    onClose();
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay">
      <div 
        className="modal-content" 
        style={{ 
          maxWidth: mode === 'bulk' ? '740px' : '640px', 
          maxHeight: '92vh', 
          display: 'flex', 
          flexDirection: 'column',
          transition: 'max-width 0.25s ease'
        }}
      >
        <div className="modal-header">
          <h3>{userToEdit ? 'Edit User Details' : (mode === 'single' ? 'Add User' : 'Bulk User Import')}</h3>
          <button className="modal-close-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {!userToEdit && (
          <div style={{ padding: '10px 20px', background: 'var(--bg-table-head)', borderBottom: '1px solid var(--border-color)', display: 'flex', gap: '10px', flexShrink: 0 }}>
            <button
              type="button"
              className={`btn-secondary ${mode === 'single' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center', borderColor: mode === 'single' ? 'var(--accent-primary)' : 'var(--border-color)' }}
              onClick={() => setMode('single')}
            >
              <UserPlus size={15} /> Single User Creation
            </button>
            <button
              type="button"
              className={`btn-secondary ${mode === 'bulk' ? 'active' : ''}`}
              style={{ flex: 1, justifyContent: 'center', borderColor: mode === 'bulk' ? 'var(--accent-primary)' : 'var(--border-color)' }}
              onClick={() => setMode('bulk')}
            >
              <Users size={15} /> Add Bulk Users
            </button>
          </div>
        )}

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, overflow: 'hidden' }}>
          <div className="modal-body" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '20px 24px' }}>
            {mode === 'single' && nismPageOpen ? (
              <NismExamDetailsPage
                userName={formData.name}
                details={formData.nism}
                onChange={handleNismChange}
                userId={userToEdit?.id && isBackendAuthoritative() ? userToEdit.id : null}
                pendingFiles={pendingNismFiles}
                setPendingFiles={setPendingNismFiles}
                onDocCount={setNismDocCount}
                onBack={() => setNismPageOpen(false)}
              />
            ) : mode === 'single' ? (
              <div className="form-grid">
                <div className="form-group">
                  <label>User Name *</label>
                  <input
                    type="text"
                    name="name"
                    value={formData.name}
                    onChange={handleChange}
                    placeholder="e.g. ABHINAYA M"
                    autoComplete="off"
                    required
                  />
                </div>

                <div className="form-group">
                  <label>Contact Number *</label>
                  <input
                    type="text"
                    name="mobile"
                    value={formData.mobile}
                    onChange={handleChange}
                    placeholder="e.g. 7331113490"
                    autoComplete="off"
                    required
                  />
                </div>

                <div className="form-group">
                  <label>Password {!userToEdit && '*'}</label>
                  <input
                    type="password"
                    name="password"
                    value={formData.password}
                    onChange={handleChange}
                    placeholder={userToEdit ? 'Leave blank to keep unchanged' : '••••••••'}
                    autoComplete="new-password"
                    required={!userToEdit}
                  />
                </div>

                <div className="form-group">
                  <label>Role * (Role Master)</label>
                  <select name="role" value={formData.role} onChange={handleChange} required>
                    <option value="Executive">Executive</option>
                    <option value="Team Leader">Team Leader</option>
                    <option value="Manager">Manager</option>
                    <option value="Admin">Admin</option>
                    <option value="Super Admin">Super Admin</option>
                    {customRoles.map(cr => (
                      <option key={cr.id} value={cr.roleName}>{cr.roleName} (Custom)</option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label>Email ID</label>
                  <input
                    type="email"
                    name="email"
                    value={formData.email}
                    onChange={handleChange}
                    placeholder="anithaani4336@gmail.com"
                  />
                </div>

                <div className="form-group">
                  <label>Employee ID</label>
                  <input
                    type="text"
                    name="employeeId"
                    value={formData.employeeId}
                    onChange={handleChange}
                    placeholder="e.g. EMP-105"
                  />
                </div>

                <div className="form-group">
                  <label>Office Number</label>
                  <input
                    type="text"
                    name="officeNumber"
                    value={formData.officeNumber}
                    onChange={handleChange}
                    placeholder="e.g. 080 4123 4567"
                  />
                </div>

                <div className="form-group">
                  <label>Official Email ID</label>
                  <input
                    type="email"
                    name="officialEmail"
                    value={formData.officialEmail}
                    onChange={handleChange}
                    placeholder="e.g. name@unitetech.trade"
                  />
                </div>

                <div className="form-group">
                  <label>Date of Birth</label>
                  <input type="date" name="dateOfBirth" value={formData.dateOfBirth} onChange={handleChange} max={new Date().toISOString().slice(0, 10)} />
                </div>

                <div className="form-group">
                  <label>Date of Joining</label>
                  <input type="date" name="dateOfJoining" value={formData.dateOfJoining} onChange={handleChange} />
                </div>

                <div className="form-group">
                  <label>Aadhaar Number</label>
                  <input
                    type="text"
                    name="aadhaarNumber"
                    value={formData.aadhaarNumber}
                    onChange={e => setFormData(prev => ({ ...prev, aadhaarNumber: e.target.value.replace(/[^0-9 ]/g, '').slice(0, 14) }))}
                    placeholder="e.g. 1234 5678 9012"
                    inputMode="numeric"
                  />
                </div>

                <div className="form-group">
                  <label>PAN Number</label>
                  <input
                    type="text"
                    name="panNumber"
                    value={formData.panNumber}
                    onChange={e => setFormData(prev => ({ ...prev, panNumber: e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10) }))}
                    placeholder="e.g. ABCDE1234F"
                    maxLength={10}
                  />
                </div>

                <div className="form-group">
                  <label>UAN Number</label>
                  <input
                    type="text"
                    name="uanNumber"
                    value={formData.uanNumber}
                    onChange={e => setFormData(prev => ({ ...prev, uanNumber: e.target.value.replace(/\D/g, '').slice(0, 12) }))}
                    placeholder="12-digit UAN (printed on payslips)"
                    inputMode="numeric"
                    maxLength={12}
                  />
                </div>

                <div className="form-group" style={{ gridColumn: '1 / -1' }}>
                  <label>Current Residential Address</label>
                  <textarea
                    name="currentAddress"
                    value={formData.currentAddress}
                    onChange={handleChange}
                    rows={2}
                    maxLength={500}
                    placeholder="House no., street, area, city, state, PIN"
                  />
                </div>

                <div className="form-group" style={{ gridColumn: '1 / -1' }}>
                  <label style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                    <span>Correspondence Address <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>(optional)</span></span>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      style={{ padding: '2px 8px', fontSize: '0.72rem' }}
                      onClick={() => setFormData(prev => ({ ...prev, correspondenceAddress: prev.currentAddress }))}
                      disabled={!formData.currentAddress}
                    >
                      Same as current
                    </button>
                  </label>
                  <textarea
                    name="correspondenceAddress"
                    value={formData.correspondenceAddress}
                    onChange={handleChange}
                    rows={2}
                    maxLength={500}
                    placeholder="Leave blank if same as current address"
                  />
                </div>

                <div className="form-group">
                  <label>Education</label>
                  <select name="education" value={formData.education} onChange={handleChange}>
                    <option value="">-- Select education --</option>
                    {EDUCATION_LEVELS.map(e => (
                      <option key={e} value={e}>{e}</option>
                    ))}
                  </select>
                </div>

                <div className="form-group">
                  <label>Branch</label>
                  <select name="branchId" value={formData.branchId} onChange={handleChange}>
                    <option value="">{branches.length ? '-- No branch --' : '-- No branches set up yet --'}</option>
                    {branches.map(b => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                    {formData.branchId && !branches.some(b => b.id === formData.branchId) && (
                      <option value={formData.branchId}>(deleted branch)</option>
                    )}
                  </select>
                </div>

                <div className="form-group">
                  <label>Pay Type</label>
                  <select name="payType" value={formData.payType} onChange={handleChange}>
                    <option value="">-- Select pay type --</option>
                    {PAY_TYPES.map(t => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                  </select>
                </div>

                {(PAY_DETAIL_FIELDS[formData.payType] || []).map(({ key, label, placeholder, step, max }) => (
                  <div className="form-group" key={key}>
                    <label>{label}</label>
                    <input
                      type="number"
                      inputMode="decimal"
                      min="0"
                      max={max}
                      step={step}
                      value={formData.payDetails?.[key] ?? ''}
                      onChange={e => {
                        const value = e.target.value;
                        setFormData(prev => ({ ...prev, payDetails: { ...prev.payDetails, [key]: value } }));
                      }}
                      onWheel={e => e.currentTarget.blur()}
                      placeholder={placeholder}
                    />
                  </div>
                ))}

                <CompanyAssetsField
                  value={formData.companyAssets}
                  onChange={ids => setFormData(prev => ({ ...prev, companyAssets: ids }))}
                  deviceIds={formData.companyAssetDeviceIds}
                  onDeviceIdsChange={map => setFormData(prev => ({ ...prev, companyAssetDeviceIds: map }))}
                />

                {formData.role === 'Executive' && (
                  <div className="form-group" style={{ gridColumn: '1 / -1', background: 'var(--accent-soft)', padding: '12px 14px', borderRadius: 'var(--radius-md)', border: '1px solid var(--accent-border)' }}>
                    <label style={{ color: 'var(--accent-primary)', display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                      <AlertCircle size={15} /> Executive Team Assignment:
                    </label>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                      Selecting Executive role requires selecting a Team Leader or Manager.
                    </div>
                    <select
                      name="reportingTo"
                      value={formData.reportingTo}
                      onChange={handleChange}
                      style={{ background: 'var(--bg-card)' }}
                      required
                    >
                      <option value="">-- Select Reporting Team Leader or Manager --</option>
                      {managementUsers.map(m => (
                        <option key={m.id} value={m.name}>{m.name} ({m.role}){m.reportingTo ? ` → reports to ${m.reportingTo}` : ''}</option>
                      ))}
                    </select>
                    <ReportingChain users={users} supervisorName={formData.reportingTo} newUserLabel={formData.name || 'This executive'} />
                    <ReportingHierarchy
                      users={users}
                      selectedName={formData.reportingTo}
                      onSelect={name => setFormData(prev => ({ ...prev, reportingTo: name }))}
                      selectableRoles={['Super Admin', 'Admin', 'Manager', 'Team Leader', 'Team Lead']}
                      excludeId={userToEdit?.id}
                    />
                  </div>
                )}

                {['Team Leader', 'Team Lead'].includes(formData.role) && (
                  <div className="form-group" style={{ gridColumn: '1 / -1', background: 'var(--accent-soft)', padding: '12px 14px', borderRadius: 'var(--radius-md)', border: '1px solid var(--accent-border)' }}>
                    <label style={{ color: 'var(--accent-primary)', display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                      <AlertCircle size={15} /> Team Leader Assignment to Manager:
                    </label>
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                      Selecting Team Leader role requires selecting a Reporting Manager.
                    </div>
                    <select
                      name="reportingTo"
                      value={formData.reportingTo}
                      onChange={handleChange}
                      style={{ background: 'var(--bg-card)' }}
                      required
                    >
                      <option value="">-- Select Reporting Manager --</option>
                      {dedicatedManagers.length > 0 && (
                        <optgroup label="Managers">
                          {dedicatedManagers.map(m => (
                            <option key={m.id} value={m.name}>
                              {m.name} ({m.role}{m.employeeId ? ` - ${m.employeeId}` : ''})
                            </option>
                          ))}
                        </optgroup>
                      )}
                      {seniorLeadership.length > 0 && (
                        <optgroup label="Senior Leadership / Admins">
                          {seniorLeadership.map(m => (
                            <option key={m.id} value={m.name}>
                              {m.name} ({m.role}{m.employeeId ? ` - ${m.employeeId}` : ''})
                            </option>
                          ))}
                        </optgroup>
                      )}
                    </select>
                    <ReportingChain users={users} supervisorName={formData.reportingTo} newUserLabel={formData.name || 'This Team Leader'} />
                    <ReportingHierarchy
                      users={users}
                      selectedName={formData.reportingTo}
                      onSelect={name => setFormData(prev => ({ ...prev, reportingTo: name }))}
                      selectableRoles={['Super Admin', 'Admin', 'Manager']}
                      excludeId={userToEdit?.id}
                    />
                  </div>
                )}

                {['Manager', 'Admin'].includes(formData.role) && (() => {
                  // Managers report to an Admin / Super Admin; Admins to the Super Admin (optional)
                  const bossRoles = formData.role === 'Manager' ? ['Super Admin', 'Admin'] : ['Super Admin'];
                  const bosses = seniorLeadership.filter(u => bossRoles.includes(u.role));
                  return (
                    <div className="form-group" style={{ gridColumn: '1 / -1', background: 'var(--accent-soft)', padding: '12px 14px', borderRadius: 'var(--radius-md)', border: '1px solid var(--accent-border)' }}>
                      <label style={{ color: 'var(--accent-primary)', display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                        <AlertCircle size={15} /> {formData.role} Reports To (optional):
                      </label>
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: '6px' }}>
                        {formData.role === 'Manager' ? 'Pick the Admin or Super Admin this Manager reports to.' : 'Pick the Super Admin this Admin reports to.'}
                      </div>
                      <select name="reportingTo" value={formData.reportingTo} onChange={handleChange} style={{ background: 'var(--bg-card)' }}>
                        <option value="">-- Not set --</option>
                        {bosses.map(m => (
                          <option key={m.id} value={m.name}>{m.name} ({m.role}{m.employeeId ? ` - ${m.employeeId}` : ''})</option>
                        ))}
                      </select>
                      <ReportingChain users={users} supervisorName={formData.reportingTo} newUserLabel={formData.name || `This ${formData.role}`} />
                      <ReportingHierarchy
                        users={users}
                        selectedName={formData.reportingTo}
                        onSelect={name => setFormData(prev => ({ ...prev, reportingTo: name }))}
                        selectableRoles={bossRoles}
                        excludeId={userToEdit?.id}
                      />
                    </div>
                  );
                })()}

                {/* ── Provision: User & Bank Profile Details ── */}
                <div style={{
                    gridColumn: '1 / -1',
                    background: 'var(--bg-table-head)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-md)',
                    padding: '16px 18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--accent-primary)', fontWeight: 600, fontSize: '0.88rem' }}>
                        <Landmark size={16} />
                        <span>User & Bank Profile Details</span>
                      </div>
                      <span style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                        Bank & Reference Verification
                      </span>
                    </div>
                    
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.76rem' }}>Bank Account Number</label>
                        <input
                          type="text"
                          name="bankAccountNumber"
                          value={formData.bankAccountNumber}
                          onChange={handleChange}
                          placeholder="e.g. 91234567890123"
                          style={{ fontSize: '0.82rem' }}
                        />
                      </div>

                      <div className="form-group" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.76rem' }}>IFSC Code</label>
                        <input
                          type="text"
                          name="ifscCode"
                          value={formData.ifscCode}
                          onChange={handleChange}
                          placeholder="e.g. HDFC0000123"
                          style={{ fontSize: '0.82rem' }}
                        />
                      </div>

                      <div className="form-group" style={{ margin: 0, gridColumn: '1 / -1' }}>
                        <label style={{ fontSize: '0.76rem' }}>Bank Name & Branch</label>
                        <input
                          type="text"
                          name="bankNameAndBranch"
                          value={formData.bankNameAndBranch}
                          onChange={handleChange}
                          placeholder="e.g. HDFC Bank, MG Road Branch"
                          style={{ fontSize: '0.82rem' }}
                        />
                      </div>

                      <div className="form-group" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.76rem' }}>Family Reference Number</label>
                        <input
                          type="text"
                          name="familyReferenceNumber"
                          value={formData.familyReferenceNumber}
                          onChange={handleChange}
                          placeholder="e.g. +91 98765 43219"
                          style={{ fontSize: '0.82rem' }}
                        />
                      </div>

                      <div className="form-group" style={{ margin: 0 }}>
                        <label style={{ fontSize: '0.76rem' }}>Referred By</label>
                        <input
                          type="text"
                          name="referredBy"
                          value={formData.referredBy}
                          onChange={handleChange}
                          placeholder="e.g. Priya Nair (TL-201)"
                          style={{ fontSize: '0.82rem' }}
                        />
                      </div>
                    </div>
                  </div>

                {/* ── Provision: Custom Profile Fields (Up to 20) with 2 Sub-Fields Each ── */}
                <div style={{
                  gridColumn: '1 / -1',
                  background: 'var(--bg-table-head)',
                  border: '1px solid var(--border-color)',
                  borderRadius: 'var(--radius-md)',
                  padding: '16px 18px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '14px'
                }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--accent-primary)', fontWeight: 600, fontSize: '0.88rem' }}>
                      <Sliders size={16} />
                      <span>Custom Profile Fields ({userCustomFields.length}/20)</span>
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span style={{
                        fontSize: '0.74rem',
                        padding: '2px 8px',
                        borderRadius: 'var(--radius-full)',
                        background: userCustomFields.length >= 20 ? 'rgba(239, 68, 68, 0.15)' : 'var(--accent-soft)',
                        color: userCustomFields.length >= 20 ? '#ef4444' : 'var(--accent)',
                        border: `1px solid ${userCustomFields.length >= 20 ? 'rgba(239, 68, 68, 0.3)' : 'var(--accent-border)'}`,
                        fontWeight: 600
                      }}>
                        {userCustomFields.length} / 20 Configured
                      </span>

                      {isSuperAdmin && (
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{
                            fontSize: '0.74rem',
                            padding: '4px 10px',
                            display: 'flex',
                            alignItems: 'center',
                            gap: '5px',
                            background: isAddingCustomField ? 'var(--accent-soft)' : undefined,
                            borderColor: isAddingCustomField ? 'var(--accent-primary)' : undefined
                          }}
                          onClick={() => {
                            if (!isAddingCustomField && userCustomFields.length >= 20) {
                              showToast('Maximum limit of 20 custom fields reached. Remove an existing field to add a new one.', 'warning');
                              return;
                            }
                            setIsAddingCustomField(!isAddingCustomField);
                          }}
                          title={userCustomFields.length >= 20 ? 'Maximum 20 fields reached' : 'Create new custom field with 2 sub-fields'}
                        >
                          <Plus size={13} /> {isAddingCustomField ? 'Close Creator' : '+ Add Custom Field'}
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                    Provision for custom employee profile attributes. Super Admin can define up to 20 custom fields with custom names for the parent field and both sub-fields.
                  </div>

                  {/* Super Admin: New Custom Field Creator Panel */}
                  {isAddingCustomField && isSuperAdmin && (
                    <div style={{
                      background: 'var(--bg-card)',
                      border: '1px solid var(--accent-border)',
                      borderRadius: 'var(--radius-sm)',
                      padding: '14px 16px',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: '12px'
                    }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: '0.82rem', fontWeight: 600, color: 'var(--accent)' }}>
                          <Tag size={14} />
                          <span>Define New Custom Field & 2 Sub-Fields (Slot {userCustomFields.length + 1} of 20)</span>
                        </div>
                        <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Super Admin Authority</span>
                      </div>

                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: '10px' }}>
                        <div className="form-group" style={{ margin: 0 }}>
                          <label style={{ fontSize: '0.74rem' }}>Custom Field Name *</label>
                          <input
                            type="text"
                            value={newFieldForm.fieldName}
                            onChange={(e) => setNewFieldForm(prev => ({ ...prev, fieldName: e.target.value }))}
                            placeholder="e.g. Emergency Contact, Vehicle Details"
                            style={{ fontSize: '0.8rem' }}
                          />
                        </div>

                        <div className="form-group" style={{ margin: 0 }}>
                          <label style={{ fontSize: '0.74rem' }}>Sub-Field 1 Name *</label>
                          <input
                            type="text"
                            value={newFieldForm.subField1Name}
                            onChange={(e) => setNewFieldForm(prev => ({ ...prev, subField1Name: e.target.value }))}
                            placeholder="e.g. Contact Person, Registration No."
                            style={{ fontSize: '0.8rem' }}
                          />
                        </div>

                        <div className="form-group" style={{ margin: 0 }}>
                          <label style={{ fontSize: '0.74rem' }}>Sub-Field 2 Name *</label>
                          <input
                            type="text"
                            value={newFieldForm.subField2Name}
                            onChange={(e) => setNewFieldForm(prev => ({ ...prev, subField2Name: e.target.value }))}
                            placeholder="e.g. Mobile Number, Vehicle Model"
                            style={{ fontSize: '0.8rem' }}
                          />
                        </div>
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '2px' }}>
                        <button
                          type="button"
                          className="btn-secondary"
                          style={{ fontSize: '0.74rem', padding: '5px 12px' }}
                          onClick={() => {
                            setIsAddingCustomField(false);
                            setNewFieldForm({ fieldName: '', subField1Name: '', subField2Name: '' });
                          }}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn-primary"
                          style={{ fontSize: '0.74rem', padding: '5px 14px', display: 'inline-flex', alignItems: 'center', gap: '5px' }}
                          onClick={handleCreateCustomField}
                        >
                          <Check size={13} /> Save Custom Field
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Configured Custom Fields List with 2 Sub-Fields Values */}
                  {userCustomFields.length === 0 ? (
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontStyle: 'italic', padding: '10px 0', textAlign: 'center' }}>
                      No custom fields configured yet. {isSuperAdmin ? "Click '+ Add Custom Field' above to define your first custom field." : "Super Admin has not created custom fields yet."}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      {userCustomFields.map((field, index) => (
                        <div
                          key={field.id}
                          style={{
                            background: 'var(--bg-card)',
                            border: '1px solid var(--border-color)',
                            borderRadius: 'var(--radius-sm)',
                            padding: '12px 14px',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '10px'
                          }}
                        >
                          {/* Field Header & Super Admin Rename / Delete Actions */}
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '6px' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                              <span style={{
                                width: '20px',
                                height: '20px',
                                borderRadius: '4px',
                                background: 'var(--accent-soft)',
                                color: 'var(--accent)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                fontSize: '0.7rem',
                                fontWeight: 700
                              }}>
                                {index + 1}
                              </span>
                              <span style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                                {field.fieldName}
                              </span>
                              <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>
                                ({field.subField1Name} & {field.subField2Name})
                              </span>
                            </div>

                            {isSuperAdmin && editingFieldId !== field.id && (
                              <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                                <button
                                  type="button"
                                  className="btn-secondary"
                                  style={{ padding: '3px 7px', fontSize: '0.7rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                                  onClick={() => handleStartEditField(field)}
                                  title="Rename field and sub-field labels"
                                >
                                  <Edit2 size={11} /> Rename Names
                                </button>
                                <button
                                  type="button"
                                  className="btn-danger"
                                  style={{ padding: '3px 7px', fontSize: '0.7rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                                  onClick={() => handleDeleteCustomField(field.id, field.fieldName)}
                                  title="Delete custom field"
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                            )}
                          </div>

                          {/* Inline Rename Form for Super Admin */}
                          {editingFieldId === field.id ? (
                            <div style={{
                              background: 'var(--bg-table-head)',
                              border: '1px solid var(--accent-border)',
                              borderRadius: 'var(--radius-sm)',
                              padding: '10px 12px',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: '8px'
                            }}>
                              <div style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--accent)' }}>
                                Rename Custom Field & Sub-Fields Labels:
                              </div>
                              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '8px' }}>
                                <div className="form-group" style={{ margin: 0 }}>
                                  <label style={{ fontSize: '0.72rem' }}>Field Name</label>
                                  <input
                                    type="text"
                                    value={editFieldForm.fieldName}
                                    onChange={(e) => setEditFieldForm(prev => ({ ...prev, fieldName: e.target.value }))}
                                    style={{ fontSize: '0.78rem' }}
                                  />
                                </div>
                                <div className="form-group" style={{ margin: 0 }}>
                                  <label style={{ fontSize: '0.72rem' }}>Sub-Field 1 Name</label>
                                  <input
                                    type="text"
                                    value={editFieldForm.subField1Name}
                                    onChange={(e) => setEditFieldForm(prev => ({ ...prev, subField1Name: e.target.value }))}
                                    style={{ fontSize: '0.78rem' }}
                                  />
                                </div>
                                <div className="form-group" style={{ margin: 0 }}>
                                  <label style={{ fontSize: '0.72rem' }}>Sub-Field 2 Name</label>
                                  <input
                                    type="text"
                                    value={editFieldForm.subField2Name}
                                    onChange={(e) => setEditFieldForm(prev => ({ ...prev, subField2Name: e.target.value }))}
                                    style={{ fontSize: '0.78rem' }}
                                  />
                                </div>
                              </div>
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', marginTop: '4px' }}>
                                <button
                                  type="button"
                                  className="btn-secondary"
                                  style={{ fontSize: '0.72rem', padding: '3px 8px' }}
                                  onClick={handleCancelEditField}
                                >
                                  Cancel
                                </button>
                                <button
                                  type="button"
                                  className="btn-primary"
                                  style={{ fontSize: '0.72rem', padding: '3px 10px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                                  onClick={() => handleSaveEditField(field.id)}
                                >
                                  <Check size={11} /> Save Names
                                </button>
                              </div>
                            </div>
                          ) : (
                            /* Sub-Field 1 and Sub-Field 2 Values Entry */
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                              <div className="form-group" style={{ margin: 0 }}>
                                <label style={{ fontSize: '0.76rem', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{field.subField1Name}</span>
                                </label>
                                <input
                                  type="text"
                                  value={customFieldValues[field.id]?.sub1 || ''}
                                  onChange={(e) => handleCustomFieldValueChange(field.id, 'sub1', e.target.value)}
                                  placeholder={`Enter ${field.subField1Name}`}
                                  style={{ fontSize: '0.82rem' }}
                                />
                              </div>

                              <div className="form-group" style={{ margin: 0 }}>
                                <label style={{ fontSize: '0.76rem', display: 'flex', alignItems: 'center', gap: '4px' }}>
                                  <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>{field.subField2Name}</span>
                                </label>
                                <input
                                  type="text"
                                  value={customFieldValues[field.id]?.sub2 || ''}
                                  onChange={(e) => handleCustomFieldValueChange(field.id, 'sub2', e.target.value)}
                                  placeholder={`Enter ${field.subField2Name}`}
                                  style={{ fontSize: '0.82rem' }}
                                />
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* ── Provision: Employee Documents Upload & Verification ── */}
                <div style={{
                    gridColumn: '1 / -1',
                    background: 'var(--bg-table-head)',
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-md)',
                    padding: '16px 18px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: '12px'
                  }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', color: 'var(--accent-primary)', fontWeight: 600, fontSize: '0.88rem' }}>
                        <FileText size={16} />
                        <span>Employee Documents & Verification</span>
                      </div>
                      {attachedDocs.length > 0 && (
                        <span className="badge badge-success" style={{ fontSize: '0.72rem', padding: '2px 8px' }}>
                          {attachedDocs.length} {attachedDocs.length === 1 ? 'Doc Attached' : 'Docs Attached'}
                        </span>
                      )}
                    </div>

                    <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
                      Upload and manage verification documents (Aadhaar, PAN, Degree, Offer Letter, etc.) directly for this employee.
                    </div>

                    {/* Document Picker & Attach Input Row */}
                    <div style={{
                      display: 'flex',
                      gap: '10px',
                      alignItems: 'flex-end',
                      background: 'var(--bg-card)',
                      padding: '12px 14px',
                      borderRadius: 'var(--radius-sm)',
                      border: '1px solid var(--border-color)',
                      flexWrap: 'wrap'
                    }}>
                      <div className="form-group" style={{ margin: 0, flex: 1, minWidth: '160px' }}>
                        <label style={{ fontSize: '0.74rem' }}>Select Document Type</label>
                        <select
                          value={selectedDocTypeId}
                          onChange={(e) => setSelectedDocTypeId(e.target.value)}
                          style={{ fontSize: '0.8rem', background: 'var(--bg-input)' }}
                        >
                          {documentTypes.map(dt => (
                            <option key={dt.id} value={dt.id}>
                              {dt.name} {dt.required ? '(Mandatory)' : '(Optional)'}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="form-group" style={{ margin: 0, flex: 1, minWidth: '180px' }}>
                        <label style={{ fontSize: '0.74rem' }}>Select File (PDF, PNG, JPG)</label>
                        <input
                          ref={docFileInputRef}
                          type="file"
                          accept=".pdf,.png,.jpg,.jpeg"
                          onChange={(e) => setDocFileToUpload(e.target.files[0] || null)}
                          style={{ fontSize: '0.78rem', background: 'var(--bg-input)' }}
                        />
                      </div>

                      <button
                        type="button"
                        className="btn-primary"
                        onClick={handleAttachDocument}
                        disabled={isAttachingDoc || !docFileToUpload}
                        style={{
                          fontSize: '0.76rem',
                          padding: '7px 14px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '6px',
                          height: '36px'
                        }}
                      >
                        <Plus size={13} /> {isAttachingDoc ? 'Attaching...' : 'Attach Doc'}
                      </button>
                    </div>

                    {/* Attached Documents List Preview */}
                    {attachedDocs.length === 0 ? (
                      <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontStyle: 'italic', padding: '6px 0' }}>
                        No documents attached yet for this employee. Select a document type and file above to attach.
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', marginTop: '2px' }}>
                        {attachedDocs.map(doc => (
                          <div
                            key={doc.id || doc.documentTypeId}
                            style={{
                              background: 'var(--bg-card)',
                              border: '1px solid var(--border-color)',
                              borderRadius: 'var(--radius-sm)',
                              padding: '9px 12px',
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '10px'
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
                              <span style={{
                                padding: '2px 6px',
                                borderRadius: 'var(--radius-sm)',
                                fontSize: '0.68rem',
                                fontWeight: 600,
                                background: doc.fileType?.includes('pdf') || doc.fileName?.endsWith('.pdf') ? 'rgba(239, 68, 68, 0.15)' : 'rgba(16, 185, 129, 0.15)',
                                color: doc.fileType?.includes('pdf') || doc.fileName?.endsWith('.pdf') ? '#ef4444' : '#10b981',
                                flexShrink: 0
                              }}>
                                {doc.fileType?.includes('pdf') || doc.fileName?.endsWith('.pdf') ? 'PDF' : 'IMG'}
                              </span>
                              <div style={{ minWidth: 0 }}>
                                <div style={{ fontSize: '0.82rem', fontWeight: 600, color: 'var(--text-primary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                  {doc.documentName}
                                </div>
                                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                                  {doc.fileName} • {doc.fileSize}
                                </div>
                              </div>
                            </div>

                            <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                              {doc.fileData && (
                                <button
                                  type="button"
                                  className="btn-secondary"
                                  style={{
                                    padding: '4px 8px',
                                    fontSize: '0.72rem',
                                    borderRadius: 'var(--radius-sm)',
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    gap: '4px',
                                    flexShrink: 0
                                  }}
                                  onClick={() => downloadUserDocument(doc, formData.name)}
                                  title="Download attached document"
                                >
                                  <Download size={12} /> Download
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn-danger"
                                style={{
                                  padding: '4px 8px',
                                  fontSize: '0.72rem',
                                  borderRadius: 'var(--radius-sm)',
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '4px',
                                  flexShrink: 0
                                }}
                                onClick={() => handleRemoveAttachedDoc(doc.id)}
                                title="Remove document"
                              >
                                <Trash2 size={12} /> Remove
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                {/* ── NISM Exam Details: opens its own page ── */}
                <NismExamSummary
                  details={formData.nism}
                  docCount={userToEdit?.id && isBackendAuthoritative() ? nismDocCount : pendingNismFiles.length}
                  onOpen={() => setNismPageOpen(true)}
                />

              </div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontWeight: 600 }}>Branch for these users</label>
                  <select value={bulkBranchId} onChange={e => setBulkBranchId(e.target.value)}>
                    <option value="">{branches.length ? '-- No branch --' : '-- No branches set up yet --'}</option>
                    {branches.map(b => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </select>
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Applies to every row. A row with its own Branch column value uses that branch instead.
                  </div>
                </div>

                <div className="form-group" style={{ margin: 0 }}>
                  <label style={{ fontWeight: 600 }}>Initial password for these users</label>
                  <input type="password" autoComplete="new-password" value={bulkPassword} onChange={e => setBulkPassword(e.target.value)}
                    placeholder={`At least ${MIN_PASSWORD} characters`} />
                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                    Used for every row whose Password column is blank. Users sign in with it, exactly as a single user would.
                  </div>
                </div>

                {/* Provision to Add Excel File (.xlsx, .xls) or CSV */}
                <div style={{
                  border: `2px dashed ${isDragging ? 'var(--accent-primary)' : 'var(--border-color)'}`,
                  background: isDragging ? 'var(--accent-soft)' : 'var(--bg-table-head)',
                  borderRadius: 'var(--radius-lg, 8px)',
                  padding: '18px 20px',
                  transition: 'all 0.2s ease',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '12px'
                }}
                onDragOver={(e) => { e.preventDefault(); setIsDragging(true); }}
                onDragLeave={() => setIsDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setIsDragging(false);
                  if (e.dataTransfer.files && e.dataTransfer.files[0]) {
                    handleFileUpload(e.dataTransfer.files[0]);
                  }
                }}
                >
                  <input
                    type="file"
                    ref={fileInputRef}
                    accept=".xlsx, .xls, .csv"
                    onChange={handleFileInputChange}
                    style={{ display: 'none' }}
                  />

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '10px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                      <div style={{
                        width: '44px',
                        height: '44px',
                        borderRadius: '10px',
                        background: 'var(--accent-soft)',
                        color: 'var(--accent-primary)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        border: '1px solid var(--accent-border)',
                        flexShrink: 0
                      }}>
                        <FileSpreadsheet size={24} />
                      </div>
                      <div>
                        <div style={{ fontWeight: 600, fontSize: '0.92rem', color: 'var(--text-primary)' }}>
                          Upload Excel File (.xlsx, .xls) or CSV
                        </div>
                        <div style={{ fontSize: '0.78rem', color: 'var(--text-secondary)' }}>
                          Spreadsheet rows are automatically converted and populated into CSV format below
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', gap: '8px' }}>
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ fontSize: '0.78rem', padding: '6px 12px' }}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <UploadCloud size={14} /> Browse Excel File
                      </button>
                    </div>
                  </div>

                  {/* Uploaded File Badge */}
                  {uploadedFileName && (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      background: 'var(--bg-card)',
                      border: '1px solid var(--accent-border)',
                      borderRadius: 'var(--radius-md, 6px)',
                      padding: '8px 12px',
                      fontSize: '0.82rem'
                    }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', overflow: 'hidden' }}>
                        <CheckCircle2 size={16} color="var(--status-success)" />
                        <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{uploadedFileName}</span>
                        {uploadedFileSize && (
                          <span style={{ color: 'var(--text-muted)', fontSize: '0.75rem' }}>({uploadedFileSize})</span>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={handleClearUploadedFile}
                        style={{
                          background: 'none',
                          border: 'none',
                          color: 'var(--status-danger)',
                          cursor: 'pointer',
                          display: 'flex',
                          alignItems: 'center',
                          gap: '4px',
                          fontSize: '0.78rem',
                          padding: '2px 6px'
                        }}
                        title="Remove file and clear text"
                      >
                        <Trash2 size={13} /> Clear
                      </button>
                    </div>
                  )}

                  {fileError && (
                    <div style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '8px',
                      color: 'var(--status-danger)',
                      fontSize: '0.8rem',
                      background: 'var(--status-danger-bg)',
                      padding: '6px 10px',
                      borderRadius: '6px'
                    }}>
                      <AlertTriangle size={14} />
                      <span>{fileError}</span>
                    </div>
                  )}
                </div>

                {/* Helper Action Toolbar */}
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: '8px' }}>
                  <div style={{ display: 'flex', gap: '8px' }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ fontSize: '0.78rem', padding: '5px 10px' }}
                      onClick={handleDownloadTemplate}
                      title="Download sample Excel (.xlsx) file with pre-defined column headers"
                    >
                      <Download size={13} /> Download Excel Template
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ fontSize: '0.78rem', padding: '5px 10px' }}
                      onClick={handleLoadSampleCSV}
                      title="Load sample CSV data to test import"
                    >
                      <FileText size={13} /> Load Sample CSV
                    </button>
                  </div>

                  {parsedRecords.length > 0 && (
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{
                        fontSize: '0.78rem',
                        padding: '5px 10px',
                        color: showPreview ? 'var(--accent-primary)' : 'var(--text-secondary)',
                        borderColor: showPreview ? 'var(--accent-primary)' : 'var(--border-color)'
                      }}
                      onClick={() => setShowPreview(!showPreview)}
                    >
                      {showPreview ? <EyeOff size={13} /> : <Eye size={13} />}
                      {showPreview ? 'Hide Table Preview' : `Preview Parsed (${parsedRecords.length})`}
                    </button>
                  )}
                </div>

                {/* CSV Format Text Area */}
                <div className="form-group" style={{ margin: 0 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                    <label style={{ margin: 0, fontWeight: 600 }}>Bulk User Data (CSV Format)</label>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      {hasDetectedHeader && (
                        <span style={{
                          fontSize: '0.72rem',
                          background: 'var(--status-neutral-bg, #f0f0ee)',
                          color: 'var(--text-secondary)',
                          padding: '2px 7px',
                          borderRadius: '10px',
                          border: '1px solid var(--border-color)'
                        }}>
                          Header Row Auto-Skipped
                        </span>
                      )}
                      <span style={{
                        fontSize: '0.74rem',
                        fontWeight: 600,
                        color: parsedRecords.length > 0 ? 'var(--status-success)' : 'var(--text-muted)',
                        background: parsedRecords.length > 0 ? 'var(--status-success-bg)' : 'transparent',
                        padding: '2px 8px',
                        borderRadius: '10px',
                        border: parsedRecords.length > 0 ? '1px solid var(--status-success-border)' : 'none'
                      }}>
                        {parsedRecords.length > 0 ? `${parsedRecords.length} users ready to import` : '0 valid entries'}
                      </span>
                    </div>
                  </div>

                  <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: '8px', lineHeight: 1.4 }}>
                    The same details as Add User. Columns are matched by their header, in any order (download the template for all of them):
                    <code style={{ display: 'block', marginTop: '4px', whiteSpace: 'normal' }}>{BULK_COLUMNS.map(c => c.header).join(', ')}</code>
                    Name, Contact Number and Reporting To (for Executives and Team Leaders) are required; a blank Email gets name@company.com like Add User.
                    Dates as DD-MM-YYYY. <code>Branch</code> must match Branch Profiles; leave it blank to use the Branch selected above.
                    <code>Company Assets</code> lists items from the Asset List, each with an optional device ID after a colon, separated by semicolons, e.g. <code>Laptop: SN-4471; SIM Card: 9876543210</code>.
                    {bulkParse.unknownColumns.length > 0 && (
                      <div style={{ color: 'var(--status-warning)', marginTop: '4px' }}>Ignored columns: {bulkParse.unknownColumns.join(', ')}</div>
                    )}
                  </div>

                  <textarea
                    rows={6}
                    value={bulkText}
                    onChange={(e) => setBulkText(e.target.value)}
                    placeholder={`Name, Contact Number, Email, Role, Reporting To\nABHINAYA M, +91 98765 43214, abhinaya@company.com, Executive, Priya Nair\nAJAY, +91 98765 43215, ajay@company.com, Executive, Priya Nair`}
                    style={{ fontFamily: 'monospace', fontSize: '0.8rem', lineHeight: '1.4' }}
                  />
                </div>

                {invalidRecords.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', color: 'var(--status-danger)', fontSize: '0.8rem',
                    background: 'var(--status-danger-bg)', padding: '6px 10px', borderRadius: '6px' }}>
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div>
                      <strong>{invalidRecords.length} row{invalidRecords.length === 1 ? '' : 's'} to fix before import:</strong>
                      {invalidRecords.slice(0, 6).map(r => (
                        <div key={r.line}>Row {r.line}{r.user.name ? ` (${r.user.name})` : ''}: {r.errors.join('; ')}</div>
                      ))}
                      {invalidRecords.length > 6 && <div>…and {invalidRecords.length - 6} more (see the preview).</div>}
                    </div>
                  </div>
                )}

                {bulkFailures.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', color: 'var(--status-warning)', fontSize: '0.8rem',
                    background: 'var(--status-warning-bg)', padding: '6px 10px', borderRadius: '6px' }}>
                    <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    <div>
                      <strong>Not created by the server (left in the box above to correct and import again):</strong>
                      {bulkFailures.map(f => <div key={`${f.line}-${f.name}`}>{f.name}: {f.error}</div>)}
                    </div>
                  </div>
                )}

                {/* Optional Parsed Table Preview */}
                {showPreview && parsedRecords.length > 0 && (
                  <div style={{
                    border: '1px solid var(--border-color)',
                    borderRadius: 'var(--radius-md, 6px)',
                    overflow: 'hidden',
                    background: 'var(--bg-surface)'
                  }}>
                    <div style={{
                      padding: '8px 12px',
                      background: 'var(--bg-table-head)',
                      borderBottom: '1px solid var(--border-color)',
                      fontSize: '0.78rem',
                      fontWeight: 600,
                      color: 'var(--text-secondary)',
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center'
                    }}>
                      <span>Parsed User Records ({parsedRecords.length})</span>
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Ready for batch database insertion</span>
                    </div>
                    <div style={{ maxHeight: '180px', overflowY: 'auto' }}>
                      <table className="crm-table" style={{ width: '100%', fontSize: '0.75rem', margin: 0 }}>
                        <thead>
                          <tr>
                            <th>#</th>
                            <th>Name</th>
                            <th>Contact</th>
                            <th>Email</th>
                            <th>Role</th>
                            <th>Reporting To</th>
                            <th>Branch</th>
                            <th>Pay Type</th>
                            <th>Bank Account</th>
                            <th>Check</th>
                          </tr>
                        </thead>
                        <tbody>
                          {parsedRecords.map((rec) => (
                            <tr key={rec.line} style={rec.errors.length ? { background: 'var(--status-danger-bg)' } : undefined}>
                              <td style={{ color: 'var(--text-muted)' }}>{rec.line}</td>
                              <td style={{ fontWeight: 600 }}>{rec.user.name || '-'}</td>
                              <td>{rec.user.mobile || '-'}</td>
                              <td>{rec.user.email || '-'}</td>
                              <td><span className="badge">{rec.user.role}</span></td>
                              <td>{rec.user.reportingTo || '-'}</td>
                              <td style={rec.unknownBranch ? { color: 'var(--status-danger)', fontWeight: 600 } : undefined}>
                                {rec.unknownBranch ? `${rec.unknownBranch} (not found)` : (branchName(rec.user.branchId) || '-')}
                              </td>
                              <td>{rec.user.payType || '-'}</td>
                              <td>{rec.user.bankAccountNumber || '-'}</td>
                              <td style={{ color: rec.errors.length ? 'var(--status-danger)' : 'var(--status-success)', minWidth: '160px' }}>
                                {rec.errors.length ? rec.errors.join('; ') : 'Ready'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="modal-footer" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
              {mode === 'bulk' && parsedRecords.length > 0 && (
                <span>{invalidRecords.length ? <><strong>{invalidRecords.length}</strong> of {parsedRecords.length} rows need fixing</> : <>Ready to create <strong>{parsedRecords.length}</strong> new users</>}</span>
              )}
            </div>
            <div style={{ display: 'flex', gap: '8px' }}>
              <button type="button" className="btn-secondary" onClick={onClose}>
                Cancel
              </button>
              <button 
                type="submit" 
                className="btn-primary"
                disabled={mode === 'bulk' && (parsedRecords.length === 0 || bulkBusy)}
                style={{
                  opacity: mode === 'bulk' && parsedRecords.length === 0 ? 0.6 : 1,
                  cursor: mode === 'bulk' && parsedRecords.length === 0 ? 'not-allowed' : 'pointer'
                }}
              >
                {userToEdit 
                  ? 'Save Changes' 
                  : (mode === 'single' 
                      ? 'Submit User' 
                      : bulkBusy ? 'Creating users…' : (parsedRecords.length > 0 
                          ? `Import Bulk Users (${parsedRecords.length})` 
                          : 'Import Bulk Users'))}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
