import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { useCRM } from '../context/CRMContext';
import { API_BASE_URL, isBackendEnabled, readErrorDetail } from '../services/backendConfig';
import { tableSheet, writeReport } from '../lib/reportExcel';
import { useCanDownload } from '../lib/downloadAccess';
import { History, Download, RefreshCw, Search, X, CalendarRange } from 'lucide-react';

const ACTIONS = ['User added', 'User edited', 'User activated', 'User deactivated', 'Password changed', 'Document uploaded',
  'Document deleted', 'User deleted'];

const ACTION_TONE = {
  'User added': 'success', 'User activated': 'success', 'User edited': 'info', 'Document uploaded': 'info',
  'Password changed': 'warning', 'User deactivated': 'warning', 'Document deleted': 'danger', 'User deleted': 'danger'
};

const formatMoment = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso || '')
    : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' });
};

/** One row per changed field: the entry's who/when repeated on each. */
export const flattenLog = (entries = []) => entries.flatMap(e => (e.changes || []).map((c, i) => ({
  key: `${e.id}-${i}`, at: e.at, action: e.action, userId: e.userId, userName: e.userName, employeeId: e.employeeId,
  byName: e.byName, byRole: e.byRole, field: c.label || c.field, oldValue: c.oldValue ?? '', newValue: c.newValue ?? ''
})));

/**
 * User Directory Reports (Super Admin and Admin): every change made in the User Directory with its Old Value
 * and New Value, who made it and when (backend/user_directory_log.py).
 */
export const UserDirectoryReports = ({ onClose }) => {
  const { authToken } = useCRM();
  const canDownload = useCanDownload();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [userId, setUserId] = useState('');
  const [action, setAction] = useState('All');
  const [search, setSearch] = useState('');
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const badRange = from && to && from > to;

  const load = useCallback(async () => {
    if (!authToken || !isBackendEnabled()) { setError('The User Directory Reports need the CRM server.'); return; }
    if (badRange) return;
    setLoading(true);
    try {
      const q = new URLSearchParams();
      if (from) q.set('from', from);
      if (to) q.set('to', to);
      const res = await fetch(`${API_BASE_URL}/user-directory-log?${q}`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Server returned ${res.status}`));
      setData(await res.json());
      setError('');
    } catch (err) {
      setError(err.message || 'Could not load the User Directory Reports.');
    } finally {
      setLoading(false);
    }
  }, [authToken, from, to, badRange]);

  useEffect(() => { load(); }, [load]);

  const entries = data?.entries || [];
  // Everyone who appears in the log, deleted users included
  const people = useMemo(() => {
    const map = new Map();
    entries.forEach(e => { if (e.userId && !map.has(e.userId)) map.set(e.userId, `${e.userName || e.userId}${e.employeeId ? ` (${e.employeeId})` : ''}`); });
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [entries]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return flattenLog(entries.filter(e => (!userId || e.userId === userId) && (action === 'All' || e.action === action)))
      .filter(r => !q || [r.userName, r.employeeId, r.field, r.oldValue, r.newValue, r.byName, r.action]
        .some(v => String(v || '').toLowerCase().includes(q)));
  }, [entries, userId, action, search]);

  const exportExcel = () => {
    const header = ['Date & Time', 'User', 'Employee ID', 'Action', 'Field', 'Old Value', 'New Value', 'Changed By', 'Changed By Role'];
    const body = rows.map(r => [formatMoment(r.at), r.userName, r.employeeId || '', r.action, r.field, r.oldValue, r.newValue, r.byName, r.byRole || '']);
    const period = from || to ? `${from || 'Beginning'} to ${to || 'today'}` : 'All dates';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, tableSheet({
      title: 'User Directory Reports', subtitle: `${period} · ${body.length} change${body.length === 1 ? '' : 's'}`,
      header, rows: body, cols: [20, 22, 14, 18, 24, 32, 32, 20, 14]
    }), 'User Directory Changes');
    writeReport(wb, `User Directory Reports ${from || 'start'} to ${to || new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const fieldStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.75rem', color: 'var(--text-muted)' };
  const inputStyle = { height: '36px', fontSize: '0.83rem', boxSizing: 'border-box' };

  return (
    <div className="directory-card" style={{ overflow: 'hidden' }}>
      <div className="directory-toolbar" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div className="directory-title-area">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <History size={18} color="var(--accent)" /> User Directory Reports
          </h3>
          <p>Every change made in the User Directory, with the Old Value and New Value, who made it and when.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className="btn-secondary" onClick={load} disabled={loading} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <RefreshCw size={14} /> {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          {canDownload && (
            <button type="button" className="btn-secondary" onClick={exportExcel} disabled={!rows.length} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <Download size={14} /> Excel
            </button>
          )}
          {onClose && (
            <button type="button" className="btn-secondary" onClick={onClose} aria-label="Close User Directory Reports" style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <X size={14} /> Close
            </button>
          )}
        </div>
      </div>

      <div className="paid-filters" style={{ alignItems: 'flex-end' }}>
        <CalendarRange size={16} color="var(--text-muted)" style={{ marginBottom: '10px' }} />
        <label style={fieldStyle}>
          From
          <input type="date" value={from} max={to || undefined} onChange={e => setFrom(e.target.value)} style={inputStyle} />
        </label>
        <label style={fieldStyle}>
          To
          <input type="date" value={to} min={from || undefined} onChange={e => setTo(e.target.value)} style={inputStyle} />
        </label>
        <label style={fieldStyle}>
          User
          <select value={userId} onChange={e => setUserId(e.target.value)} style={{ ...inputStyle, minWidth: '180px' }}>
            <option value="">All users</option>
            {people.map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </label>
        <label style={fieldStyle}>
          Action
          <select value={action} onChange={e => setAction(e.target.value)} style={inputStyle}>
            <option value="All">All actions</option>
            {ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </label>
        <label style={{ ...fieldStyle, flex: '1 1 200px' }}>
          Search
          <span style={{ position: 'relative', display: 'block' }}>
            <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Field, value or name…"
              style={{ ...inputStyle, width: '100%', paddingLeft: '32px' }} aria-label="Search the changes" />
          </span>
        </label>
        {(from || to) && (
          <button type="button" className="btn-secondary" style={{ height: '36px' }} onClick={() => { setFrom(''); setTo(''); }}>Clear dates</button>
        )}
      </div>
      {badRange && <div style={{ color: 'var(--status-danger)', fontSize: '0.8rem', marginBottom: '10px' }}>The From date is after the To date.</div>}
      {error && <div role="alert" style={{ color: 'var(--status-danger)', fontSize: '0.82rem', marginBottom: '10px' }}>{error}</div>}
      {data?.truncated && (
        <div style={{ color: 'var(--status-warning)', fontSize: '0.78rem', marginBottom: '10px' }}>
          Showing the latest {data.entries.length} of {data.total} entries. Pick dates to see older ones.
        </div>
      )}

      <div className="table-responsive">
        <table className="crm-table">
          <thead>
            <tr>
              <th>Date &amp; Time</th>
              <th>User</th>
              <th>Action</th>
              <th>Field</th>
              <th>Old Value</th>
              <th>New Value</th>
              <th>Changed By</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 ? (
              <tr>
                <td colSpan={7} style={{ textAlign: 'center', padding: '24px', color: 'var(--text-muted)' }}>
                  {loading && !data ? 'Loading…' : entries.length ? 'No change matches these filters.' : 'No changes recorded yet. Changes made from now on in the User Directory appear here.'}
                </td>
              </tr>
            ) : rows.map(r => {
              const tone = ACTION_TONE[r.action] || 'info';
              return (
                <tr key={r.key}>
                  <td style={{ fontSize: '0.8rem', whiteSpace: 'nowrap' }}>{formatMoment(r.at)}</td>
                  <td>
                    <div style={{ fontWeight: 600 }}>{r.userName || '—'}</div>
                    {r.employeeId && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{r.employeeId}</div>}
                  </td>
                  <td>
                    <span className="badge" style={{ fontSize: '0.72rem', fontWeight: 700, whiteSpace: 'nowrap', ...(tone === 'info'
                      ? { background: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }
                      : { background: `var(--status-${tone}-bg)`, color: `var(--status-${tone})`, border: `1px solid var(--status-${tone}-border)` }) }}>
                      {r.action}
                    </span>
                  </td>
                  <td style={{ fontSize: '0.82rem', fontWeight: 600 }}>{r.field}</td>
                  <td style={{ fontSize: '0.8rem', color: 'var(--text-muted)', overflowWrap: 'anywhere', maxWidth: '260px' }}>{r.oldValue || '—'}</td>
                  <td style={{ fontSize: '0.8rem', overflowWrap: 'anywhere', maxWidth: '260px' }}>{r.newValue || '—'}</td>
                  <td style={{ fontSize: '0.8rem' }}>
                    {r.byName || '—'}
                    {r.byRole && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{r.byRole}</div>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
};

export default UserDirectoryReports;
