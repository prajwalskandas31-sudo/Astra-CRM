import * as XLSX from 'xlsx';
import { tableSheet, writeReport } from './reportExcel';
import { exportAllClients } from '../services/clientMasterService';

/**
 * The full Client MASTER backup offered in System Settings > Danger zone before Clear all lead & sales data:
 * every client, every Client Information submission with every field, the five-step status, Leegality
 * signings, invoices, paid services and grievance files (backend/client_master.py export_all).
 */

const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
const yesNo = (b) => (b ? 'Yes' : 'No');
const text = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

const DETAIL_COLUMNS = [
  ['Client Type', d => d.clientType],
  ['PAN Number', d => d.panNumber],
  ['Client Category', d => d.clientCategory],
  ['Title', d => d.clientPrefix],
  ['Client Name', d => d.clientName],
  ['Firm Name', d => d.firmName],
  ['GSTIN', d => d.gstin],
  ['Email', d => d.email],
  ['Phone 1', d => d.phone1],
  ['Phone 2', d => d.phone2],
  ['State', d => d.clientState],
  ['Payment Date', d => d.paymentDate],
  ['Service Name', d => d.serviceName],
  ['Service Tenure', d => d.serviceTenure],
  ['Service End Date', d => d.serviceEndDate],
  ['Transaction No(s).', d => list(d.transactionNumbers).join(', ')],
  ['Mode(s) of Payment', d => list(d.paymentModes).map(m => `${m.mode || '—'}: ${m.amount ?? ''}`).join(', ')],
  ['Gross Sales', d => d.grossSales],
  ['Net Sales', d => d.netSales],
  ['GST', d => d.gst],
  ['Sharing', d => d.employeeSharing
    ? `${d.employeeSharing.mode || ''}: ${list(d.employeeSharing.shares).map(s => `${s.name} (${s.value})`).join(', ')}` : ''],
  ['Submitted On', d => d.submissionDate]
];

const statusColumns = (s = {}) => {
  const { review = {}, kra = {}, ekyc = {}, welcomeKit = {}, service = {}, expired = {} } = s;
  return [
    review.approved ? 'Approved' : 'Not Approved',
    review.status || '',
    kra.completed ? 'KRA Completed' : 'KRA Not Completed',
    kra.kycStatus || '',
    ekyc.oldClientOnly ? 'Not required (Old Client)' : ekyc.completed ? 'Completed' : 'Not Completed',
    yesNo(ekyc.linkSent),
    ekyc.signedAt || '',
    welcomeKit.sent ? 'Sent' : 'Not Sent',
    welcomeKit.sentAt || '',
    !service.hasService ? 'No service' : service.enabled ? 'Service Enabled' : 'Service Not Enabled',
    list(service.services).map(x => `${x.serviceName} · ${list(x.segments).join('/')} · until ${x.endDate}`).join('; '),
    !expired.hasService ? '' : expired.expired ? 'Expired' : 'Not Expired',
    expired.endDate || ''
  ];
};
const STATUS_HEADER = ['Client Information Review', 'Sale Status', 'Step 1 · KRA', 'KYC Status', 'Step 2 · eKYC / MITC',
  'eKYC Link Sent', 'e-Signed On', 'Step 3 · Welcome Kit', 'Welcome Kit Sent At', 'Step 4 · Service', 'Running Services',
  'Step 5 · Expired', 'Service Ends'];

export async function downloadClientMasterBackup() {
  const { clients = [], generatedAt } = await exportAllClients();
  const stamp = new Date(generatedAt || Date.now()).toLocaleString('en-IN');
  const subtitle = `${clients.length} client${clients.length === 1 ? '' : 's'} · generated ${stamp}`;
  const wb = XLSX.utils.book_new();

  const add = (name, title, header, rows) =>
    XLSX.utils.book_append_sheet(wb, tableSheet({ title, subtitle, header, rows: rows.length ? rows : [header.map(() => '')] }), name);

  add('Clients', 'Client MASTER: Clients', ['Client Key', ...DETAIL_COLUMNS.map(c => c[0]), ...STATUS_HEADER],
    clients.map(c => [c.clientKey, ...DETAIL_COLUMNS.map(([, f]) => text(f(c.client || {}))), ...statusColumns(c.status)]));

  add('Client Information', 'Client Information Page submissions',
    ['Client Key', 'Sale ID', 'Lead ID', 'Date', 'Submitted By', 'Status', ...DETAIL_COLUMNS.map(c => c[0]), 'Last Edited At', 'Last Edited By', 'Fields Edited'],
    clients.flatMap(c => list(c.submissions).map(s => [
      c.clientKey, s.saleId || '', s.leadId || '', s.date || '', s.submittedBy || '', s.status || '',
      ...DETAIL_COLUMNS.map(([, f]) => text(f(s.details || {}))),
      s.lastEdit?.at || '', s.lastEdit?.by || '', list(s.lastEdit?.fields).join(', ')
    ])));

  add('Leegality Signings', 'Leegality agreement signings',
    ['Client Key', 'Client Name', 'Document ID', 'Signed At', 'Service Name', 'Service Tenure', 'Signature Type', 'Sale ID'],
    clients.flatMap(c => list(c.leegality).map(l => [c.clientKey, c.client?.clientName || '', l.documentId, l.signedAt,
      l.serviceName, l.serviceTenure, l.signatureType, l.saleId || ''])));

  add('Invoices', 'Invoices emailed to clients',
    ['Client Key', 'Client Name', 'Invoice No.', 'Sent At', 'Emailed To', 'File', 'Service Name', 'Service Tenure', 'Gross Sales', 'Approved By'],
    clients.flatMap(c => list(c.invoices).map(i => [c.clientKey, c.client?.clientName || '', i.invoiceNumber, i.sentAt,
      i.emailedTo, i.fileName, i.serviceName, i.serviceTenure, text(i.grossSales), i.approvedBy])));

  add('Paid Services', 'Paid block services',
    ['Client Key', 'Client Name', 'Service Name', 'Service Tenure', 'Start', 'End', 'e-Signed At', 'Status', 'Segments', 'Document ID', 'Registered By'],
    clients.flatMap(c => list(c.paid).map(p => [c.clientKey, c.client?.clientName || '', p.serviceName, p.serviceTenure,
      p.serviceStartDate, p.serviceEndDate, p.eSignedAt, p.status, list(p.segments).join(', '), p.documentId, p.submittedBy].map(text))));

  add('Grievance Files', 'Client grievance files',
    ['Client Key', 'Client Name', 'File Name', 'Type', 'Size (bytes)', 'Uploaded At', 'Uploaded By', 'Renamed By', 'Renamed At'],
    clients.flatMap(c => list(c.grievances).map(g => [c.clientKey, c.client?.clientName || '', g.fileName, g.contentType,
      g.size, g.uploadedAt, g.uploadedBy, g.renamedBy, g.renamedAt].map(text))));

  const day = new Date().toISOString().slice(0, 10);
  await writeReport(wb, `Client_Master_Backup_${day}.xlsx`);
  return clients.length;
}
