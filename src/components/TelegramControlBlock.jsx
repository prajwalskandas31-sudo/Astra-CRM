import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useCRM } from '../context/CRMContext';
import { TradeCallBroadcasts } from './TradeCallBroadcasts';
import { TRADING_SEGMENTS, isTenureOver, PAID_STATUS_EXPIRED, sameSegment } from '../services/serviceTenure';
import { API_BASE_URL, isBackendEnabled, readErrorDetail } from '../services/backendConfig';
import { useShowMore, ShowMoreRow } from '../lib/useShowMore';
import { Send, Search, X, Presentation, CheckSquare, Square } from 'lucide-react';
import { clientDisplayName } from '../lib/clientName';

export { TRADING_SEGMENTS };

const DEMO_DISPOSITION = 'give demo call';

// Disabled on the day the service tenure ends (Paid block "Ends" date): no trade calls, boxes locked
const isExpired = (p) => p.status === PAID_STATUS_EXPIRED || isTenureOver(p);
const norm = (s) => String(s || '').trim().toLowerCase();
// Segment names are compared like the server does (case and spacing ignored: "NSE BSE Equity" = "NSE BSE EQUITY")
const ticked = (p, segment) => Array.isArray(p.segments) && p.segments.some(s => sameSegment(s, segment));

/** A checkbox that can show "some ticked" (indeterminate), for the Select All controls. */
const TriCheckbox = ({ checked, mixed, disabled, onChange, label }) => {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!mixed && !checked; }, [mixed, checked]);
  return (
    <input ref={ref} type="checkbox" className="tg-check" checked={!!checked} disabled={disabled}
      onChange={onChange} aria-label={label} title={label} />
  );
};

/**
 * Telegram Control Block:
 *  - Client Segments: every Paid block client with a checkbox per trading segment (NSE DERIVATIVES, MCX DERIVATIVES,
 *    BSE DERIVATIVES, NSE BSE EQUITY), Select All / Deselect All per segment and for all four. Each segment's bot
 *    sends its calls only to the active clients ticked for it (backend/broadcasts.py recipients()).
 *  - Demo Clients: every lead whose disposition is "Give Demo Call"; each Bot 4 call also goes to them by SMS.
 */
export const TelegramControlBlock = () => {
  const { paidClients = [], leads = [], authToken, hasPermission, togglePaidClientSegment, setPaidClientsSegments } = useCRM();
  // Each sub-block can be switched on or off per user in Feature Access
  const can = (id) => (typeof hasPermission === 'function' ? hasPermission(id) : true);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [search, setSearch] = useState('');

  const load = useCallback(async () => {
    if (!authToken || !isBackendEnabled()) return;
    try {
      const res = await fetch(`${API_BASE_URL}/broadcasts`, { headers: { Authorization: `Bearer ${authToken}` } });
      if (!res.ok) throw new Error(await readErrorDetail(res, `Server returned ${res.status}`));
      setData(await res.json());
      setLoadError('');
    } catch (err) {
      setLoadError(err.message || 'Could not load the bots.');
    }
  }, [authToken]);

  useEffect(() => { load(); }, [load]);

  // The server's "numbers reached" follow the ticks once they have synced (a few seconds)
  const reloadTimer = useRef(null);
  const reloadSoon = () => {
    clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(load, 4000);
  };
  useEffect(() => () => clearTimeout(reloadTimer.current), []);

  // The configured bots' segments (server), else the four standard ones
  const bots = data?.segments || [];
  const segments = bots.length ? bots.map(b => b.segment) : TRADING_SEGMENTS;
  const botFor = (segment) => bots.find(b => b.segment === segment);

  // Every Paid client: active ones first (by name), expired ones greyed at the bottom
  const rows = useMemo(() => {
    const q = norm(search);
    return paidClients
      .map(p => ({ p, expired: isExpired(p), name: clientDisplayName(p) || '—' }))
      .filter(r => !q || norm(r.name).includes(q) || norm(r.p.phone).includes(q) || norm(r.p.serviceName).includes(q))
      .sort((a, b) => (a.expired - b.expired) || a.name.localeCompare(b.name));
  }, [paidClients, search]);
  const activeIds = useMemo(() => rows.filter(r => !r.expired).map(r => r.p.id), [rows]);
  const activeRows = rows.filter(r => !r.expired);
  const more = useShowMore(rows);

  const countFor = (segment) => activeRows.filter(r => ticked(r.p, segment)).length;
  const allOn = activeRows.length > 0 && segments.every(seg => countFor(seg) === activeRows.length);
  const anyOn = segments.some(seg => countFor(seg) > 0);

  const setColumn = (segment, on) => { setPaidClientsSegments(activeIds, [segment], on); reloadSoon(); };
  const setAll = (on) => { setPaidClientsSegments(activeIds, segments, on); reloadSoon(); };
  const toggle = (id, segment) => { togglePaidClientSegment(id, segment); reloadSoon(); };

  const demoClients = useMemo(() => leads.filter(l => norm(l.disposition) === DEMO_DISPOSITION), [leads]);
  const scopeNote = search ? ` the ${activeRows.length} listed` : '';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* ─── Client Segments: one checkbox per client per segment ─── */}
      {can('telegram-segments') && (
      <div className="directory-card" style={{ overflow: 'hidden' }}>
        <div className="directory-toolbar" style={{ flexWrap: 'wrap', gap: '12px' }}>
          <div className="directory-title-area">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <Send size={18} color="var(--accent)" /> Telegram Control Block
            </h3>
            <p>
              Tick the segments each Paid client gets trade calls for. Each segment&apos;s bot sends only to the clients ticked
              for it; expired clients never get calls.{data?.bot4Segment ? ` Bot 4 (${data.bot4Segment}) also sends to the Demo Clients below.` : ''}
            </p>
          </div>
          <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
            <button type="button" className="btn-primary" disabled={!activeRows.length || allOn} onClick={() => setAll(true)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', fontSize: '0.8rem' }}
              title={`Tick all four segments for${scopeNote || ' every active'} client${search ? 's' : ''}`}>
              <CheckSquare size={14} /> Select All
            </button>
            <button type="button" className="btn-secondary" disabled={!anyOn} onClick={() => setAll(false)}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', fontSize: '0.8rem' }}
              title={`Untick all four segments for${scopeNote || ' every active'} client${search ? 's' : ''}`}>
              <Square size={14} /> Deselect All
            </button>
          </div>
        </div>
        {loadError && <div style={{ padding: '0 20px 10px', color: 'var(--status-danger)', fontSize: '0.82rem' }}>{loadError}</div>}

        <div className="paid-filters">
          <div style={{ position: 'relative', flex: '1 1 240px' }}>
            <Search size={14} style={{ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
            <input type="text" placeholder="Search by client, phone or service..." value={search} onChange={e => setSearch(e.target.value)}
              aria-label="Search Paid clients"
              style={{ paddingLeft: '32px', paddingRight: search ? '32px' : '12px', width: '100%', fontSize: '0.83rem', height: '36px', boxSizing: 'border-box' }} />
            {search && (
              <button type="button" onClick={() => setSearch('')} aria-label="Clear search" style={{ position: 'absolute', right: '8px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: '2px', lineHeight: 1 }}>
                <X size={13} />
              </button>
            )}
          </div>
          <span style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            {activeRows.length} active · {rows.length - activeRows.length} expired{search ? ' (filtered)' : ''}
          </span>
        </div>

        <div className="table-responsive">
          <table className="crm-table tg-matrix">
            <thead>
              <tr>
                <th>Client</th>
                <th>Service</th>
                {segments.map(seg => {
                  const n = countFor(seg);
                  const bot = botFor(seg);
                  return (
                    <th key={seg} className="tg-seg-head">
                      <label>
                        <TriCheckbox checked={activeRows.length > 0 && n === activeRows.length} mixed={n > 0}
                          disabled={!activeRows.length} onChange={e => setColumn(seg, e.target.checked)}
                          label={`${n === activeRows.length && n > 0 ? 'Deselect' : 'Select'} all for ${seg}`} />
                        <span>{seg}</span>
                      </label>
                      <small>
                        {n}/{activeRows.length} ticked
                        {bot && ` · ${bot.activeClients} reached${bot.botUsername ? ` · @${bot.botUsername}` : ''}`}
                        {bot && !bot.running && <span className="tg-bot-off"> · bot offline</span>}
                      </small>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr><td colSpan={2 + segments.length} style={{ textAlign: 'center', padding: '22px', color: 'var(--text-muted)' }}>
                  {search ? 'No Paid client matches that search.' : 'No clients in the Paid block yet.'}
                </td></tr>
              ) : more.visible.map(({ p, expired, name }) => (
                <tr key={p.id} className={expired ? 'tg-expired' : undefined}>
                  <td>
                    <div style={{ fontWeight: 600 }}>{name}{expired && <span className="tg-expired-tag">Expired</span>}</div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>{p.phone || 'No phone'}</div>
                  </td>
                  <td style={{ fontSize: '0.78rem' }}>
                    {p.serviceName || '—'}
                    <div style={{ color: 'var(--text-muted)' }}>{p.serviceTenure || ''}</div>
                  </td>
                  {segments.map(seg => (
                    <td key={seg} className="tg-seg-cell">
                      <input type="checkbox" className="tg-check" checked={ticked(p, seg)} disabled={expired}
                        onChange={() => toggle(p.id, seg)} aria-label={`${seg} for ${name}`}
                        title={expired ? 'Service expired: no calls' : `${ticked(p, seg) ? 'Stop' : 'Send'} ${seg} calls to ${name}`} />
                    </td>
                  ))}
                </tr>
              ))}
              <ShowMoreRow more={more} />
            </tbody>
          </table>
        </div>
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
