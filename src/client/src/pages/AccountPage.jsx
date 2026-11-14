import { useState } from 'react';
import { api } from '../api/client.js';

export default function AccountPage({ user, onSignOut, onShowAuth }) {
  const [resending, setResending] = useState(false);
  const [message, setMessage] = useState({ type: '', text: '' });

  async function handleResendVerification() {
    setResending(true);
    setMessage({ type: '', text: '' });
    try {
      const res = await api.resendVerification({ email: user?.email });
      setMessage({ type: 'success', text: res.message });
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setResending(false);
    }
  }

  if (!user) {
    return (
      <div className="workspace-view">
        <div className="workspace-header">
          <h1>Account & Security</h1>
          <p>Sign in to access your account settings.</p>
        </div>
        <div className="panel empty-state">
          <h3>Sign in to protect and synchronize your API telemetry</h3>
          <p>Create an account or sign in to isolate your API profiles, persist custom client policies, and manage inspections securely.</p>
          <button type="button" className="btn-primary" onClick={onShowAuth}>
            Sign In / Create Account
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="workspace-view">
      <div className="workspace-header">
        <h1>Account & Security Settings</h1>
        <p>Manage your account credentials, email verification status, and active sessions.</p>
      </div>

      {message.text && (
        <div className={`notice notice-${message.type}`} role="alert">
          {message.text}
        </div>
      )}

      <div className="panel profile-settings-panel">
        <div className="setting-row">
          <div>
            <strong>Email Address</strong>
            <p className="setting-desc">{user.email}</p>
          </div>
          <div>
            {user.emailVerified ? (
              <span className="badge badge-success">✓ Verified</span>
            ) : (
              <div className="unverified-actions">
                <span className="badge badge-warn">Unverified</span>
                <button
                  type="button"
                  className="btn-secondary btn-sm"
                  onClick={handleResendVerification}
                  disabled={resending}
                >
                  {resending ? 'Sending...' : 'Resend Verification'}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="setting-row">
          <div>
            <strong>User Identifier (UUID)</strong>
            <p className="setting-desc"><code>{user.id}</code></p>
          </div>
        </div>

        <div className="setting-row">
          <div>
            <strong>Session Security</strong>
            <p className="setting-desc">Server-managed cryptographic tokens, HttpOnly and SameSite cookie protection, CSRF prevention, and automatic session revocation on password changes.</p>
          </div>
        </div>

        <div className="setting-row-danger">
          <div>
            <strong>Sign Out</strong>
            <p className="setting-desc">Terminates the active session and clears local session cookies.</p>
          </div>
          <button type="button" className="btn-danger" onClick={onSignOut}>
            Sign Out
          </button>
        </div>
      </div>
    </div>
  );
}
