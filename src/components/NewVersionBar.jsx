import React, { useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';

const CHECK_MS = 5 * 60 * 1000;
const MIN_GAP_MS = 60 * 1000;   // switching back and forth between tabs does not check every time

const ENTRY_RE = /assets\/app-[\w-]+\.js/;

/** The entry file this tab is running (its name changes with every build), or null on the dev server. */
const runningEntry = () => {
  for (const s of document.querySelectorAll('script[type="module"][src]')) {
    const m = ENTRY_RE.exec(s.getAttribute('src'));
    if (m) return m[0];
  }
  return null;
};

/**
 * True once the server has a different build from the one this tab is running. A tab left open keeps running
 * the old code after a deploy: on 23 Dec 2026 old tabs still made 86% of prod's full downloads an hour after
 * the fix for them went live. index.html is served no-cache and names the current entry file, so comparing
 * that name needs no build step or backend call.
 */
const useNewVersion = () => {
  const [available, setAvailable] = useState(false);

  useEffect(() => {
    const mine = runningEntry();
    if (!mine || available) return undefined;
    let stopped = false;
    let last = Date.now();
    const check = async () => {
      if (document.hidden || Date.now() - last < MIN_GAP_MS) return;
      last = Date.now();
      try {
        // The query keeps these apart from real page opens in the access log
        const res = await fetch(`${import.meta.env.BASE_URL}?version-check`, { cache: 'no-cache' });
        if (!res.ok) return;
        const served = ENTRY_RE.exec(await res.text());
        // No entry file in the answer (a proxy or maintenance page) is not a new version
        if (!stopped && served && served[0] !== mine) setAvailable(true);
      } catch { /* offline or mid-deploy: the next check tries again */ }
    };
    const timer = setInterval(check, CHECK_MS);
    document.addEventListener('visibilitychange', check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, [available]);

  return available;
};

/** "New version available" bar. It never reloads by itself: someone may be halfway through a form.
 *  paused: changes have not reached the server yet, so a reload now could lose them. */
export const NewVersionBar = ({ paused }) => {
  const available = useNewVersion();
  if (!available || paused) return null;
  return (
    <div role="status" aria-live="polite" className="no-print" style={{
      position: 'fixed', bottom: '16px', left: '50%', transform: 'translateX(-50%)', zIndex: 900,
      width: 'max-content', maxWidth: 'calc(100vw - 32px)', padding: '10px 14px', borderRadius: '10px',
      boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap',
      fontSize: '0.85rem', fontWeight: 600, background: '#1d4ed8', color: '#fff',
    }}>
      <span>A new version of the CRM is available. Finish what you are typing, then reload.</span>
      <button type="button" onClick={() => window.location.reload()} style={{
        display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '6px 12px', borderRadius: '6px',
        border: 'none', background: '#fff', color: '#1d4ed8', fontWeight: 700, cursor: 'pointer',
      }}>
        <RefreshCw size={14} aria-hidden="true" /> Reload now
      </button>
    </div>
  );
};
