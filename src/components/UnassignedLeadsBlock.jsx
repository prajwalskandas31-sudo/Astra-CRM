import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Inbox, RefreshCw, Search, X, UserCheck, FileSpreadsheet, CheckSquare, Square, Loader2, ChevronDown, Users } from 'lucide-react';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { useProgress } from './ProgressPopup';
import { confirmAsync } from './ConfirmDialog';
import { FilterBar, SelectFilter, DateRangeFilter, TablePager, PAGE_SIZES } from './ListControls';
import { buildDescendants, norm } from '../lib/teamScope';
import '../styles/dashboard.css';   // its .lc-* filter/pager and .ul-* styles (also when this block is opened first)

/**
 * Leads > Unassigned Leads. Every uploaded lead nobody has yet, file by file, read from the server a page at a
 * time (the pool holds 100,000+ leads, so browsers never download it whole). Pick leads on this page or every
 * lead matching the filters, choose a person from a searchable list (narrowed by branch, manager, team,
 * employee or executive), and assign. The server re-checks each lead is still unassigned (backend/main.py).
 */

const MANAGER_ROLES = new Set(['Manager', 'Super Manager']);
const TEAM_LEAD_ROLES = new Set(['Team Leader', 'Team Lead']);
const HIDDEN_ROLES = new Set(['Dev Super Admin']);
const MAX_RESULTS = 60;

const fmtDay = (day) => {
  if (!day) return '—';
  const d = new Date(`${String(day).slice(0, 10)}T00:00:00`);
  return Number.isNaN(d.getTime()) ? String(day) : d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};
const fmtNum = (n) => Number(n || 0).toLocaleString('en-IN');
const fileOf = (l) => l.sourceFileName || l.sourceFile || l.batchName || 'Unknown file';

/** A text box that lists the matching people as you type; Up / Down / Enter pick, Escape closes. */
function UserPicker({ people, value, onChange, branchName, disabled }) {
  const listId = useId();
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const boxRef = useRef(null);
  const chosen = people.find(p => p.id === value) || null;

  const { matches, more } = useMemo(() => {
    const q = norm(text);
    const hits = !q ? people : people.filter(p =>
      [p.name, p.email, p.mobile, p.employeeId, p.role, p.reportingTo, branchName(p)].some(v => norm(v).includes(q)));
    return { matches: hits.slice(0, MAX_RESULTS), more: Math.max(0, hits.length - MAX_RESULTS) };
  }, [people, text, branchName]);

  useEffect(() => { setActive(0); }, [text, open]);
  useEffect(() => {
    const close = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  const pick = (p) => { onChange(p.id); setText(''); setOpen(false); };
  const onKey = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive(a => Math.min(a + 1, matches.length - 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(a => Math.max(a - 1, 0)); }
    else if (e.key === 'Enter' && open && matches[active]) { e.preventDefault(); pick(matches[active]); }
    else if (e.key === 'Escape') setOpen(false);
  };

  return (
    <div className="ul-picker" ref={boxRef}>
      <span className="lc-label"><UserCheck size={12} /> Assign to</span>
      {chosen && !open ? (
        <button type="button" className="ul-picker-chosen" disabled={disabled} onClick={() => setOpen(true)} title="Pick someone else">
          <span className="ul-avatar">{(chosen.name || '?').slice(0, 1).toUpperCase()}</span>
          <span className="ul-picker-text"><strong>{chosen.name}</strong><small>{chosen.role}{chosen.reportingTo ? ` · reports to ${chosen.reportingTo}` : ''}</small></span>
          <X size={14} className="ul-picker-clear" onClick={(e) => { e.stopPropagation(); onChange(''); }} aria-label="Clear the person" />
        </button>
      ) : (
        <div className="ul-picker-input">
          <Search size={14} />
          <input type="text" role="combobox" aria-expanded={open} aria-controls={listId} aria-autocomplete="list"
            placeholder={`Type a name… (${fmtNum(people.length)} people)`} value={text} disabled={disabled} autoFocus={!!chosen}
            onChange={e => { setText(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onKeyDown={onKey} />
          <ChevronDown size={14} />
        </div>
      )}
      {open && (
        <ul className="ul-picker-list" id={listId} role="listbox">
          {matches.length === 0 && <li className="ul-picker-empty">No one matches “{text}”{people.length ? '' : ' (no one in the chosen branch / manager / team)'}.</li>}
          {matches.map((p, i) => (
            <li key={p.id} role="option" aria-selected={p.id === value} className={`${i === active ? 'is-active' : ''} ${p.id === value ? 'is-chosen' : ''}`}
              onMouseEnter={() => setActive(i)} onMouseDown={(e) => { e.preventDefault(); pick(p); }}>
              <span className="ul-avatar">{(p.name || '?').slice(0, 1).toUpperCase()}</span>
              <span className="ul-picker-text">
                <strong>{p.name}</strong>
                <small>{p.role}{p.reportingTo ? ` · ${p.reportingTo}` : ''}{branchName(p) ? ` · ${branchName(p)}` : ''}</small>
              </span>
            </li>
          ))}
          {more > 0 && <li className="ul-picker-empty">+{fmtNum(more)} more: keep typing to narrow.</li>}
        </ul>
      )}
    </div>
  );
}

export function UnassignedLeadsBlock() {
  const { users = [], branches = [], fetchUnassignedLeads, assignUnassignedLeads, hasPermission } = useCRM();
  const { showToast } = useToast();
  const { startProgress } = useProgress();

  // ── Lead list (server-side pages) ─────────────────────────────────────────
  const [file, setFile] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(PAGE_SIZES[0]);
  const [data, setData] = useState({ items: [], total: 0, files: [], poolTotal: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState(() => new Set());
  const [selectingAll, setSelectingAll] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => { const t = setTimeout(() => setSearch(searchText.trim()), 300); return () => clearTimeout(t); }, [searchText]);
  const filterKey = `${file}|${from}|${to}|${search}`;
  // A new filter starts again at page 1 with nothing picked (a pick must always match what is on screen)
  useEffect(() => { setPage(1); setSelected(new Set()); }, [filterKey]);

  const fetchRef = useRef(fetchUnassignedLeads);
  fetchRef.current = fetchUnassignedLeads;
  useEffect(() => {
    let live = true;
    setLoading(true);
    fetchRef.current({ file, start: from, end: to, q: search, offset: (page - 1) * pageSize, limit: pageSize })
      .then(body => { if (live) { setData({ items: body.items || [], total: body.total || 0, files: body.files || [], poolTotal: body.poolTotal || 0 }); setError(''); } })
      .catch(e => { if (live) setError(e.message || 'Could not load the unassigned leads.'); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [file, from, to, search, page, pageSize, reload]);

  const pageCount = Math.max(1, Math.ceil(data.total / pageSize));
  useEffect(() => { if (!loading && page > pageCount) setPage(pageCount); }, [loading, page, pageCount]);
  const pager = {
    page, pageSize, pageCount, total: data.total, start: (page - 1) * pageSize,
    setPage: (p) => setPage(Math.max(1, Math.min(pageCount, p))),
    setPageSize: (n) => { setPageSize(Number(n) || PAGE_SIZES[0]); setPage(1); },
  };

  const pageIds = data.items.map(l => l.id);
  const pageAllPicked = pageIds.length > 0 && pageIds.every(id => selected.has(id));
  const togglePage = () => setSelected(prev => {
    const next = new Set(prev);
    if (pageAllPicked) pageIds.forEach(id => next.delete(id)); else pageIds.forEach(id => next.add(id));
    return next;
  });
  const toggleOne = (id) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const selectAllMatching = async () => {
    setSelectingAll(true);
    try {
      const body = await fetchUnassignedLeads({ file, start: from, end: to, q: search, idsOnly: true });
      setSelected(new Set(body.ids || []));
    } catch (e) {
      showToast(e.message || 'Could not pick every matching lead.', 'error');
    } finally {
      setSelectingAll(false);
    }
  };

  // ── Who to assign to: hierarchy filters narrow the searchable list ────────
  const [branchId, setBranchId] = useState('');
  const [managerId, setManagerId] = useState('');
  const [teamLeadId, setTeamLeadId] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [executiveId, setExecutiveId] = useState('');
  const [assigneeId, setAssigneeId] = useState('');

  const active = useMemo(() => users
    .filter(u => norm(u.status || 'Active') === 'active' && !HIDDEN_ROLES.has(u.role))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''))), [users]);
  const descendantsOf = useMemo(() => buildDescendants(active), [active]);
  const branchName = useCallback((u) => (u.branchId ? branches.find(b => b.id === u.branchId)?.name || '' : ''), [branches]);

  const inBranch = useMemo(() => (branchId ? active.filter(u => (branchId === '__none' ? !u.branchId : u.branchId === branchId)) : active), [active, branchId]);
  const manager = active.find(u => u.id === managerId) || null;
  const underManager = useMemo(() => {
    if (!manager) return inBranch;
    const ids = new Set([manager.id, ...descendantsOf(manager).map(u => u.id)]);
    return inBranch.filter(u => ids.has(u.id));
  }, [inBranch, manager, descendantsOf]);
  const teamLead = active.find(u => u.id === teamLeadId) || null;
  const scope = useMemo(() => {
    if (!teamLead) return underManager;
    const ids = new Set([teamLead.id, ...descendantsOf(teamLead).map(u => u.id)]);
    return underManager.filter(u => ids.has(u.id));
  }, [underManager, teamLead, descendantsOf]);

  const branchOptions = useMemo(() => {
    const opts = branches
      .map(b => ({ value: b.id, label: `${b.name} (${active.filter(u => u.branchId === b.id).length})` }))
      .filter(o => !o.label.endsWith('(0)'));
    const none = active.filter(u => !u.branchId).length;
    return none ? [...opts, { value: '__none', label: `No branch set (${none})` }] : opts;
  }, [branches, active]);
  const managerOptions = inBranch.filter(u => MANAGER_ROLES.has(u.role)).map(u => ({ value: u.id, label: u.name }));
  const teamOptions = underManager.filter(u => TEAM_LEAD_ROLES.has(u.role))
    .map(u => ({ value: u.id, label: `Team ${u.name} (${descendantsOf(u).filter(d => underManager.some(x => x.id === d.id)).length})` }));
  const employeeOptions = scope.map(u => ({ value: u.id, label: `${u.name} · ${u.role}` }));
  const executiveOptions = scope.filter(u => u.role === 'Executive').map(u => ({ value: u.id, label: u.name }));

  // A narrower filter that no longer fits the wider one is cleared (and so is the person, if they drop out)
  useEffect(() => { if (managerId && !managerOptions.some(o => o.value === managerId)) setManagerId(''); }, [branchId]);
  useEffect(() => { if (teamLeadId && !teamOptions.some(o => o.value === teamLeadId)) setTeamLeadId(''); }, [branchId, managerId]);
  useEffect(() => {
    const inScope = new Set(scope.map(u => u.id));
    if (employeeId && !inScope.has(employeeId)) setEmployeeId('');
    if (executiveId && !inScope.has(executiveId)) setExecutiveId('');
    if (assigneeId && !inScope.has(assigneeId)) setAssigneeId('');
  }, [scope]);

  const pickEmployee = (id) => { setEmployeeId(id); if (id) { setExecutiveId(''); setAssigneeId(id); } };
  const pickExecutive = (id) => { setExecutiveId(id); if (id) { setEmployeeId(''); setAssigneeId(id); } };
  const pickAssignee = (id) => {
    setAssigneeId(id);
    setEmployeeId(id && employeeOptions.some(o => o.value === id) ? id : '');
    setExecutiveId(id && executiveOptions.some(o => o.value === id) ? id : '');
  };
  const hierarchyActive = !!(branchId || managerId || teamLeadId || employeeId || executiveId);
  const clearHierarchy = () => { setBranchId(''); setManagerId(''); setTeamLeadId(''); setEmployeeId(''); setExecutiveId(''); };
  const assignee = active.find(u => u.id === assigneeId) || null;

  // ── Assign ────────────────────────────────────────────────────────────────
  const assign = async () => {
    const ids = [...selected];
    if (!ids.length || !assignee) return;
    if (!(await confirmAsync(`Assign ${fmtNum(ids.length)} lead${ids.length === 1 ? '' : 's'} to ${assignee.name} (${assignee.role})?`, { confirmLabel: 'Assign' }))) return;
    setBusy(true);
    const task = startProgress({ title: 'Assigning leads', message: `Giving ${fmtNum(ids.length)} lead(s) to ${assignee.name}…`, total: ids.length, unit: 'leads' });
    try {
      const result = await assignUnassignedLeads(ids, assignee.id, (done) => task.update(done));
      const skippedNote = result.skipped ? ` ${fmtNum(result.skipped)} were already assigned by someone else and were left as they are.` : '';
      if (result.error) {
        task.close();
        showToast(`${result.assigned ? `${fmtNum(result.assigned)} assigned, then: ` : ''}${result.error}`, 'error');
      } else {
        task.finish(`Assigned ${fmtNum(result.assigned)} lead(s) to ${assignee.name}.`);
        showToast(`Assigned ${fmtNum(result.assigned)} lead(s) to ${assignee.name}.${skippedNote}`, result.skipped ? 'warning' : 'success');
      }
    } catch (e) {
      task.close();
      showToast(e.message || 'The assignment stopped unexpectedly.', 'error');
    } finally {
      setBusy(false);
      setSelected(new Set());
      setReload(n => n + 1);
    }
  };

  if (!hasPermission('unassigned-leads')) {
    return (
      <div className="directory-card" style={{ padding: '24px' }}>
        <h3 style={{ margin: 0 }}>Unassigned Leads</h3>
        <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>This block is not enabled for your account. Ask the Super Admin to grant it in Feature Access.</p>
      </div>
    );
  }

  const filtersActive = !!(file || from || to || search);
  const clearFilters = () => { setFile(''); setFrom(''); setTo(''); setSearchText(''); setSearch(''); };
  const fileOptions = data.files.map(f => ({ value: f.name, label: `${f.name} (${fmtNum(f.count)})` }));
  const picked = selected.size;

  return (
    <div className="directory-card ul-block" id="unassigned-leads-block">
      <div className="directory-toolbar ul-head">
        <div className="directory-title-area">
          <h3><Inbox size={18} color="var(--accent-primary)" /> Unassigned Leads</h3>
          <p>Every uploaded lead not yet given to anyone, file by file. Pick leads, choose a person and assign.</p>
        </div>
        <div className="ul-head-side">
          <span className="ul-stat"><strong>{fmtNum(data.poolTotal)}</strong> unassigned</span>
          <span className="ul-stat"><strong>{fmtNum(data.files.length)}</strong> file{data.files.length === 1 ? '' : 's'}</span>
          <button type="button" className="btn-secondary ul-icon-btn" onClick={() => setReload(n => n + 1)} disabled={loading} title="Reload" aria-label="Reload">
            <RefreshCw size={14} className={loading ? 'ul-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Files overview: click a file to see only its leads */}
      {data.files.length > 0 && (
        <div className="ul-files" role="list" aria-label="Uploaded files">
          <button type="button" role="listitem" className={`ul-file ${!file ? 'is-on' : ''}`} onClick={() => setFile('')}>
            <Users size={15} />
            <span className="ul-file-text"><strong>All files</strong><small>{fmtNum(data.poolTotal)} leads</small></span>
          </button>
          {data.files.map(f => (
            <button key={f.name} type="button" role="listitem" className={`ul-file ${file === f.name ? 'is-on' : ''}`}
              onClick={() => setFile(file === f.name ? '' : f.name)} title={f.name}>
              <FileSpreadsheet size={15} />
              <span className="ul-file-text">
                <strong>{f.name}</strong>
                <small>{fmtNum(f.count)} leads · {fmtDay(f.lastDay)}{f.firstDay && f.firstDay !== f.lastDay ? ` (from ${fmtDay(f.firstDay)})` : ''}</small>
              </span>
            </button>
          ))}
        </div>
      )}

      <div className="ul-section">
        <FilterBar active={filtersActive} onClear={clearFilters} shown={data.total} total={data.poolTotal} noun="leads">
          <SelectFilter label="File Uploaded" value={file} onChange={setFile} options={fileOptions} allLabel="All files" />
          <DateRangeFilter label="Uploaded (From – To)" id="ul-dates" from={from} to={to} onChange={(f, t) => { setFrom(f); setTo(t); }} />
          <label className={`lc-field ul-search ${search ? 'is-filtered' : ''}`}>
            <span className="lc-label"><Search size={12} /> Search</span>
            <input type="search" placeholder="Name or number" value={searchText} onChange={e => setSearchText(e.target.value)} />
          </label>
        </FilterBar>
      </div>

      {/* Assign panel */}
      <div className="ul-assign">
        <div className="ul-assign-title">
          <UserCheck size={15} /> Assign {picked ? <strong>{fmtNum(picked)} picked lead{picked === 1 ? '' : 's'}</strong> : 'picked leads'}
          {hierarchyActive && <button type="button" className="lc-bar-clear" onClick={clearHierarchy}><X size={12} /> Clear people filters</button>}
        </div>
        <div className="ul-assign-row">
          <SelectFilter label="Branch" value={branchId} onChange={setBranchId} options={branchOptions} allLabel="All branches" />
          <SelectFilter label="Manager" value={managerId} onChange={setManagerId} options={managerOptions} allLabel="All managers" />
          <SelectFilter label="Team" value={teamLeadId} onChange={setTeamLeadId} options={teamOptions} allLabel="All teams" />
          <SelectFilter label="Employee" value={employeeId} onChange={pickEmployee} options={employeeOptions} allLabel="Any employee" />
          <SelectFilter label="Executive" value={executiveId} onChange={pickExecutive} options={executiveOptions} allLabel="Any executive" />
        </div>
        <div className="ul-assign-row ul-assign-go">
          <UserPicker people={scope} value={assigneeId} onChange={pickAssignee} branchName={branchName} disabled={busy} />
          <button type="button" className="btn-primary ul-assign-btn" disabled={busy || !picked || !assignee} onClick={assign}
            title={!picked ? 'Pick leads in the list first' : !assignee ? 'Choose who gets them' : ''}>
            {busy ? <Loader2 size={15} className="ul-spin" /> : <UserCheck size={15} />}
            {picked ? `Assign ${fmtNum(picked)} lead${picked === 1 ? '' : 's'}` : 'Assign'}
            {assignee ? ` to ${assignee.name}` : ''}
          </button>
        </div>
      </div>

      {/* Selection banner */}
      {data.total > 0 && (pageAllPicked || picked > 0) && (
        <div className="ul-banner" role="status">
          {picked >= data.total
            ? <>All <strong>{fmtNum(data.total)}</strong> matching leads are picked.</>
            : <><strong>{fmtNum(picked)}</strong> picked{pageAllPicked ? ' (this page)' : ''}.
              {' '}<button type="button" className="ul-link" disabled={selectingAll} onClick={selectAllMatching}>
                {selectingAll ? 'Picking…' : `Pick all ${fmtNum(data.total)} matching leads`}
              </button></>}
          {' '}<button type="button" className="ul-link" onClick={() => setSelected(new Set())}>Clear</button>
        </div>
      )}

      {error && <div className="ul-error">{error}</div>}

      <div className="table-responsive ul-table-wrap">
        <table className="crm-table ul-table">
          <thead>
            <tr>
              <th className="ul-check">
                <button type="button" onClick={togglePage} disabled={!pageIds.length} aria-label={pageAllPicked ? 'Unpick this page' : 'Pick this page'}>
                  {pageAllPicked ? <CheckSquare size={16} /> : <Square size={16} />}
                </button>
              </th>
              <th>#</th>
              <th>Contact Person</th>
              <th>Phone</th>
              <th>Language</th>
              <th>File Uploaded</th>
              <th>Uploaded On</th>
            </tr>
          </thead>
          <tbody>
            {loading && data.items.length === 0 && (
              <tr><td colSpan={7} className="ul-empty"><Loader2 size={16} className="ul-spin" /> Loading unassigned leads…</td></tr>
            )}
            {!loading && data.items.length === 0 && (
              <tr><td colSpan={7} className="ul-empty">{filtersActive ? 'No unassigned leads match these filters.' : 'No unassigned leads. Every uploaded lead has been assigned.'}</td></tr>
            )}
            {data.items.map((l, i) => {
              const on = selected.has(l.id);
              return (
                <tr key={l.id} className={on ? 'is-picked' : ''} onClick={() => toggleOne(l.id)}>
                  <td className="ul-check" onClick={e => e.stopPropagation()}>
                    <input type="checkbox" checked={on} onChange={() => toggleOne(l.id)} aria-label={`Pick ${l.contactPerson || l.phone}`} />
                  </td>
                  <td className="ul-num">{fmtNum(pager.start + i + 1)}</td>
                  <td><strong>{l.contactPerson || l.clientName || '—'}</strong></td>
                  <td className="ul-mono">{l.phone || '—'}</td>
                  <td>{l.language ? <span className="ul-tag">{l.language}</span> : '—'}</td>
                  <td className="ul-file-cell" title={fileOf(l)}>{fileOf(l)}</td>
                  <td className="ul-nowrap">{fmtDay(l.uploadedAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className={`ul-section ${loading ? 'is-loading' : ''}`}>
        <TablePager pager={pager} label="unassigned leads" />
      </div>
    </div>
  );
}

export default UnassignedLeadsBlock;
