/**
 * Shared list controls: a filter bar (date range + dropdowns) and a pager with a page-size choice.
 * Long lists render one page at a time, so a block with hundreds of rows stays quick.
 */
import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, X, CalendarRange, RotateCcw } from 'lucide-react';

export const PAGE_SIZES = [50, 100, 150];

/** YYYY-MM-DD of any date-ish value ('2026-12-17', '17/12/2026', ISO time, Date), or '' when unreadable. */
const localDay = (d) => (Number.isNaN(d.getTime()) ? ''
  : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);

export const dayOf = (value) => {
  if (!value) return '';
  if (value instanceof Date) return localDay(value);
  const s = String(value).trim();
  // A full timestamp: the day it was where the user is (India), not in UTC
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s) && /(Z|[+-]\d{2}:?\d{2})$/.test(s)) return localDay(new Date(s));
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return localDay(new Date(s));
};

/** True when the day is inside [from, to] (either end may be empty). A row with no date is kept only when no range is set. */
export const inDayRange = (value, from, to) => {
  if (!from && !to) return true;
  const day = dayOf(value);
  if (!day) return false;
  return (!from || day >= from) && (!to || day <= to);
};

/**
 * Page through a list. The page goes back to 1 whenever resetKey changes (a new filter or search).
 * Returns { page, pageSize, pageCount, total, pageItems, setPage, setPageSize, start }.
 */
export const usePagination = (items, resetKey = '', initialSize = PAGE_SIZES[0]) => {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialSize);
  const total = items?.length || 0;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  useEffect(() => { setPage(1); }, [resetKey]);
  useEffect(() => { if (page > pageCount) setPage(pageCount); }, [page, pageCount]);
  const start = (Math.min(page, pageCount) - 1) * pageSize;
  const pageItems = useMemo(() => (items || []).slice(start, start + pageSize), [items, start, pageSize]);
  const setPageSize = (size) => { setPageSizeState(Number(size) || PAGE_SIZES[0]); setPage(1); };
  return { page: Math.min(page, pageCount), pageSize, pageCount, total, pageItems, setPage, setPageSize, start };
};

/** "Rows per page" + "1–50 of 312" + previous / next. Hidden when the list is empty. */
export const TablePager = ({ pager, label = 'records' }) => {
  const { page, pageSize, pageCount, total, setPage, setPageSize, start } = pager;
  if (!total) return null;
  return (
    <div className="lc-pager" role="navigation" aria-label="Pages">
      <label className="lc-pager-size">
        Rows per page
        <select value={pageSize} onChange={e => setPageSize(e.target.value)} aria-label="Rows per page">
          {PAGE_SIZES.map(n => <option key={n} value={n}>{n}</option>)}
        </select>
      </label>
      <span className="lc-pager-count">
        <strong>{start + 1}–{Math.min(start + pageSize, total)}</strong> of <strong>{total.toLocaleString('en-IN')}</strong> {label}
      </span>
      <div className="lc-pager-nav">
        <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} aria-label="Previous page"><ChevronLeft size={15} /></button>
        <span>Page {page} of {pageCount}</span>
        <button type="button" disabled={page >= pageCount} onClick={() => setPage(page + 1)} aria-label="Next page"><ChevronRight size={15} /></button>
      </div>
    </div>
  );
};

/** A From–To date pair in one field. */
export const DateRangeFilter = ({ label = 'Date', from, to, onChange, id }) => {
  const on = !!(from || to);
  const labelId = `${id || label.replace(/\W+/g, '-').toLowerCase()}-label`;
  return (
    <div className="lc-field lc-field-date">
      <span className="lc-label" id={labelId}><CalendarRange size={12} /> {label}</span>
      <div className={`ws-date-range ${on ? 'is-filtered' : ''}`} role="group" aria-labelledby={labelId}>
        <input type="date" value={from || ''} max={to || undefined} onChange={e => onChange(e.target.value, to)} aria-label={`${label} from`} />
        <span className="ws-date-sep">to</span>
        <input type="date" value={to || ''} min={from || undefined} onChange={e => onChange(from, e.target.value)} aria-label={`${label} to`} />
        {on && (
          <button type="button" className="ws-date-clear" onClick={() => onChange('', '')} title="Clear the dates" aria-label="Clear dates">
            <X size={14} />
          </button>
        )}
      </div>
    </div>
  );
};

/** A labelled dropdown; options are [{value, label}] or plain strings. The first option is "All". */
export const SelectFilter = ({ label, value, onChange, options, allLabel = 'All' }) => (
  <label className={`lc-field ${value ? 'is-filtered' : ''}`}>
    <span className="lc-label">{label}</span>
    <select value={value} onChange={e => onChange(e.target.value)}>
      <option value="">{allLabel}</option>
      {options.map(o => {
        const opt = typeof o === 'string' ? { value: o, label: o } : o;
        return <option key={opt.value} value={opt.value}>{opt.label}</option>;
      })}
    </select>
  </label>
);

/** The row of filters, with a "Clear filters" button once any is set and a count of matches. */
export const FilterBar = ({ children, active, onClear, shown, total, noun = 'records' }) => (
  <div className="lc-bar">
    <div className="lc-bar-fields">{children}</div>
    <div className="lc-bar-side">
      {typeof shown === 'number' && (
        <span className="lc-bar-count">{active ? `${shown.toLocaleString('en-IN')} of ${(total ?? shown).toLocaleString('en-IN')} ${noun}` : `${(total ?? shown).toLocaleString('en-IN')} ${noun}`}</span>
      )}
      {active && (
        <button type="button" className="lc-bar-clear" onClick={onClear}><RotateCcw size={13} /> Clear filters</button>
      )}
    </div>
  </div>
);
