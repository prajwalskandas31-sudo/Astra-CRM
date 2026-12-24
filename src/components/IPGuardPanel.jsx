import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ShieldCheck, ShieldOff, ShieldAlert, Globe, Plus, Trash2, RefreshCw, Search, Power } from 'lucide-react';
import { backendFetch } from '../services/leegalityService';
import { confirmAsync } from './ConfirmDialog';

// IP Guard Management, kept on the server (backend/ip_guard.py). A user with a registered address may sign in and
// use the CRM only from it, at once; the switch decides whether users with NO address are blocked too. The Super
// Admin is never checked.
const fmt = (iso) => (iso ? new Date(iso.endsWith('Z') || iso.includes('+') ? iso : `${iso}Z`)
  .toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');

const pill = (color) => ({
  fontSize: '0.7rem', fontWeight: 700, padding: '2px 8px', borderRadius: '999px', whiteSpace: 'nowrap',
  background: `${color}15`, color, border: `1px solid ${color}30`
});

export function IPGuardPanel({ users = [], showToast }) {
  const [state, setState] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null);
  const [ipInput, setIpInput] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [query, setQuery] = useState('');
  const toastRef = useRef(showToast);   // a ref, so a new showToast each render never re-runs the initial load
  toastRef.current = showToast;

  const call = useCallback(async (path = '', options = {}) => {
    setBusy(true);
    try {
      const res = await backendFetch(`/ip-guard${path}`, options);
      const body = await res.json();
      setState(body);
      setError('');
      return body;
    } catch (e) {
      const message = e.message || 'Could not reach IP Guard on the server.';
      setError(message);
      // A refused change (e.g. a local 192.168.x.x address) is shown next to where the Super Admin is working too
      if (options.method && options.method !== 'GET') toastRef.current?.(message, 'error');
      return null;
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { call(); }, [call]);

  const rows = useMemo(() => {
    if (!state) return [];
    const byId = new Map(state.users.map(r => [r.userId, r]));
    const q = query.trim().toLowerCase();
    return users
      .filter(u => u.status === 'Active' && byId.has(u.id) && !byId.get(u.id).exempt)
      .filter(u => !q || `${u.name} ${u.email} ${u.role} ${(byId.get(u.id).ips || []).map(e => e.ip).join(' ')}`.toLowerCase().includes(q))
      .map(u => ({ user: u, ...byId.get(u.id) }))
      .sort((a, b) => (a.ips.length > 0) - (b.ips.length > 0) || a.user.name.localeCompare(b.user.name));
  }, [state, users, query]);

  if (!state) {
    return (
      <div style={{ fontSize: '0.82rem', color: error ? '#ef4444' : 'var(--text-muted)', padding: '8px 0' }}>
        {error || 'Loading IP Guard…'}
      </div>
    );
  }

  const unregistered = state.unregisteredActiveUsers.length;
  const lastSeenReady = rows.filter(r => !r.ips.length && r.lastSeenIP).length;

  const toggleEnforcement = async () => {
    if (!state.enforced) {
      const warn = unregistered
        ? `${unregistered} active user${unregistered === 1 ? ' has' : 's have'} no registered IP and will be refused at once (signed out if online). `
        : '';
      if (!(await confirmAsync(`${warn}Block every user who has no registered IP? Users with an IP are already restricted to it. The Super Admin is never blocked.`,
        { danger: unregistered > 0, confirmLabel: 'Turn ON' }))) return;
    } else if (!(await confirmAsync('Stop blocking users who have no registered IP? They will be able to sign in from any IP. Users with a registered IP stay restricted to it.', { danger: true, confirmLabel: 'Turn OFF' }))) {
      return;
    }
    const body = await call('/settings', { method: 'PUT', body: JSON.stringify({ enforced: !state.enforced }) });
    if (body) showToast?.(body.enforced ? 'Users with no registered IP are now blocked.' : 'Users with no registered IP can sign in from anywhere again.', body.enforced ? 'success' : 'info');
  };

  const addIP = async (u, ip, label) => {
    const value = (ip || '').trim();
    if (!value) return;
    const body = await call(`/users/${encodeURIComponent(u.id)}/ips`, { method: 'POST', body: JSON.stringify({ ip: value, label: label || '' }) });
    if (body) {
      showToast?.(`${value} registered. ${u.name} can now sign in only from their registered IP(s); a session elsewhere is signed out.`, 'success');
      setIpInput('');
      setLabelInput('');
    }
  };

  const removeIP = async (u, ip) => {
    const all = ip === undefined;
    if (!(await confirmAsync(all ? `Remove ALL registered IPs for ${u.name}?${state.enforced ? ' They will be blocked until a new IP is registered.' : ' They will be able to sign in from any IP.'}`
      : `Remove ${ip} for ${u.name}?`, { danger: true, confirmLabel: 'Remove' }))) return;
    const qs = all ? '' : `?ip=${encodeURIComponent(ip)}`;
    const body = await call(`/users/${encodeURIComponent(u.id)}/ips${qs}`, { method: 'DELETE' });
    if (body) showToast?.(all ? `All IPs removed for ${u.name}.` : `${ip} removed for ${u.name}.`, 'info');
  };

  const registerLastSeen = async () => {
    if (!(await confirmAsync(`Register the last sign-in IP of ${lastSeenReady} user${lastSeenReady === 1 ? '' : 's'} who have none registered yet?`,
      { confirmLabel: 'Register' }))) return;
    const body = await call('/register-last-seen', { method: 'POST' });
    if (body) showToast?.(`Registered ${body.added} user${body.added === 1 ? '' : 's'}' last sign-in IP.`, 'success');
  };

  const inputStyle = { fontSize: '0.78rem', padding: '6px 10px', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-color)', backgroundColor: 'var(--bg-input)', color: 'var(--text-primary)' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* Enforcement switch */}
      <div style={{
        display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap', padding: '12px 14px', borderRadius: 'var(--radius-md)',
        border: `1px solid ${state.enforced ? '#10b98140' : '#f59e0b40'}`, background: state.enforced ? '#10b98110' : '#f59e0b10'
      }}>
        {state.enforced ? <ShieldCheck size={20} color="#10b981" /> : <ShieldAlert size={20} color="#f59e0b" />}
        <div style={{ flex: 1, minWidth: '220px' }}>
          <div style={{ fontWeight: 700, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
            Block users with no IP: {state.enforced ? 'ON' : 'OFF'}
          </div>
          <div style={{ fontSize: '0.76rem', color: 'var(--text-secondary)' }}>
            Users with a registered IP can sign in and work only from it, as soon as it is added; a session moved to another IP is signed out.{' '}
            {state.enforced
              ? 'Users with no registered IP are refused.'
              : 'Users with no registered IP can still sign in from anywhere. Register everyone\'s IP, then turn this on.'}
            {state.updatedAt && <> · Changed {fmt(state.updatedAt)}{state.updatedBy ? ` by ${state.updatedBy}` : ''}</>}
          </div>
        </div>
        <button type="button" className={state.enforced ? 'btn-secondary' : 'btn-primary'} disabled={busy} onClick={toggleEnforcement}
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.8rem', padding: '7px 14px' }}>
          <Power size={14} /> Turn {state.enforced ? 'OFF' : 'ON'}
        </button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
          <Globe size={12} /> Your IP: <code style={{ color: 'var(--accent-primary)', fontWeight: 700 }}>{state.yourIP || 'unknown'}</code>
        </span>
        <span>· Super Admins are exempt</span>
        <span>· Register the user's <strong>public</strong> IPv4 address (the "Last signed in from" address), not the 192.168.x.x shown by ipconfig</span>
        {unregistered > 0 && <span style={pill('#f59e0b')}>{unregistered} without an IP</span>}
        <div style={{ flex: 1 }} />
        {lastSeenReady > 0 && (
          <button type="button" className="btn-secondary" disabled={busy} onClick={registerLastSeen}
            style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.76rem', padding: '6px 12px' }}
            title="For users with no IP yet, register the IP they last signed in from">
            <Plus size={13} /> Register last sign-in IPs ({lastSeenReady})
          </button>
        )}
        <button type="button" className="btn-secondary" disabled={busy} onClick={() => call()} title="Reload"
          style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.76rem', padding: '6px 10px' }}>
          <RefreshCw size={13} />
        </button>
      </div>

      {error && <div style={{ fontSize: '0.78rem', color: '#ef4444' }}>{error}</div>}

      <div className="search-input-wrapper" style={{ maxWidth: '320px' }}>
        <Search className="search-icon" size={14} />
        <input type="search" placeholder="Search user or IP…" value={query} onChange={e => setQuery(e.target.value)}
          style={{ paddingLeft: '32px', height: '34px', fontSize: '0.82rem' }} aria-label="Search users or IPs" />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
        {rows.length === 0 && <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>No users match.</div>}
        {rows.map(r => {
          const u = r.user;
          const isOpen = open === u.id;
          const status = r.ips.length
            ? pill('#10b981')
            : pill(state.enforced ? '#ef4444' : '#f59e0b');
          return (
            <div key={u.id} style={{ border: '1px solid var(--border-subtle)', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
              <button type="button" onClick={() => { setOpen(isOpen ? null : u.id); setIpInput(''); setLabelInput(''); }}
                style={{ all: 'unset', boxSizing: 'border-box', width: '100%', display: 'flex', alignItems: 'center', gap: '10px', padding: '10px 14px', cursor: 'pointer', background: 'var(--bg-surface)' }}
                aria-expanded={isOpen}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontWeight: 600, fontSize: '0.85rem', color: 'var(--text-primary)' }}>
                    {u.name} <span style={{ fontSize: '0.73rem', color: 'var(--text-muted)', fontWeight: 400 }}>({u.role})</span>
                  </div>
                  <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {u.email}
                    {r.lastBlockedIP && r.lastBlockedAt && (!r.lastSeenAt || r.lastBlockedAt > r.lastSeenAt) &&
                      <span style={{ color: '#ef4444' }}> · refused from {r.lastBlockedIP} ({fmt(r.lastBlockedAt)})</span>}
                  </div>
                </div>
                <span style={status}>
                  {r.ips.length ? `Restricted · ${r.ips.length} IP${r.ips.length > 1 ? 's' : ''}` : (state.enforced ? 'No IP · Blocked' : 'No IP · Not restricted')}
                </span>
              </button>

              {isOpen && (
                <div style={{ padding: '12px 14px', borderTop: '1px solid var(--border-subtle)', background: 'var(--bg-app)', display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {r.ips.length === 0 ? (
                    <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
                      No IP registered. {state.enforced ? 'This user cannot sign in until one is added.' : 'This user can sign in from any IP until one is added.'}
                    </div>
                  ) : r.ips.map(e => (
                    <div key={e.ip} style={{ display: 'flex', alignItems: 'center', gap: '10px', padding: '6px 10px', background: 'var(--bg-surface)', borderRadius: 'var(--radius-sm)', border: '1px solid var(--border-subtle)', fontSize: '0.78rem' }}>
                      <code style={{ fontWeight: 700, color: 'var(--accent-primary)', minWidth: '130px' }}>{e.ip}</code>
                      <span style={{ color: 'var(--text-secondary)', flex: 1 }}>{e.label}</span>
                      <span style={{ color: 'var(--text-muted)' }}>{fmt(e.addedAt)}{e.addedBy ? ` · ${e.addedBy}` : ''}</span>
                      <button type="button" onClick={() => removeIP(u, e.ip)} disabled={busy} title={`Remove ${e.ip}`} aria-label={`Remove ${e.ip}`}
                        style={{ border: 0, background: 'transparent', color: '#ef4444', cursor: 'pointer', display: 'inline-flex', padding: '2px' }}>
                        <Trash2 size={14} />
                      </button>
                    </div>
                  ))}

                  {r.lastSeenIP && (
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)' }}>
                      Last signed in from <code>{r.lastSeenIP}</code> · {fmt(r.lastSeenAt)}
                    </div>
                  )}

                  <form onSubmit={(ev) => { ev.preventDefault(); addIP(u, ipInput, labelInput); }} style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <input type="text" placeholder="Public IPv4 or range, e.g. 203.0.113.5 or 203.0.113.0/28" value={ipInput}
                      onChange={e => setIpInput(e.target.value)} style={{ ...inputStyle, flex: '2 1 220px' }} aria-label={`IP for ${u.name}`} />
                    <input type="text" placeholder="Label (optional), e.g. Office" value={labelInput} maxLength={120}
                      onChange={e => setLabelInput(e.target.value)} style={{ ...inputStyle, flex: '1 1 140px' }} aria-label="Label" />
                    <button type="submit" className="btn-secondary" disabled={busy || !ipInput.trim()}
                      style={{ fontSize: '0.76rem', padding: '6px 12px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                      <Plus size={13} /> Add
                    </button>
                    {r.lastSeenIP && !r.ips.some(e => e.ip === r.lastSeenIP) && (
                      <button type="button" className="btn-secondary" disabled={busy} onClick={() => addIP(u, r.lastSeenIP, 'Last sign-in address')}
                        style={{ fontSize: '0.76rem', padding: '6px 12px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                        <Globe size={13} /> Add last sign-in IP
                      </button>
                    )}
                    {r.lastBlockedIP && !r.ips.some(e => e.ip === r.lastBlockedIP) && r.lastBlockedIP !== r.lastSeenIP && (
                      <button type="button" className="btn-secondary" disabled={busy} onClick={() => addIP(u, r.lastBlockedIP, 'Refused address, approved by Super Admin')}
                        style={{ fontSize: '0.76rem', padding: '6px 12px', display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
                        <ShieldCheck size={13} /> Allow {r.lastBlockedIP}
                      </button>
                    )}
                  </form>

                  {r.ips.length > 0 && (
                    <button type="button" onClick={() => removeIP(u)} disabled={busy}
                      style={{ alignSelf: 'flex-start', display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px', fontSize: '0.76rem', fontWeight: 600, border: '1px solid #ef444440', borderRadius: 'var(--radius-sm)', background: '#ef444410', color: '#ef4444', cursor: 'pointer' }}>
                      <ShieldOff size={13} /> Remove all IPs for {u.name}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
