import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { Eye, Download, RefreshCw, Search, CalendarRange, X } from 'lucide-react';
import { useToast } from './ToastNotification';
import { tableSheet, writeReport } from '../lib/reportExcel';
import { useCanDownload } from '../lib/downloadAccess';
import { backendFetch } from '../services/leegalityService';
import { TablePager, usePagination } from './ListControls';

// Compliance > Surveillance Reports (backend/surveillance_report.py): every client who has completed payment,
// filtered by the day they completed the e-sign, with Yes / No for MITC, KRA, Welcome Kit, Service Enable and
// Service Disable. Downloadable as Excel.

const COLUMNS = [
  { key: 'mitc', label: 'MITC', hint: 'e-KYC / MITC e-sign completed' },
  { key: 'kra', label: 'KRA', hint: 'KRA record fetched for the client' },
  { key: 'welcomeKit', label: 'Welcome Kit', hint: 'Welcome Kit email sent' },
  { key: 'serviceEnable', label: 'Service Enable', hint: 'Service switched on (trading segments ticked)' },
  { key: 'serviceDisable', label: 'Service Disable', hint: 'Service switched off (expired / disabled)' },
];

const fmtDay = (day) => {
  if (!day) return '—';
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};

const YesNo = ({ value }) => (
  <span style={{
    display: 'inline-block', minWidth: '40px', textAlign: 'center', padding: '3px 8px', borderRadius: '999px',
    fontSize: '0.74rem', fontWeight: 700,
    background: value ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.10)',
    color: value ? '#10b981' : '#ef4444',
    border: `1px solid ${value ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.3)'}`
  }}>{value ? 'Yes' : 'No'}</span>
);

export const SurveillanceReportsBlock = () => {
  const { showToast } = useToast();
  const canDownload = useCanDownload();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [search, setSearch] = useState('');
  const [data, setData] = useState({ rows: [], total: 0, yes: {} });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = async () => {
    if (from && to && from > to) { setError('The From date is after the To date.'); return; }
    setLoading(true);
    setError('');
    try {
      const params = new URLSearchParams();
      if (from) params.set('from', from);
      if (to) params.set('to', to);
      const body = await (await backendFetch(`/surveillance-reports?${params}`)).json();
      setData(body);
    } catch (err) {
      setError(err.message || 'Could not load the Surveillance Report.');
    } finally {
      setLoading(false);
    }
  };

  // The table follows the dates as they are picked
  useEffect(() => { load(); }, [from, to]);   // eslint-disable-line react-hooks/exhaustive-deps

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return data.rows || [];
    return (data.rows || []).filter(r => [r.clientName, r.pan, r.phone, r.email, r.serviceName]
      .some(v => String(v || '').toLowerCase().includes(q)));
  }, [data, search]);
  const pager = usePagination(rows, `${from}|${to}|${search}`);

  const exportExcel = () => {
    const header = ['S. No.', 'Client Name', 'PAN', 'Mobile', 'Email', 'Service', 'Tenure', 'e-Signed On', ...COLUMNS.map(c => c.label)];
    const body = rows.map((r, i) => [i + 1, r.clientName, r.pan, r.phone, r.email, r.serviceName, r.serviceTenure, r.eSignedOn || '',
      ...COLUMNS.map(c => (r[c.key] ? 'Yes' : 'No'))]);
    const period = from || to ? `e-Sign completed ${from || 'beginning'} to ${to || 'today'}` : 'All e-Sign dates';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, tableSheet({
      title: 'Surveillance Report', subtitle: `${period} · ${body.length} client${body.length === 1 ? '' : 's'}`,
      header, rows: body.length ? body : [header.map(() => '')], cols: [7, 26, 13, 13, 26, 22, 12, 13, 9, 9, 12, 14, 15]
    }), 'Surveillance Report');
    writeReport(wb, `Surveillance Report ${from || 'start'} to ${to || new Date().toISOString().slice(0, 10)}.xlsx`);
    showToast('Surveillance Report downloaded.', 'success');
  };

  const fieldStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.75rem', color: 'var(--text-muted)' };
  const inputStyle = { height: '36px', fontSize: '0.83rem', boxSizing: 'border-box' };
  const yes = (key) => rows.reduce((n, r) => n + (r[key] ? 1 : 0), 0);

  return (
    <div className="directory-card" style={{ overflow: 'hidden' }}>
      <div className="directory-toolbar" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div className="directory-title-area">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Eye size={18} color="var(--accent)" /> Surveillance Reports
          </h3>
          <p>Every client who has completed payment, by the date they completed the e-Sign, with each compliance step.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className="btn-secondary" onClick={load} disabled={loading} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          {canDownload && (
            <button type="button" className="btn-primary" onClick={exportExcel} disabled={!rows.length} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={14} /> Download Excel
            </button>
          )}
        </div>
      </div>

      <div className="paid-filters" style={{ alignItems: 'flex-end', flexWrap: 'wrap', gap: '12px' }}>
        <CalendarRange size={16} color="var(--text-muted)" style={{ marginBottom: '10px' }} />
        <label style={fieldStyle}>
          e-Sign From
          <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} style={inputStyle} />
        </label>
        <label style={fieldStyle}>
          e-Sign To
          <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} style={inputStyle} />
        </label>
        {(from || to) && (
          <button type="button" className="btn-secondary" onClick={() => { setFrom(''); setTo(''); }}
            style={{ height: '36px', display: 'flex', alignItems: 'center', gap: '5px' }}>
            <X size={13} /> Clear dates
          </button>
        )}
        <div className="search-input-wrapper" style={{ marginLeft: 'auto', width: '260px' }}>
          <Search className="search-icon" size={14} />
          <input type="search" value={search} onChange={e => setSearch(e.target.value)} placeholder="Search name, PAN, mobile…"
            aria-label="Search clients" style={{ paddingLeft: '32px', height: '36px', fontSize: '0.82rem' }} />
        </div>
      </div>

      {/* Summary: how many of the listed clients have each step done */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '10px', padding: '0 20px 14px' }}>
        <div style={{ padding: '10px 12px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: '1px solid var(--border-color)' }}>
          <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>Clients</div>
          <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{rows.length}</div>
        </div>
        {COLUMNS.map(c => (
          <div key={c.key} title={c.hint} style={{ padding: '10px 12px', borderRadius: 'var(--radius-md)', background: 'var(--bg-input)', border: '1px solid var(--border-color)' }}>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{c.label}: Yes</div>
            <div style={{ fontSize: '1.2rem', fontWeight: 700 }}>{yes(c.key)}<span style={{ fontSize: '0.78rem', color: 'var(--text-muted)', fontWeight: 500 }}> / {rows.length}</span></div>
          </div>
        ))}
      </div>

      {error && <div style={{ color: '#ef4444', fontSize: '0.82rem', padding: '0 20px 12px' }}>{error}</div>}

      <div className="table-responsive">
        <table className="crm-table">
          <thead>
            <tr>
              <th style={{ width: '56px' }}>S. NO.</th>
              <th>CLIENT NAME / DETAILS</th>
              <th>E-SIGNED ON</th>
              {COLUMNS.map(c => <th key={c.key} title={c.hint} style={{ textAlign: 'center' }}>{c.label.toUpperCase()}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={3 + COLUMNS.length} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                  {loading ? 'Loading…' : (from || to || search) ? 'No paid clients match these filters.' : 'No clients have completed payment yet.'}
                </td>
              </tr>
            ) : pager.pageItems.map((r, i) => (
              <tr key={r.clientKey || pager.start + i}>
                <td style={{ color: 'var(--text-muted)', fontVariantNumeric: 'tabular-nums' }}>{pager.start + i + 1}</td>
                <td>
                  <div style={{ fontWeight: 600 }}>{r.clientName || '—'}</div>
                  <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                    {[r.pan, r.phone, r.email].filter(Boolean).join(' · ') || '—'}
                  </div>
                  {(r.serviceName || r.serviceTenure) && (
                    <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{[r.serviceName, r.serviceTenure].filter(Boolean).join(' · ')}</div>
                  )}
                </td>
                <td style={{ whiteSpace: 'nowrap' }}>{fmtDay(r.eSignedOn)}</td>
                {COLUMNS.map(c => <td key={c.key} style={{ textAlign: 'center' }}><YesNo value={r[c.key]} /></td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div style={{ padding: '0 20px 14px' }}>
        <TablePager pager={pager} label="clients" />
      </div>
    </div>
  );
};

export default SurveillanceReportsBlock;
