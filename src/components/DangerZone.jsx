import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, Trash2, Lock, Unlock, Eye, EyeOff, Download, DatabaseBackup, CheckCircle2, Loader2 } from 'lucide-react';
import { useCRM } from '../context/CRMContext';
import { useToast } from './ToastNotification';
import { confirmAsync } from './ConfirmDialog';
import { isBackendAuthoritative, verifyPasswordWithServer } from '../services/backendConfig';
import { downloadClientMasterBackup } from '../lib/clientMasterBackup';

/**
 * System Settings > Danger zone (Super Admin only). Locked until the Super Admin re-enters their own login
 * password; it locks again when the page is left. Clear all lead & sales data first offers a full Client
 * MASTER backup in Excel, then asks for the typed confirmation before anything is erased.
 */
export const DangerZone = () => {
  const { currentUser, purgeAllData } = useCRM();
  const { showToast } = useToast();

  const [unlocked, setUnlocked] = useState(false);
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);

  const [backupOpen, setBackupOpen] = useState(false);
  const [backingUp, setBackingUp] = useState(false);
  const [backedUp, setBackedUp] = useState(0); // clients in the downloaded backup; 0 = none yet

  if (currentUser?.role !== 'Super Admin') return null;

  const unlock = async (e) => {
    e.preventDefault();
    const pass = password.trim();
    if (!pass) { setError('Enter your login password.'); return; }
    setChecking(true);
    setError('');
    const ok = isBackendAuthoritative()
      ? await verifyPasswordWithServer(pass, 'self')
      : !!currentUser?.password && pass === currentUser.password;
    setChecking(false);
    setPassword('');
    if (!ok) {
      setError('Incorrect password.');
      showToast('Danger zone: incorrect password.', 'error');
      return;
    }
    setUnlocked(true);
    showToast('Danger zone unlocked.', 'success');
  };

  const lock = () => {
    setUnlocked(false);
    setBackupOpen(false);
    setBackedUp(0);
  };

  const backup = async () => {
    setBackingUp(true);
    try {
      const n = await downloadClientMasterBackup();
      setBackedUp(Math.max(n, 1));
      showToast(`Client Master backup downloaded (${n} client${n === 1 ? '' : 's'}).`, 'success');
    } catch (err) {
      showToast(`Backup failed: ${err.message}`, 'error');
    } finally {
      setBackingUp(false);
    }
  };

  const erase = async () => {
    setBackupOpen(false);
    const ok = await confirmAsync(
      'This permanently deletes ALL leads, ALL sales (with their Client Information), assignment files, master records and lead requests for every user. It cannot be undone.',
      { title: 'Clear all lead & sales data?', danger: true, confirmLabel: 'Delete everything', requireText: 'DELETE ALL LEADS' }
    );
    if (!ok) return;
    purgeAllData();
    setBackedUp(0);
    showToast('All lead and sales data has been cleared.', 'info');
  };

  return (
    <div className="directory-card danger-zone-card">
      <div style={{ flex: '1 1 320px', minWidth: 0 }}>
        <h3><AlertCircle size={16} /> Danger zone <span className="badge" style={{ fontSize: '0.68rem', marginLeft: '4px' }}><Lock size={10} /> Password Protected</span></h3>
        <p>
          <strong>Clear all lead &amp; sales data</strong> permanently deletes, for every user: all leads, all sales
          (with their Client Information), assignment files, master records and lead requests. Users, settings,
          Paid and E-Sign records are kept. This cannot be undone.
        </p>
      </div>

      {!unlocked ? (
        <form onSubmit={unlock} style={{ display: 'flex', flexDirection: 'column', gap: '6px', minWidth: '260px' }}>
          <label htmlFor="danger-zone-password" style={{ fontSize: '0.76rem', color: 'var(--text-muted)', fontWeight: 600 }}>
            Enter your login password to unlock
          </label>
          <div style={{ display: 'flex', gap: '6px' }}>
            <div style={{ position: 'relative', flex: 1 }}>
              <input
                id="danger-zone-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={e => { setPassword(e.target.value); setError(''); }}
                autoComplete="current-password"
                placeholder="Your password"
                style={{
                  width: '100%', height: '36px', padding: '0 34px 0 12px', fontSize: '0.86rem', borderRadius: 'var(--radius-sm)',
                  border: error ? '1px solid #ef4444' : '1px solid var(--border-color)', backgroundColor: 'var(--bg-input)',
                  color: 'var(--text-primary)', outline: 'none'
                }}
              />
              <button type="button" onClick={() => setShowPassword(v => !v)} aria-label={showPassword ? 'Hide password' : 'Show password'}
                style={{ position: 'absolute', right: '6px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: '4px' }}>
                {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
            <button type="submit" className="btn-danger" disabled={checking} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
              {checking ? <Loader2 size={14} className="animate-spin" /> : <Unlock size={14} />} Unlock
            </button>
          </div>
          {error && <span role="alert" style={{ fontSize: '0.76rem', color: '#fb7185' }}>{error}</span>}
        </form>
      ) : (
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button type="button" className="btn-secondary" onClick={lock} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <Lock size={14} /> Lock
          </button>
          <button type="button" className="btn-danger" onClick={() => setBackupOpen(true)}>
            <Trash2 size={14} /> Clear all lead &amp; sales data
          </button>
        </div>
      )}

      {/* Rendered on <body>: the card's own styling would otherwise trap a fixed overlay inside it */}
      {backupOpen && createPortal(
        <div className="modal-overlay confirm-dialog-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget && !backingUp) setBackupOpen(false); }}
          onKeyDown={(e) => { if (e.key === 'Escape' && !backingUp) setBackupOpen(false); }}>
          <div className="modal-content confirm-dialog" role="dialog" aria-modal="true" aria-labelledby="danger-backup-title">
            <div className="confirm-dialog-body">
              <span className="confirm-dialog-icon" style={{ color: 'var(--accent-primary)', backgroundColor: 'var(--accent-soft)' }}>
                <DatabaseBackup size={20} />
              </span>
              <div style={{ minWidth: 0, flex: 1 }}>
                <h3 id="danger-backup-title">Back up the Client Master first?</h3>
                <p>
                  Would you like to download a complete Excel backup of the Client Master before the data is erased?
                  It holds every client with every Client Information submission and all its details, the
                  KRA / eKYC / Welcome Kit / Service status, Leegality signings, invoices, paid services and grievance files.
                </p>
                {backedUp > 0 && (
                  <p style={{ display: 'flex', alignItems: 'center', gap: '6px', color: '#10b981', fontWeight: 600 }}>
                    <CheckCircle2 size={15} /> Backup downloaded. Check the file before you continue.
                  </p>
                )}
              </div>
            </div>
            <div className="confirm-dialog-actions" style={{ flexWrap: 'wrap' }}>
              <button type="button" className="btn-secondary" onClick={() => setBackupOpen(false)} disabled={backingUp}>Cancel</button>
              <button type="button" className="btn-primary" onClick={backup} disabled={backingUp} style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                {backingUp ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
                {backedUp ? 'Download again' : 'Download Excel backup'}
              </button>
              <button type="button" className="btn-danger confirm-dialog-danger" onClick={erase} disabled={backingUp}>
                {backedUp ? 'Continue to delete' : 'Skip backup & continue'}
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
};
