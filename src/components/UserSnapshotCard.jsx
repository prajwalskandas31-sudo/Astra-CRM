import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Clock, FileSignature, BadgeIndianRupee, UserCheck, Loader2 } from 'lucide-react';
import { useCRM } from '../context/CRMContext';
import { fetchUserSnapshot } from '../services/userSnapshotService';
import { toDateKey } from '../services/serviceTenure';
import { useToast } from './ToastNotification';

const money = (n) => (n === null || n === undefined ? '—' : `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const ATTENDANCE = [
  { key: 'present', label: 'Present', tone: 'success' },
  { key: 'halfDay', label: 'Half Day', tone: 'warning' },
  { key: 'leave', label: 'Leave', tone: 'info' },
  { key: 'absent', label: 'Absent', tone: 'danger' }
];
// The statuses the server accepts (backend/sync.py ATTENDANCE_STATUSES), as on Team Performance → Attendance
const MARKS = ['Present', 'Half Day', 'Leave', 'Absent'];
// Same wording as Team Performance (ATTENDANCE_LOCKED_MESSAGE) and the server
const ATTENDANCE_LOCKED_MESSAGE = 'Contact Super Admin.';
const MARK_TONE = { Present: 'success', 'Half Day': 'warning', Leave: 'info', Absent: 'danger' };

/**
 * In place of Agent Activity for Super Admin and Admin: pick a user (and a month) to see their Net Sales and
 * Final Total Salary (the Salary Block's own figures), attendance, and where their clients stand right now.
 */
export const UserSnapshotCard = () => {
  const { users = [], currentUser, authUser, simulatedRole, attendance = [], markAttendance } = useCRM();
  const { showToast } = useToast();
  const isSuperAdmin = (simulatedRole || (authUser || currentUser)?.role) === 'Super Admin';
  const [markDate, setMarkDate] = useState(() => toDateKey(new Date()));
  const [refreshTick, setRefreshTick] = useState(0);
  const refreshTimer = useRef(null);
  useEffect(() => () => clearTimeout(refreshTimer.current), []);
  const people = useMemo(
    () => users.filter(u => String(u.status || 'Active').toLowerCase() !== 'inactive' && u.id !== currentUser?.id)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    [users, currentUser?.id]
  );
  const [userId, setUserId] = useState('');
  const [month, setMonth] = useState(() => toDateKey(new Date()).slice(0, 7));
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  // Start on the first person in the list once users have loaded
  useEffect(() => {
    if (!userId && people.length) setUserId(people[0].id);
  }, [people, userId]);

  useEffect(() => {
    if (!userId || !/^\d{4}-\d{2}$/.test(month)) return undefined;
    let live = true;
    setLoading(true);
    setError('');
    fetchUserSnapshot(userId, month)
      .then(d => { if (live) setData(d); })
      .catch(err => { if (live) { setData(null); setError(err.message); } })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [userId, month, refreshTick]);

  // The selected user's mark on the chosen day, live from the synced attendance list
  const markRecord = attendance.find(r => r && r.id === `${userId}:${markDate}`);
  const mark = (status) => {
    if (!userId || typeof markAttendance !== 'function') return;
    const current = markRecord?.status;
    // A marked entry is locked: only the Super Admin may change or clear it (backend/sync.py says the same)
    if (current && !isSuperAdmin) {
      showToast(ATTENDANCE_LOCKED_MESSAGE, 'error');
      return;
    }
    const next = current === status ? null : status;
    markAttendance(userId, markDate, next);
    const who = people.find(u => u.id === userId)?.name || 'User';
    showToast(next ? `${who} marked ${next} for ${markDate}.` : `${who}'s mark for ${markDate} cleared.`, 'success');
    // The month's counts come from the server: read them again once the mark has synced
    clearTimeout(refreshTimer.current);
    refreshTimer.current = setTimeout(() => setRefreshTick(t => t + 1), 2500);
  };
  const a = data?.attendance || {};
  const c = data?.clients || {};
  const salaryNote = data && data.finalSalary === null ? (data.salaryStatus || 'Not worked out') : data?.salaryStatus;

  return (
    <article className="dash-card dash-activity-card dash-snap" aria-label="User snapshot">
      <div className="dash-card-head dash-snap-head">
        <h3>User Snapshot {loading && <Loader2 size={13} className="animate-spin" style={{ verticalAlign: 'middle' }} />}</h3>
        <div className="dash-snap-controls">
          <select value={userId} onChange={e => setUserId(e.target.value)} aria-label="User" className="dash-snap-select">
            {!people.length && <option value="">No users</option>}
            {people.map(u => <option key={u.id} value={u.id}>{u.name}{u.role ? ` · ${u.role}` : ''}</option>)}
          </select>
          <input type="month" value={month} onChange={e => e.target.value && setMonth(e.target.value)} aria-label="Month" className="dash-snap-month" />
        </div>
      </div>

      {error ? (
        <p className="dash-empty">{error}</p>
      ) : (
        <div style={{ opacity: loading && !data ? 0.5 : 1 }}>
          <div className="dash-snap-money">
            <div>
              <span>Net Sales</span>
              <strong>{money(data?.netSales)}</strong>
            </div>
            <div>
              <span>Final Total Salary</span>
              <strong>{money(data?.finalSalary)}</strong>
              {salaryNote && <small>{salaryNote}</small>}
            </div>
          </div>

          <div className="dash-snap-att" aria-label="Attendance this month">
            <span className="dash-snap-label">Attendance</span>
            {ATTENDANCE.map(x => (
              <span key={x.key} className={`dash-snap-chip tone-${x.tone}`}>{x.label} {a[x.key] ?? 0}</span>
            ))}
            {a.notMarked > 0 && <span className="dash-snap-chip">Not marked {a.notMarked}</span>}
            <span className="dash-snap-today">Today: <strong>{a.today || 'Not marked'}</strong></span>
          </div>

          <div className="dash-snap-mark" aria-label="Mark attendance">
            <span className="dash-snap-label">Mark attendance</span>
            <input type="date" value={markDate} max={toDateKey(new Date())} onChange={e => e.target.value && setMarkDate(e.target.value)}
              aria-label="Attendance date" className="dash-snap-month" />
            {MARKS.map(status => {
              const on = markRecord?.status === status;
              return (
                <button key={status} type="button" onClick={() => mark(status)} disabled={!userId}
                  className={`dash-snap-mark-btn tone-${MARK_TONE[status]}${on ? ' is-on' : ''}`} aria-pressed={on}
                  title={on ? (isSuperAdmin ? 'Click again to clear' : 'Marked. Only the Super Admin can change it') : `Mark ${status}`}>
                  {status}
                </button>
              );
            })}
            {markRecord?.markedByName && <small className="dash-snap-marked-by">by {markRecord.markedByName}</small>}
          </div>

          <div className="dash-snap-clients">
            <div><Clock size={14} className="tone-warning" /><strong>{c.pendingReview ?? 0}</strong><span>Pending review</span></div>
            <div><FileSignature size={14} className="tone-info" /><strong>{c.pendingESign ?? 0}</strong><span>Pending e-Sign</span></div>
            <div><BadgeIndianRupee size={14} className="tone-accent" /><strong>{c.paidClients ?? 0}</strong><span>Paid clients</span></div>
            <div><UserCheck size={14} className="tone-success" /><strong>{c.activeClients ?? 0}</strong><span>Active clients</span></div>
          </div>
        </div>
      )}
    </article>
  );
};
