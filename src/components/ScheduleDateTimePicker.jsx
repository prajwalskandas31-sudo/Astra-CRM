import React, { useEffect, useMemo, useState } from 'react';
import { Calendar, Clock, X, Zap } from 'lucide-react';

// The pop-up that opens on the Post-Call Outcome page when the agent picks a disposition whose "Enable Date &
// Time Picker" is on (e.g. Call Back Later): quick picks, the next 7 days, half-hour slots, and an exact time.
// Works in the browser's local time; the result is the same "YYYY-MM-DD", "hh", "mm", "AM|PM" the page saves.

const pad2 = (n) => String(n).padStart(2, '0');
export const dayKey = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };

/** 24-hour hour and minute -> { hour: '01'..'12', minute: '00'..'59', ampm } */
export const to12h = (h24, m) => ({
  hour: pad2(((h24 + 11) % 12) + 1),
  minute: pad2(m),
  ampm: h24 >= 12 ? 'PM' : 'AM',
});

/** { hour: '01'..'12', minute, ampm } -> minutes after midnight */
export const toMinutes = (hour, minute, ampm) => {
  const h = (parseInt(hour, 10) || 0) % 12 + (ampm === 'PM' ? 12 : 0);
  return h * 60 + (parseInt(minute, 10) || 0);
};

// Half-hour slots across the working day
const SLOT_START = 9 * 60;
const SLOT_END = 20 * 60 + 30;
const SLOTS = [];
for (let t = SLOT_START; t <= SLOT_END; t += 30) SLOTS.push(t);

const slotLabel = (t) => {
  const { hour, minute, ampm } = to12h(Math.floor(t / 60), t % 60);
  return `${Number(hour)}:${minute} ${ampm}`;
};

const longDate = (key) => {
  if (!key) return '';
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};

const chipStyle = (active, disabled) => ({
  padding: '7px 10px',
  borderRadius: 'var(--radius-md, 8px)',
  border: `1px solid ${active ? 'var(--accent-primary, #10b981)' : 'var(--border-color)'}`,
  background: active ? 'var(--accent-soft, rgba(16, 185, 129, 0.15))' : 'var(--bg-input)',
  color: disabled ? 'var(--text-muted)' : active ? 'var(--accent-primary, #10b981)' : 'var(--text-primary)',
  fontWeight: active ? 700 : 500,
  fontSize: '0.8rem',
  cursor: disabled ? 'not-allowed' : 'pointer',
  opacity: disabled ? 0.4 : 1,
  textDecoration: disabled ? 'line-through' : 'none',
  transition: 'all 0.12s ease',
});

export const ScheduleDateTimePicker = ({ open, dispositionName, leadName, initialDate, initialHour, initialMinute, initialAmPm, onConfirm, onCancel }) => {
  const [date, setDate] = useState('');
  const [minutes, setMinutes] = useState(null);   // minutes after midnight, or null when not chosen yet
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (!open) return;
    setNow(new Date());
    setDate(initialDate || '');
    setMinutes(initialDate && initialHour && initialMinute && initialAmPm ? toMinutes(initialHour, initialMinute, initialAmPm) : null);
  }, [open, initialDate, initialHour, initialMinute, initialAmPm]);

  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => { if (e.key === 'Escape') onCancel(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  const today = dayKey(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const days = useMemo(() => Array.from({ length: 7 }, (_, i) => {
    const d = addDays(now, i);
    return {
      key: dayKey(d),
      top: i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : d.toLocaleDateString('en-IN', { weekday: 'short' }),
      bottom: d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }),
    };
  }), [now]);

  const quickPicks = useMemo(() => {
    const inOneHour = new Date(now.getTime() + 60 * 60 * 1000);
    inOneHour.setMinutes(Math.ceil(inOneHour.getMinutes() / 15) * 15, 0, 0);   // to the next quarter hour
    const tomorrow = dayKey(addDays(now, 1));
    const picks = [
      { label: 'In 1 hour', date: dayKey(inOneHour), minutes: inOneHour.getHours() * 60 + inOneHour.getMinutes() },
      { label: 'Today 5 PM', date: today, minutes: 17 * 60 },
      { label: 'Tomorrow 10 AM', date: tomorrow, minutes: 10 * 60 },
      { label: 'Tomorrow 4 PM', date: tomorrow, minutes: 16 * 60 },
      { label: 'In 2 days, 11 AM', date: dayKey(addDays(now, 2)), minutes: 11 * 60 },
    ];
    return picks.filter(p => p.date > today || p.minutes > nowMinutes);
  }, [now, today, nowMinutes]);

  if (!open) return null;

  const isPast = (d, m) => d < today || (d === today && m <= nowMinutes);
  const chosen = minutes !== null ? to12h(Math.floor(minutes / 60), minutes % 60) : null;
  const valid = Boolean(date) && minutes !== null && !isPast(date, minutes);
  const pastWarning = Boolean(date) && minutes !== null && isPast(date, minutes);

  const exactValue = minutes !== null ? `${pad2(Math.floor(minutes / 60))}:${pad2(minutes % 60)}` : '';

  return (
    <div className="modal-overlay" style={{ zIndex: 1200 }} onMouseDown={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="modal-content" role="dialog" aria-modal="true" aria-labelledby="schedule-picker-title" style={{ maxWidth: '560px', width: '100%' }}>
        <div className="modal-header">
          <div>
            <h3 id="schedule-picker-title" style={{ display: 'flex', alignItems: 'center', gap: '8px', margin: 0 }}>
              <Calendar size={18} color="var(--accent-primary)" /> Schedule {dispositionName}
            </h3>
            {leadName && <p style={{ margin: '2px 0 0 0', fontSize: '0.76rem', color: 'var(--text-muted)' }}>For {leadName}. Pick when to follow up.</p>}
          </div>
          <button type="button" className="modal-close-btn" onClick={onCancel} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body" style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          {/* Quick picks */}
          {quickPicks.length > 0 && (
            <div>
              <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.04em', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '5px' }}>
                <Zap size={12} /> QUICK PICK
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                {quickPicks.map(p => (
                  <button key={p.label} type="button" style={chipStyle(date === p.date && minutes === p.minutes, false)}
                    onClick={() => { setDate(p.date); setMinutes(p.minutes); }}>
                    {p.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Date */}
          <div>
            <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.04em', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '5px' }}>
              <Calendar size={12} /> DATE
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(68px, 1fr))', gap: '6px' }}>
              {days.map(d => (
                <button key={d.key} type="button" onClick={() => setDate(d.key)}
                  style={{ ...chipStyle(date === d.key, false), display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '1px', padding: '6px 4px' }}>
                  <span style={{ fontSize: '0.72rem' }}>{d.top}</span>
                  <span style={{ fontSize: '0.84rem', fontWeight: 700 }}>{d.bottom}</span>
                </button>
              ))}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              Another date:
              <input type="date" min={today} value={date && !days.some(d => d.key === date) ? date : ''}
                onChange={(e) => setDate(e.target.value)}
                aria-label="Pick another date"
                style={{ fontSize: '0.8rem', padding: '5px 8px', width: 'auto' }} />
            </label>
          </div>

          {/* Time */}
          <div>
            <div style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '0.04em', marginBottom: '6px', display: 'flex', alignItems: 'center', gap: '5px' }}>
              <Clock size={12} /> TIME
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(82px, 1fr))', gap: '6px', maxHeight: '168px', overflowY: 'auto', paddingRight: '2px' }}>
              {SLOTS.map(t => {
                const past = Boolean(date) && isPast(date, t);
                return (
                  <button key={t} type="button" disabled={past} onClick={() => setMinutes(t)}
                    style={chipStyle(minutes === t, past)} title={past ? 'This time has passed' : slotLabel(t)}>
                    {slotLabel(t)}
                  </button>
                );
              })}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginTop: '8px', fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              Exact time:
              <input type="time" value={exactValue} step={60}
                onChange={(e) => {
                  const [h, m] = (e.target.value || '').split(':').map(Number);
                  if (Number.isFinite(h) && Number.isFinite(m)) setMinutes(h * 60 + m);
                }}
                aria-label="Exact time"
                style={{ fontSize: '0.8rem', padding: '5px 8px', width: 'auto' }} />
            </label>
          </div>

          {/* Summary */}
          <div style={{
            padding: '10px 12px', borderRadius: 'var(--radius-md, 8px)', fontSize: '0.84rem',
            background: pastWarning ? 'rgba(239, 68, 68, 0.08)' : 'rgba(16, 185, 129, 0.08)',
            border: `1px solid ${pastWarning ? 'rgba(239, 68, 68, 0.35)' : 'rgba(16, 185, 129, 0.3)'}`,
            color: pastWarning ? '#ef4444' : 'var(--text-primary)'
          }}>
            {pastWarning
              ? 'That date and time has already passed. Pick a later one.'
              : date && chosen
                ? <>Scheduled for <strong>{longDate(date)}</strong> at <strong>{Number(chosen.hour)}:{chosen.minute} {chosen.ampm}</strong></>
                : <span style={{ color: 'var(--text-muted)' }}>{date ? 'Now pick a time.' : 'Pick a date and a time.'}</span>}
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn-secondary" onClick={onCancel}>Cancel</button>
          <button type="button" className="btn-primary" disabled={!valid}
            onClick={() => onConfirm({ date, hour: chosen.hour, minute: chosen.minute, ampm: chosen.ampm })}>
            Set Date &amp; Time
          </button>
        </div>
      </div>
    </div>
  );
};

export default ScheduleDateTimePicker;
