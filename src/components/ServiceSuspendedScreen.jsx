import React, { useEffect, useRef, useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import { fetchServiceStatus } from '../services/serviceStatus';

/**
 * Polls the backend for the deployment's suspension status.
 * Returns { checked, suspended, bypass, message }. A failed poll keeps the last known values
 * (and never invents a suspension), because the backend itself enforces the lock.
 */
export const useServiceSuspension = (token, { intervalMs = 60000 } = {}) => {
  const [state, setState] = useState({ checked: false, suspended: false, bypass: false, message: '' });
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const poll = async () => {
      try {
        const d = await fetchServiceStatus(token);
        if (alive.current) setState({ checked: true, suspended: d.suspended, bypass: d.bypass, message: d.message });
      } catch {
        if (alive.current) setState(prev => ({ ...prev, checked: true }));
      }
    };
    poll();
    const id = setInterval(poll, intervalMs);
    return () => { alive.current = false; clearInterval(id); };
  }, [token, intervalMs]);

  return state;
};

export const ServiceSuspendedScreen = ({ message, companyName, onSignOut }) => (
  <div style={{
    position: 'fixed', inset: 0, zIndex: 3000, display: 'flex', alignItems: 'center', justifyContent: 'center',
    background: 'radial-gradient(1200px 600px at 50% -10%, #141a26 0%, #080a0f 60%)', padding: '24px',
  }}>
    <div style={{
      maxWidth: '520px', width: '100%', background: 'rgba(18,22,32,0.92)', border: '1px solid #2a3344',
      borderRadius: '16px', padding: '34px 30px', textAlign: 'center', boxShadow: '0 30px 80px rgba(0,0,0,0.6)',
    }}>
      <div style={{
        width: '58px', height: '58px', borderRadius: '50%', margin: '0 auto 18px', display: 'flex',
        alignItems: 'center', justifyContent: 'center', background: 'rgba(239,68,68,0.14)', color: '#ef4444',
      }}>
        <ShieldAlert size={30} />
      </div>
      <h1 style={{ fontSize: '1.3rem', margin: '0 0 10px', color: '#f1f5f9' }}>Service temporarily suspended</h1>
      <p style={{ fontSize: '0.92rem', lineHeight: 1.6, color: '#aeb7c7', margin: '0 0 8px' }}>
        {message || 'Access to this service has been paused. Please contact your account administrator to restore it.'}
      </p>
      <p style={{ fontSize: '0.8rem', color: '#6b7585', margin: '14px 0 0' }}>
        Your data is safe and unchanged. Access returns as soon as the account is reactivated.
      </p>
      {onSignOut && (
        <button onClick={onSignOut} style={{
          marginTop: '22px', padding: '9px 18px', borderRadius: '10px', cursor: 'pointer', fontWeight: 600,
          fontSize: '0.84rem', background: 'transparent', color: '#aeb7c7', border: '1px solid #2a3344',
        }}>Sign out</button>
      )}
      {companyName && (
        <div style={{ marginTop: '18px', fontSize: '0.72rem', color: '#5b6474' }}>{companyName}</div>
      )}
    </div>
  </div>
);

export default ServiceSuspendedScreen;
