import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Loader2 } from 'lucide-react';

/**
 * A progress pop-up for work that takes more than a moment (bulk upload, allocation, bulk reassign/delete…),
 * so nobody thinks the system is stuck. It opens when the work starts, says what is happening, fills a bar
 * (or runs an animated one when the size of the work is not known) and closes by itself when the work ends.
 *
 *   const { startProgress } = useProgress();
 *   const task = startProgress({ title: 'Uploading leads', message: 'Checking for duplicates…', total: 5000, unit: 'rows' });
 *   task.update(2000);                 // or task.update(2000, 'new message', newTotal)
 *   task.finish('Upload complete');    // shows 100% and a tick for a moment, then closes
 *   task.close();                      // closes at once (on an error; safe to call after finish)
 *
 * A task that is never finished or closed would keep the pop-up open, so callers put close() in a finally.
 */

const ProgressContext = createContext(null);
const DONE_LINGER_MS = 900;         // how long the finished state stays up, so the user sees it completed
const MIN_VISIBLE_MS = 400;         // a very quick task still shows long enough not to look like a flicker

const fmtNum = (n) => Number(n || 0).toLocaleString();
const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(s % 60).padStart(2, '0')} s`;
};

export const ProgressProvider = ({ children }) => {
  // Several tasks may overlap; the newest one is shown, older ones come back when it closes
  const [tasks, setTasks] = useState([]);
  const timers = useRef(new Map());

  const patch = useCallback((id, change) => {
    setTasks(prev => prev.map(t => (t.id === id ? { ...t, ...change } : t)));
  }, []);

  const remove = useCallback((id) => {
    clearTimeout(timers.current.get(id));
    timers.current.delete(id);
    setTasks(prev => prev.filter(t => t.id !== id));
  }, []);

  const startProgress = useCallback(({ title, message = '', total = 0, unit = '' } = {}) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const startedAt = Date.now();
    setTasks(prev => [...prev, { id, title, message, total, unit, done: 0, startedAt, finished: false, firstAt: 0, firstDone: 0 }]);
    let ended = false;
    const later = (fn, ms) => {
      clearTimeout(timers.current.get(id));
      timers.current.set(id, setTimeout(fn, ms));
    };
    return {
      update(done, message, total) {
        if (ended) return;
        const change = { done: Math.max(0, Number(done) || 0), lastAt: Date.now() };
        if (message !== undefined && message !== null) change.message = message;
        if (total !== undefined && total !== null) change.total = total;
        setTasks(prev => prev.map(t => {
          if (t.id !== id) return t;
          const first = !t.firstAt && change.done > 0 ? { firstAt: change.lastAt, firstDone: change.done } : {};
          return { ...t, ...change, ...first };
        }));
      },
      setMessage(message) {
        if (!ended) patch(id, { message });
      },
      finish(message) {
        if (ended) return;
        ended = true;
        setTasks(prev => prev.map(t => (t.id === id
          ? { ...t, finished: true, done: t.total || t.done, message: message || 'Done' }
          : t)));
        later(() => remove(id), Math.max(DONE_LINGER_MS, MIN_VISIBLE_MS - (Date.now() - startedAt)));
      },
      close() {
        if (ended) {
          return;   // already finishing: let the "done" state show and close on its own
        }
        ended = true;
        const shown = Date.now() - startedAt;
        if (shown >= MIN_VISIBLE_MS) remove(id);
        else later(() => remove(id), MIN_VISIBLE_MS - shown);
      },
    };
  }, [patch, remove]);

  const active = tasks.length ? tasks[tasks.length - 1] : null;
  const busy = tasks.some(t => !t.finished);

  // Closing or reloading the tab in the middle of an upload would cut it short: the browser asks first
  useEffect(() => {
    if (!busy) return undefined;
    const warn = (e) => { e.preventDefault(); e.returnValue = ''; return ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  // The value never changes, so progress updates re-render only the pop-up, never the screens that use it
  // (a 300,000-lead screen re-rendering every second blocked the browser for seconds at a time)
  const value = useMemo(() => ({ startProgress }), [startProgress]);

  return (
    <ProgressContext.Provider value={value}>
      {children}
      {active && <ProgressDialog task={active} />}
    </ProgressContext.Provider>
  );
};

const ProgressDialog = ({ task }) => {
  const { title, message, total, unit, done, startedAt, finished, firstAt, firstDone } = task;
  // Elapsed time and the estimate move once a second; only this small dialog re-renders for it
  const [, setTick] = useState(0);
  useEffect(() => {
    if (finished) return undefined;
    const t = setInterval(() => setTick(n => n + 1), 1000);
    return () => clearInterval(t);
  }, [task.id, finished]);
  const known = total > 0;
  const pct = finished ? 100 : known ? Math.min(100, Math.floor((done / total) * 100)) : null;
  const elapsed = Date.now() - startedAt;
  // The estimate uses the pace since the first part finished (the first part includes the start-up),
  // so it needs two progress reports and shows nothing until then rather than a wild guess
  const paced = firstAt ? done - firstDone : 0;
  const eta = !finished && known && paced > 0 && done < total
    ? ((Date.now() - firstAt) / paced) * (total - done) : null;

  return (
    <div className="progress-popup-backdrop" data-testid="progress-popup">
      <div className="progress-popup" role="dialog" aria-modal="true" aria-labelledby="progress-popup-title" aria-describedby="progress-popup-message">
        <div className="progress-popup-head">
          {finished
            ? <CheckCircle2 size={22} color="#10b981" aria-hidden="true" />
            : <Loader2 size={22} className="progress-popup-spin" aria-hidden="true" />}
          <h3 id="progress-popup-title">{title}</h3>
        </div>
        <p id="progress-popup-message" className="progress-popup-message" aria-live="polite">{message}</p>
        <div
          className={`progress-popup-track${known || finished ? '' : ' progress-popup-indeterminate'}`}
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
          aria-valuetext={pct === null ? 'Working' : `${pct}%`}
        >
          <div
            className={`progress-popup-fill${finished ? ' progress-popup-fill-done' : ''}`}
            style={known || finished ? { width: `${pct}%` } : undefined}
          />
        </div>
        <div className="progress-popup-meta">
          <span>
            {known ? `${fmtNum(Math.min(done, total))} of ${fmtNum(total)}${unit ? ` ${unit}` : ''}` : finished ? '' : 'Working…'}
            {pct !== null && known ? ` · ${pct}%` : ''}
          </span>
          <span>{finished ? `Took ${fmtDuration(elapsed)}` : eta !== null ? `About ${fmtDuration(eta)} left` : `${fmtDuration(elapsed)} so far`}</span>
        </div>
        {!finished && <p className="progress-popup-note">Please keep this page open. This closes by itself when it is done.</p>}
      </div>
    </div>
  );
};

const NOOP_TASK = { update() {}, setMessage() {}, finish() {}, close() {} };

export const useProgress = () => useContext(ProgressContext) || { startProgress: () => NOOP_TASK };

/** Lets the browser paint (the pop-up) before a stretch of work that blocks the page, such as reading a big file. */
export const nextPaint = () => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0)));
