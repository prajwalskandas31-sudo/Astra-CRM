import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useCRM } from '../context/CRMContext';
import { API_BASE_URL, readErrorDetail } from '../services/backendConfig';
import { Fingerprint, Download, RefreshCw, Search, ChevronDown, ChevronRight, X } from 'lucide-react';

const PAGE = 200;

const TONES = {
  create: 'success', login: 'success', update: 'info', settings: 'info', view: 'muted', request: 'muted', client: 'muted',
  download: 'warning', logout: 'muted', delete: 'danger', login_failed: 'danger', login_blocked: 'danger', denied: 'danger'
};
const TONE_STYLE = {
  success: { background: 'rgba(16,185,129,0.12)', color: 'var(--status-success, #059669)' },
  info: { background: 'rgba(59,130,246,0.12)', color: 'var(--accent, #2563eb)' },
  warning: { background: 'rgba(245,158,11,0.15)', color: '#b45309' },
  danger: { background: 'rgba(239,68,68,0.12)', color: 'var(--status-danger, #dc2626)' },
  muted: { background: 'var(--bg-secondary, rgba(100,116,139,0.12))', color: 'var(--text-muted)' }
};

const formatIST = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso || '')
    : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
      second: '2-digit', timeZone: 'Asia/Kolkata' });
};

/** "Chrome on Windows" from a user agent. */
const deviceOf = (ua = '') => {
  if (!ua) return '';
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome'
    : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /python|curl|okhttp|testclient/i.test(ua) ? 'Script' : 'Browser';
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
};

const show = (v) => {
  if (v === null || v === undefined || v === '') return <span style={{ color: 'var(--text-muted)' }}>(empty)</span>;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
};

/** IST date (yyyy-mm-dd) to the log's UTC timestamp text, for the start or end of that day. */
const dayBound = (day, end) => {
  if (!day) return '';
  const d = new Date(`${day}T${end ? '23:59:59.999' : '00:00:00.000'}+05:30`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 23);
};

const fieldStyle = { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '0.75rem', color: 'var(--text-muted)', fontWeight: 600 };
const inputStyle = { height: '36px', padding: '0 10px', borderRadius: '8px', border: '1px solid var(--border-color)',
  background: 'var(--bg-primary)', color: 'var(--text-primary)', fontSize: '0.85rem' };
const linkStyle = { background: 'none', border: 'none', padding: 0, color: 'var(--accent)', cursor: 'pointer', font: 'inherit', textAlign: 'left' };

/**
 * Audit Logs (dev-super-admin only; the server refuses everyone else): every sign-in, sign-out, failed sign-in,
 * screen opened, download, request and saved change, with who, when, IP address, device and old -> new values.
 */
export const AuditLogs = () => {
  const { authToken } = useCRM();
  const [options, setOptions] = useState({ users: [], collections: [], actions: [] });
  const [filters, setFilters] = useState({ from: '', to: '', actor: '', action: '', collection: '', record: '', ip: '', request_id: '', q: '' });
  const [search, setSearch] = useState('');
  const [items, setItems] = useState([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState({});

  const headers = useMemo(() => ({ Authorization: `Bearer ${authToken}` }), [authToken]);

  const params = useCallback((extra = {}) => {
    const p = new URLSearchParams();
    const start = dayBound(filters.from, false);
    const end = dayBound(filters.to, true);
    if (start) p.set('start', start);
    if (end) p.set('end', end);
    ['actor', 'action', 'collection', 'record', 'ip', 'request_id', 'q'].forEach(k => { if (filters[k]) p.set(k, filters[k]); });
    Object.entries(extra).forEach(([k, v]) => p.set(k, v));
    return p;
  }, [filters]);

  const load = useCallback(async (beforeId = null) => {
    setLoading(true);
    setError('');
    try {
      const p = params({ limit: PAGE, ...(beforeId ? { before_id: beforeId } : {}) });
      const res = await fetch(`${API_BASE_URL}/audit-logs?${p}`, { headers });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Could not load the audit log (${res.status}).`));
      const body = await res.json();
      setItems(prev => (beforeId ? [...prev, ...body.items] : body.items));
      setMore(body.more);
    } catch (e) {
      setError(e.message || 'Could not load the audit log.');
    } finally {
      setLoading(false);
    }
  }, [params, headers]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    fetch(`${API_BASE_URL}/audit-logs/options`, { headers })
      .then(res => (res.ok ? res.json() : null))
      .then(body => { if (body) setOptions(body); })
      .catch(() => {});
  }, [headers]);

  // Typing in Search waits for a pause before asking the server
  useEffect(() => {
    const t = setTimeout(() => setFilters(f => (f.q === search.trim() ? f : { ...f, q: search.trim() })), 400);
    return () => clearTimeout(t);
  }, [search]);

  const set = (key, value) => setFilters(f => ({ ...f, [key]: value }));
  const clearAll = () => { setSearch(''); setFilters({ from: '', to: '', actor: '', action: '', collection: '', record: '', ip: '', request_id: '', q: '' }); };
  const pinned = ['record', 'ip', 'request_id'].filter(k => filters[k]);
  const actionLabel = Object.fromEntries((options.actions || []).map(a => [a.id, a.label]));

  const exportCsv = async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/audit-logs/export.csv?${params()}`, { headers });
      if (!res.ok) throw new Error(await readErrorDetail(res, 'Export failed.'));
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
      setError(e.message || 'Export failed.');
    }
  };

  return (
    <div className="directory-card" style={{ overflow: 'hidden' }}>
      <div className="directory-toolbar" style={{ flexWrap: 'wrap', gap: '12px' }}>
        <div className="directory-title-area">
          <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Fingerprint size={18} color="var(--accent)" /> Audit Logs
          </h3>
          <p>Everything done in the CRM: who, when, from which IP address and device, on which record, with the old and new value of every change. Kept for 1 year. Only you can see this page.</p>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className="btn-secondary" onClick={() => load()} disabled={loading} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <RefreshCw size={14} /> {loading ? 'Loading…' : 'Refresh'}
          </button>
          <button type="button" className="btn-secondary" onClick={exportCsv} disabled={!items.length} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <Download size={14} /> CSV
          </button>
        </div>
      </div>

      <div className="paid-filters" style={{ alignItems: 'flex-end', flexWrap: 'wrap' }}>
        <label style={fieldStyle}>
          From
          <input type="date" value={filters.from} max={filters.to || undefined} onChange={e => set('from', e.target.value)} style={inputStyle} />
        </label>
        <label style={fieldStyle}>
          To
          <input type="date" value={filters.to} min={filters.from || undefined} onChange={e => set('to', e.target.value)} style={inputStyle} />
        </label>
        <label style={fieldStyle}>
          Who
          <select value={filters.actor} onChange={e => set('actor', e.target.value)} style={{ ...inputStyle, minWidth: '180px' }}>
            <option value="">Everyone</option>
            <option value="system">System (background jobs)</option>
            {options.users.map(u => <option key={u.id} value={u.id}>{u.name}{u.role ? ` (${u.role})` : ''}</option>)}
          </select>
        </label>
        <label style={fieldStyle}>
          Action
          <select value={filters.action} onChange={e => set('action', e.target.value)} style={inputStyle}>
            <option value="">All actions</option>
            {options.actions.map(a => <option key={a.id} value={a.id}>{a.label}</option>)}
          </select>
        </label>
        <label style={fieldStyle}>
          Area
          <select value={filters.collection} onChange={e => set('collection', e.target.value)} style={{ ...inputStyle, minWidth: '150px' }}>
            <option value="">All areas</option>
            {options.collections.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
        </label>
        <label style={{ ...fieldStyle, flex: '1 1 220px' }}>
          Search
          <span style={{ position: 'relative', display: 'block' }}>
            <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)', pointerEvents: 'none' }} />
            <input type="text" value={search} onChange={e => setSearch(e.target.value)} placeholder="Name, phone, value, record id, screen…"
              style={{ ...inputStyle, width: '100%', paddingLeft: '32px' }} aria-label="Search the audit log" />
          </span>
        </label>
        <button type="button" className="btn-secondary" style={{ height: '36px' }} onClick={clearAll}>Clear</button>
      </div>

      {pinned.length > 0 && (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' }}>
          {pinned.map(k => (
            <span key={k} className="badge" style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', ...TONE_STYLE.info }}>
              {k === 'record' ? 'Record' : k === 'ip' ? 'IP' : 'Same request'}: {filters[k]}
              <button type="button" onClick={() => set(k, '')} aria-label={`Remove ${k} filter`} style={{ ...linkStyle, display: 'flex' }}><X size={12} /></button>
            </span>
          ))}
        </div>
      )}
      {error && <div role="alert" style={{ color: 'var(--status-danger)', fontSize: '0.82rem', marginBottom: '10px' }}>{error}</div>}

      <div className="table-responsive">
        <table className="crm-table">
          <thead>
            <tr>
              <th style={{ width: '28px' }} aria-label="Details" />
              <th>When (IST)</th>
              <th>Who</th>
              <th>Action</th>
              <th>What happened</th>
              <th>Record</th>
              <th>IP address</th>
              <th>Device</th>
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && !loading && (
              <tr><td colSpan={8} style={{ textAlign: 'center', color: 'var(--text-muted)', padding: '28px' }}>No entries match these filters.</td></tr>
            )}
            {items.map(e => {
              const expanded = !!open[e.id];
              const hasDetail = (e.changes && e.changes.length) || e.path || e.user_agent;
              return (
                <React.Fragment key={e.id}>
                  <tr>
                    <td>
                      {hasDetail && (
                        <button type="button" onClick={() => setOpen(o => ({ ...o, [e.id]: !o[e.id] }))} aria-expanded={expanded}
                          aria-label={expanded ? 'Hide details' : 'Show details'} style={{ ...linkStyle, display: 'flex' }}>
                          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </button>
                      )}
                    </td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: '0.8rem' }}>{formatIST(e.at)}</td>
                    <td>
                      {e.actor_id
                        ? <button type="button" style={linkStyle} onClick={() => set('actor', e.actor_id)} title="Show only this person">{e.actor_name || e.actor_id}</button>
                        : <span style={{ color: 'var(--text-muted)' }}>{e.actor_name || 'Unknown'}</span>}
                      {e.actor_role && <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>{e.actor_role}</div>}
                    </td>
                    <td>
                      <span className="badge" style={{ fontSize: '0.72rem', fontWeight: 700, whiteSpace: 'nowrap', ...TONE_STYLE[TONES[e.action] || 'muted'] }}>
                        {actionLabel[e.action] || e.action}
                      </span>
                    </td>
                    <td style={{ fontSize: '0.84rem', maxWidth: '420px', wordBreak: 'break-word' }}>{e.summary}</td>
                    <td style={{ fontSize: '0.78rem' }}>
                      {e.record_id
                        ? <button type="button" style={linkStyle} onClick={() => set('record', e.record_id)} title="Full history of this record">
                            {e.collection ? `${e.collection} · ` : ''}{e.record_id}
                          </button>
                        : (e.collection || '')}
                    </td>
                    <td style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}>
                      {e.ip ? <button type="button" style={linkStyle} onClick={() => set('ip', e.ip)} title="Everything from this address">{e.ip}</button> : ''}
                    </td>
                    <td style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}>{deviceOf(e.user_agent)}</td>
                  </tr>
                  {expanded && (
                    <tr>
                      <td />
                      <td colSpan={7} style={{ background: 'var(--bg-secondary, rgba(100,116,139,0.06))' }}>
                        {e.changes && e.changes.length > 0 && (
                          <table className="crm-table" style={{ margin: '4px 0 10px', fontSize: '0.8rem' }}>
                            <thead><tr><th>Field</th><th>Old value</th><th>New value</th></tr></thead>
                            <tbody>
                              {e.changes.map((c, i) => (
                                <tr key={i}>
                                  <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}>{c.field}</td>
                                  <td style={{ wordBreak: 'break-word', maxWidth: '380px' }}>
                                    {'added' in c ? <span style={{ color: 'var(--text-muted)' }}>(kept)</span> : 'note' in c ? '' : show(c.old)}
                                  </td>
                                  <td style={{ wordBreak: 'break-word', maxWidth: '380px' }}>
                                    {'added' in c ? <>Added: {show(c.added)}</> : 'note' in c ? c.note : show(c.new)}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                        <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'grid', gap: '2px' }}>
                          {e.path && <div>Request: {e.method} {e.path}{e.status ? ` → ${e.status}` : ''}</div>}
                          {e.user_agent && <div>Device: {e.user_agent}</div>}
                          {e.request_id && (
                            <div>
                              Request id: <button type="button" style={linkStyle} onClick={() => set('request_id', e.request_id)} title="Everything this one request did">{e.request_id}</button>
                            </div>
                          )}
                        </div>
                      </td>
                    </tr>
                  )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px 4px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
        <span>{items.length.toLocaleString('en-IN')} entries shown{more ? ' (newest first)' : ''}</span>
        {more && (
          <button type="button" className="btn-secondary" disabled={loading} onClick={() => load(items[items.length - 1]?.id)}>
            {loading ? 'Loading…' : 'Load older entries'}
          </button>
        )}
      </div>
    </div>
  );
};
