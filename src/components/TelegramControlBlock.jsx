import React, { useState, useMemo, useEffect, useCallback } from 'react';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { TradeCallBroadcasts } from './TradeCallBroadcasts';
import { TRADING_SEGMENTS, isTenureOver, PAID_STATUS_EXPIRED } from '../services/serviceTenure';
import { API_BASE_URL, isBackendEnabled, readErrorDetail } from '../services/backendConfig';
import { Send, Search, X, Target, UserPlus, Trash2, Save, Presentation, Loader2 } from 'lucide-react';

export { TRADING_SEGMENTS };

// Kept in step with backend/broadcasts.py SCOPES (the server's list wins once loaded)
const DEFAULT_SCOPES = {
  selected: 'Selected Clients',
  all_clients: 'All Clients / All Services (every active client)',
  service: 'One Service for All Clients',
  selected_service: 'Selected Clients + One Service',
  ticked: 'Segment ticks (previous setup)'
};
const USES_SERVICE = ['service', 'selected_service'];
const USES_SELECTION = ['selected', 'selected_service'];
const DEMO_DISPOSITION = 'give demo call';
const MAX_RESULTS = 40;

// Disabled on the day the service tenure ends (Paid block "Ends" date): no trade calls
const isExpired = (p) => p.status === PAID_STATUS_EXPIRED || isTenureOver(p);
const norm = (s) => String(s || '').trim().toLowerCase();
const refKey = (r) => `${r.kind}:${r.id}`;

/**
 * Telegram Control Block:
 *  - Target Scope: per bot, who its calls go to (Selected Clients, All Clients / All Services, One Service, ...).
 *  - Select Clients: search every client in the CRM (paid clients and leads) by name, pick several, see them all.
 *    Calls posted to Bot 4 (@Srin_vas_4_bot) go to the clients selected for it.
 *  - Demo Clients: every lead whose disposition is "Give Demo Call"; each Bot 4 call also goes to them by SMS.
 */
export const TelegramControlBlock = () => {
  const { paidClients = [], leads = [], services = [], authToken, hasPermission } = useCRM();
  // Each sub-block can be switched on or off per user in Feature Access
  const can = (id) => (typeof hasPermission === 'function' ? hasPermission(id) : true);
  const { showToast } = useToast();
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [drafts, setDrafts] = useState({});        // segment -> { scope, service, clients }
  const [savingSegment, setSavingSegment] = useState('');
  const [pickerSegment, setPickerSegment] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    if (!authToken || !isBackendEnabled()) return;
    try {
      const res = await fetch(`${API_BASE_URL}/broadcasts`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Server returned ${res.status}`));
      const body = await res.json();
      setData(body);
      setDrafts(Object.fromEntries((body.segments || []).map(s => [s.segment, {
        scope: s.target?.scope || 'ticked', service: s.target?.service || '', clients: s.target?.clients || []
      }])));
      setPickerSegment(prev => prev || body.bot4Segment || body.segments?.[0]?.segment || '');
      setLoadError('');
    } catch (err) {
      setLoadError(err.message || 'Could not load the bots.');
    }
  }, [authToken]);

  useEffect(() => { load(); }, [load]);

  const scopes = data?.scopes || DEFAULT_SCOPES;
  const segments = data?.segments || [];

  // Every client in the CRM: paid clients (each subscription) and leads, searchable by name
  const directory = useMemo(() => {
    const rows = [];
    paidClients.forEach(p => rows.push({
      kind: 'paid', id: p.id, name: [p.clientPrefix, p.clientName].filter(Boolean).join(' ') || '—',
      phone: p.phone || '', detail: [p.serviceName, p.serviceTenure].filter(Boolean).join(' · '),
      expired: isExpired(p)
    }));
    leads.forEach(l => rows.push({
      kind: 'lead', id: l.id, name: l.contactPerson || l.clientName || '—', phone: l.phone || '',
      detail: l.disposition || 'Lead', expired: false
    }));
    return rows;
  }, [paidClients, leads]);
  const byKey = useMemo(() => new Map(directory.map(r => [refKey(r), r])), [directory]);

  const serviceNames = useMemo(() => [...new Set([
    ...services.map(s => s.name), ...paidClients.map(p => p.serviceName)
  ].filter(Boolean))].sort((a, b) => a.localeCompare(b)), [services, paidClients]);

  const demoClients = useMemo(() => leads.filter(l => norm(l.disposition) === DEMO_DISPOSITION), [leads]);

  const pickerDraft = drafts[pickerSegment] || { scope: 'selected', service: '', clients: [] };
  const selectedKeys = new Set(pickerDraft.clients.map(refKey));
  const q = norm(search);
  const results = q ? directory.filter(r => norm(r.name).includes(q)).slice(0, MAX_RESULTS) : [];

  const setDraft = (segment, patch) => setDrafts(prev => ({ ...prev, [segment]: { ...prev[segment], ...patch } }));
  const toggleClient = (row) => {
    const key = refKey(row);
    setDraft(pickerSegment, {
      clients: selectedKeys.has(key)
        ? pickerDraft.clients.filter(c => refKey(c) !== key)
        : [...pickerDraft.clients, { kind: row.kind, id: row.id }]
    });
  };

  const saveTarget = async (segment) => {
    const draft = drafts[segment];
    if (!draft) return;
    if (USES_SERVICE.includes(draft.scope) && !draft.service) {
      showToast('Choose the service whose clients get the calls.', 'error');
      return;
    }
    setSavingSegment(segment);
    try {
      const res = await fetch(`${API_BASE_URL}/broadcasts/targets/${encodeURIComponent(segment)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({ scope: draft.scope, service: draft.service, clients: draft.clients })
      });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Server returned ${res.status}`));
      const body = await res.json();
      showToast(`${segment}: calls now go to ${body.recipients} number(s).`, 'success');
      load();
    } catch (err) {
      showToast(err.message || 'Could not save.', 'error');
    } finally {
      setSavingSegment('');
    }
  };

  const botLabel = (s) => `${s.segment}${s.botUsername ? ` (@${s.botUsername})` : ''}${s.isBot4 ? ' · Bot 4' : ''}`;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* ─── Target Scope per bot ─── */}
      {can('telegram-target-scope') && (
      <div className="directory-card" style={{ overflow: 'hidden' }}>
        <div className="directory-toolbar">
          <div className="directory-title-area">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Send size={18} color="var(--accent)" /> Telegram Control Block
            </h3>
            <p>
              Choose who each bot&apos;s calls go to. Clients whose service has expired never get calls.
              Bot 4 also sends every call to the Demo Clients below.
            </p>
          </div>
        </div>
        {loadError && <div style={{ padding: '0 20px 14px', color: 'var(--status-danger)', fontSize: '0.82rem' }}>{loadError}</div>}
        {!data && !loadError && <div style={{ padding: '0 20px 18px', color: 'var(--text-muted)', fontSize: '0.82rem' }}>Loading bots…</div>}
        {data && segments.length === 0 && (
          <div style={{ padding: '0 20px 18px', color: 'var(--text-muted)', fontSize: '0.82rem' }}>
            No Telegram bots are configured on the server (TELEGRAM_BOTS in backend/.env).
          </div>
        )}
        {segments.length > 0 && (
          <div className="table-responsive">
            <table className="crm-table">
              <thead>
                <tr><th>Bot</th><th>Target Scope</th><th>Service</th><th style={{ textAlign: 'right' }}>Numbers reached</th><th aria-label="Save" /></tr>
              </thead>
              <tbody>
                {segments.map(s => {
                  const d = drafts[s.segment] || {};
                  return (
                    <tr key={s.segment}>
                      <td style={{ fontWeight: 600, whiteSpace: 'nowrap' }}><Target size={13} style={{ verticalAlign: 'middle', marginRight: 6 }} />{botLabel(s)}</td>
                      <td>
                        <select value={d.scope || 'ticked'} onChange={e => setDraft(s.segment, { scope: e.target.value })}
                          aria-label={`Target scope for ${s.segment}`} style={{ minWidth: 230, height: 34 }}>
                          {Object.entries(scopes).map(([k, label]) => <option key={k} value={k}>{label}</option>)}
                        </select>
                        {USES_SELECTION.includes(d.scope) && (
                          <button type="button" className="btn-secondary" onClick={() => setPickerSegment(s.segment)}
                            style={{ marginLeft: 8, fontSize: '0.74rem', padding: '4px 8px' }}>
                            {d.clients?.length || 0} selected · edit
                          </button>
                        )}
                      </td>
                      <td>
                        {USES_SERVICE.includes(d.scope) ? (
                          <select value={d.service || ''} onChange={e => setDraft(s.segment, { service: e.target.value })}
                            aria-label={`Service for ${s.segment}`} style={{ minWidth: 170, height: 34 }}>
                            <option value="">-- Choose service --</option>
                            {serviceNames.map(n => <option key={n} value={n}>{n}</option>)}
                          </select>
                        ) : <span style={{ color: 'var(--text-muted)', fontSize: '0.8rem' }}>—</span>}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 600 }}>{s.activeClients}</td>
                      <td>
                        <button type="button" className="btn-primary" disabled={savingSegment === s.segment} onClick={() => saveTarget(s.segment)}
                          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 12px', fontSize: '0.78rem' }}>
                          {savingSegment === s.segment ? <Loader2 size={13} className="animate-spin" /> : <Save size={13} />} Save
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      )}

      {/* ─── Select clients (search every client in the CRM) ─── */}
      {can('telegram-select-clients') && (
      <div className="directory-card" style={{ overflow: 'hidden' }}>
        <div className="directory-toolbar">
          <div className="directory-title-area">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}><UserPlus size={18} color="var(--accent)" /> Select Clients</h3>
            <p>Search all clients in the CRM by name and select as many as needed. Calls posted to the chosen bot go to every selected client.</p>
          </div>
        </div>
        <div className="paid-filters" style={{ flexWrap: 'wrap' }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem' }}>
            Bot
            <select value={pickerSegment} onChange={e => setPickerSegment(e.target.value)} style={{ height: 36, minWidth: 220 }}>
              {segments.map(s => <option key={s.segment} value={s.segment}>{botLabel(s)}</option>)}
            </select>
          </label>
          <div style={{ position: 'relative', flex: '1 1 240px' }}>
            <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input type="text" placeholder="Search clients by name..." value={search} onChange={e => setSearch(e.target.value)}
              aria-label="Search clients by name"
              style={{ paddingLeft: '32px', paddingRight: search ? '32px' : '12px', width: '100%', fontSize: '0.83rem', height: '36px', boxSizing: 'border-box' }} />
            {search && (
              <button type="button" onClick={() => setSearch('')} aria-label="Clear search" style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '2px', lineHeight: 1 }}>
                <X size={13} />
              </button>
            )}
          </div>
          <button type="button" className="btn-primary" disabled={!pickerSegment || savingSegment === pickerSegment}
            onClick={() => saveTarget(pickerSegment)} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 36 }}>
            <Save size={14} /> Save selection ({pickerDraft.clients.length})
          </button>
        </div>
        {pickerSegment && !USES_SELECTION.includes(pickerDraft.scope) && (
          <div style={{ margin: '0 20px 10px', fontSize: '0.78rem', color: '#f59e0b' }}>
            {pickerSegment} is set to &quot;{scopes[pickerDraft.scope]}&quot;, so its selection is not used. Set its Target Scope to Selected Clients to use it.
          </div>
        )}

        {q && (
          <div className="table-responsive" style={{ maxHeight: 260, overflowY: 'auto', margin: '0 0 8px' }}>
            <table className="crm-table">
              <thead><tr><th style={{ width: 40 }} aria-label="Select" /><th>Client</th><th>Phone</th><th>Type</th><th>Service / Disposition</th></tr></thead>
              <tbody>
                {results.length === 0 ? (
                  <tr><td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-muted)' }}>No client by that name.</td></tr>
                ) : results.map(r => (
                  <tr key={refKey(r)} style={r.expired ? { opacity: 0.55 } : undefined}>
                    <td><input type="checkbox" checked={selectedKeys.has(refKey(r))} onChange={() => toggleClient(r)} aria-label={`Select ${r.name}`} /></td>
                    <td style={{ fontWeight: 600 }}>{r.name}</td>
                    <td style={{ fontSize: '0.8rem' }}>{r.phone || '—'}</td>
                    <td style={{ fontSize: '0.78rem' }}>{r.kind === 'paid' ? (r.expired ? 'Paid · expired' : 'Paid client') : 'Lead'}</td>
                    <td style={{ fontSize: '0.78rem' }}>{r.detail || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div style={{ padding: '4px 20px 6px', fontSize: '0.8rem', fontWeight: 600 }}>
          Selected clients for {pickerSegment || '—'} ({pickerDraft.clients.length})
        </div>
        {pickerDraft.clients.length === 0 ? (
          <div style={{ padding: '6px 20px 20px', color: 'var(--text-muted)', fontSize: '0.82rem' }}>No clients selected yet. Search above and tick the clients.</div>
        ) : (
          <div className="table-responsive">
            <table className="crm-table">
              <thead><tr><th>Client</th><th>Phone</th><th>Type</th><th>Service / Disposition</th><th aria-label="Remove" /></tr></thead>
              <tbody>
                {pickerDraft.clients.map(ref => {
                  const r = byKey.get(refKey(ref));
                  return (
                    <tr key={refKey(ref)} style={r?.expired ? { opacity: 0.55 } : undefined}>
                      <td style={{ fontWeight: 600 }}>{r?.name || '(no longer in the CRM)'}</td>
                      <td style={{ fontSize: '0.8rem' }}>{r?.phone || '—'}</td>
                      <td style={{ fontSize: '0.78rem' }}>{ref.kind === 'paid' ? (r?.expired ? 'Paid · expired (skipped)' : 'Paid client') : 'Lead'}</td>
                      <td style={{ fontSize: '0.78rem' }}>{r?.detail || '—'}</td>
                      <td>
                        <button type="button" className="btn-secondary" aria-label={`Remove ${r?.name || ref.id}`}
                          onClick={() => setDraft(pickerSegment, { clients: pickerDraft.clients.filter(c => refKey(c) !== refKey(ref)) })}
                          style={{ padding: '4px 8px', color: 'var(--status-danger)' }}><Trash2 size={13} /></button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      )}

      {/* ─── Demo Clients (disposition "Give Demo Call") ─── */}
      {can('telegram-demo-clients') && (
      <div className="directory-card" style={{ overflow: 'hidden' }}>
        <div className="directory-toolbar">
          <div className="directory-title-area">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}><Presentation size={18} color="var(--accent)" /> Demo Clients</h3>
            <p>
              Every lead whose disposition is &quot;Give Demo Call&quot;, picked up automatically.
              Each call posted to Bot 4{data?.bot4Segment ? ` (${data.bot4Segment})` : ''} is also sent to these numbers by SMS.
            </p>
          </div>
        </div>
        {demoClients.length === 0 ? (
          <div style={{ padding: '12px 20px 22px', color: 'var(--text-muted)', fontSize: '0.84rem' }}>No lead has the Give Demo Call disposition right now.</div>
        ) : (
          <div className="table-responsive">
            <table className="crm-table">
              <thead><tr><th>Client</th><th>Phone</th><th>Language</th><th>Assigned To</th></tr></thead>
              <tbody>
                {demoClients.map(l => (
                  <tr key={l.id}>
                    <td style={{ fontWeight: 600 }}>{l.contactPerson || l.clientName || '—'}</td>
                    <td style={{ fontSize: '0.8rem' }}>{l.phone || '—'}</td>
                    <td style={{ fontSize: '0.8rem' }}>{l.language || '—'}</td>
                    <td style={{ fontSize: '0.8rem' }}>{l.assignedToName || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      )}

      {can('telegram-trade-broadcasts') && <TradeCallBroadcasts />}
    </div>
  );
};
