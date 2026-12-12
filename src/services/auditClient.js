/**
 * Audit Logs, browser side: screens opened, files downloaded and pages printed never reach the server on their own,
 * so they are reported here. Everything saved is logged by the server itself (backend/audit.py).
 * Fire-and-forget: a failed report never gets in the user's way.
 */
import { API_BASE_URL, isBackendEnabled } from './backendConfig';

let currentScreen = '';

export const setAuditScreen = (screen) => { currentScreen = screen || ''; };

const post = (path, body) => {
  const token = localStorage.getItem('crm_token');
  if (!token || !isBackendEnabled()) return;
  try {
    fetch(`${API_BASE_URL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}` },
      body: JSON.stringify(body || {}),
      keepalive: true
    }).catch(() => {});
  } catch { /* never block the user */ }
};

export const logAuditEvent = (action, screen, detail = '') =>
  post('/audit/event', { action, screen: String(screen || '').slice(0, 120), detail: String(detail || '').slice(0, 500) });

/** Tell the server this session is signing out (before the token is forgotten). */
export const logSignOut = () => post('/auth/logout');

/** Downloads (every file save goes through an <a download> click) and printing, from any screen. */
export const installAuditHooks = () => {
  if (typeof window === 'undefined' || window.__crmAuditHooks) return;
  window.__crmAuditHooks = true;
  let last = { name: '', at: 0 };
  const noteDownload = (a) => {
    const attr = a.getAttribute && a.getAttribute('download');
    if (attr === null || attr === undefined) return;
    const name = (attr || String(a.href || '').split(/[/?#]/).filter(Boolean).pop() || 'file').slice(0, 200);
    const now = Date.now();
    if (last.name === name && now - last.at < 2000) return;   // the same click seen twice
    last = { name, at: now };
    logAuditEvent('download', currentScreen, name);
  };
  const originalClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function patchedClick(...args) {
    try { noteDownload(this); } catch { /* ignore */ }
    return originalClick.apply(this, args);
  };
  document.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[download]') : null;
    if (a) noteDownload(a);
  }, true);
  const originalPrint = window.print;
  window.print = function patchedPrint(...args) {
    logAuditEvent('client', currentScreen, 'Printed the page');
    return originalPrint.apply(this, args);
  };
};
