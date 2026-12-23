import { useEffect, useState } from 'react';
import { api } from '../api/client.js';
import { BrandLogo } from '../components/BrandLogo.jsx';

export default function AuthPage({ initialMode = 'signin', onAuthSuccess, onEmailVerified, onCancel }) {
  const [mode, setMode] = useState(initialMode); // 'signin', 'signup', 'forgot', 'reset', 'verify'
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [token, setToken] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState({ type: '', text: '' });
  const [googleConfigured, setGoogleConfigured] = useState(null);

  useEffect(() => {
    setMode(initialMode);
  }, [initialMode]);

  useEffect(() => {
    // Verification and password-reset emails link directly into this page.
    // Prefill the token so the recipient does not have to copy it by hand.
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const linkMode = params.get('mode');
    if (linkMode !== 'verify' && linkMode !== 'reset') return;
    setMode(linkMode);
    const linkToken = params.get('token');
    if (linkToken) setToken(linkToken);
    params.delete('token');
    params.delete('mode');
    const search = params.toString();
    try {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`);
    } catch {
      // The token stays in memory if browser history is unavailable.
    }
  }, []);

  useEffect(() => {
    // Check URL params for callback errors. Show the message once, then remove
    // only authError so a refresh or a later navigation does not resurrect a
    // stale failure. Keep every other query parameter (notably page=auth).
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const qAuthError = params.get('authError');
      if (qAuthError) {
        setMessage({ type: 'error', text: qAuthError });
        params.delete('authError');
        const search = params.toString();
        const pathname = typeof window.location.pathname === 'string' ? window.location.pathname : '/';
        const hash = typeof window.location.hash === 'string' ? window.location.hash : '';
        try {
          window.history.replaceState(window.history.state, '', `${pathname}${search ? `?${search}` : ''}${hash}`);
        } catch {
          // A non-navigable location stub in tests must not break the message.
        }
      }
    }

    api.getGoogleAuthStatus()
      .then((res) => setGoogleConfigured(Boolean(res?.configured)))
      .catch(() => setGoogleConfigured(false));
  }, []);

  async function handleGoogleSignIn() {
    setLoading(true);
    setMessage({ type: '', text: '' });
    try {
      const res = await api.getGoogleAuthUrl({
        returnTo: typeof window !== 'undefined' ? window.location.origin : undefined,
      });
      if (res?.url) {
        window.location.href = res.url;
        return;
      }
      setMessage({
        type: 'error',
        text: 'Google sign-in could not be started. Please try again.',
      });
      setLoading(false);
    } catch (err) {
      setMessage({
        type: 'error',
        text: err.code === 'GOOGLE_AUTH_NOT_CONFIGURED'
          ? 'Google sign-in is unavailable right now. Use email and password instead.'
          : (err.message || 'Unable to connect to Google sign-in. Please try again.'),
      });
      setLoading(false);
    }
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setLoading(true);
    setMessage({ type: '', text: '' });

    try {
      if (mode === 'signup') {
        const res = await api.signup({ email, password });
        setMessage({ type: 'success', text: 'Account created! Please check your email for a verification link.' });
        onAuthSuccess?.(res.user, { verificationPending: true });
      } else if (mode === 'signin') {
        const res = await api.signin({ email, password });
        if (onAuthSuccess) onAuthSuccess(res.user);
      } else if (mode === 'forgot') {
        const res = await api.forgotPassword({ email });
        setMessage({ type: 'info', text: res.message });
      } else if (mode === 'reset') {
        const res = await api.resetPassword({ token, password });
        setToken('');
        setMessage({ type: 'success', text: res.message });
        setMode('signin');
      } else if (mode === 'verify') {
        const res = await api.verifyEmail({ token });
        setToken('');
        setMessage({ type: 'success', text: res.message });
        setMode('signin');
        onEmailVerified?.();
      }
    } catch (err) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-card">
      <div className="auth-header">
        <div className="auth-logo-wrap">
          <BrandLogo variant="light" mode="full" />
        </div>
        <h1>
          {mode === 'signin' && 'Welcome back'}
          {mode === 'signup' && 'Create your account'}
          {mode === 'forgot' && 'Reset your password'}
          {mode === 'reset' && 'Set a new password'}
          {mode === 'verify' && 'Verify your email'}
        </h1>
        <p className="auth-subtext">
          {mode === 'signin' && 'Sign in to LimitScope to access rate-limit intelligence, client policies, and telemetry.'}
          {mode === 'signup' && 'Create your LimitScope account to register APIs, observe throttling, and generate policies.'}
          {mode === 'forgot' && 'Enter your email address and we will send a password reset link.'}
          {mode === 'reset' && 'Enter your security token and choose a new password.'}
          {mode === 'verify' && 'Enter the verification token sent to your email address.'}
        </p>
      </div>

      {message.text && (
        <div className={`auth-notice auth-notice-${message.type}`} role="alert">
          <span className="auth-notice-icon" aria-hidden="true">
            {message.type === 'error' ? '⚠' : message.type === 'success' ? '✓' : 'ℹ'}
          </span>
          <span className="auth-notice-text">{message.text}</span>
        </div>
      )}

      {mode === 'signin' && (
        <div className="auth-social-section">
          <button
            type="button"
            className="btn-google"
            onClick={handleGoogleSignIn}
            disabled={loading}
            title={googleConfigured === false ? 'Google sign-in is unavailable right now' : 'Sign in with Google'}
          >
            <svg className="google-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true" focusable="false">
              <path fill="#4285F4" d="M17.64 9.2c0-.63-.06-1.25-.16-1.84H9v3.49h4.84a4.14 4.14 0 0 1-1.8 2.71v2.26h2.92a8.78 8.78 0 0 0 2.68-6.62z"/>
              <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.91-2.26a5.41 5.41 0 0 1-8.09-2.85H.96v2.33A9 9 0 0 0 9 18z"/>
              <path fill="#FBBC05" d="M3.96 10.71a5.41 5.41 0 0 1 0-3.42V4.96H.96a9 9 0 0 0 0 8.08l3-2.33z"/>
              <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.59A9 9 0 0 0 9 0C5.48 0 2.45 2.02.96 4.96l3 2.33A5.36 5.36 0 0 1 9 3.58z"/>
            </svg>
            <span>Continue with Google</span>
          </button>
          {googleConfigured === false && (
            <p className="auth-hint-text" style={{ fontSize: '12px', color: 'var(--text-muted, #888)', margin: '8px 0 0 0', textAlign: 'center' }}>
              Google sign-in is unavailable right now. Use email and password instead.
            </p>
          )}
          <div className="auth-divider" role="separator" aria-label="Or continue with email">
            <span>OR CONTINUE WITH EMAIL</span>
          </div>
        </div>
      )}

      <form onSubmit={handleSubmit} className="auth-form" noValidate={false}>
        {(mode === 'signin' || mode === 'signup' || mode === 'forgot') && (
          <div className="auth-field-group">
            <label htmlFor="auth-email" className="auth-label">Email address</label>
            <input
              id="auth-email"
              className="auth-input"
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="operator@company.com"
              disabled={loading}
            />
          </div>
        )}

        {(mode === 'reset' || mode === 'verify') && (
          <div className="auth-field-group">
            <label htmlFor="auth-token" className="auth-label">Security token</label>
            <input
              id="auth-token"
              className="auth-input"
              type="text"
              required
              value={token}
              onChange={(e) => setToken(e.target.value)}
              placeholder="Paste security token from email"
              disabled={loading}
            />
          </div>
        )}

        {(mode === 'signin' || mode === 'signup' || mode === 'reset') && (
          <div className="auth-field-group">
            <div className="auth-label-row">
              <label htmlFor="auth-password" className="auth-label">Password</label>
              {mode === 'signin' && (
                <button
                  type="button"
                  className="auth-link-btn"
                  onClick={() => { setMode('forgot'); setMessage({ type: '', text: '' }); }}
                >
                  Forgot password?
                </button>
              )}
            </div>
            <div className="password-input-wrap">
              <input
                id="auth-password"
                className="auth-input"
                type={showPassword ? 'text' : 'password'}
                required
                minLength={8}
                maxLength={128}
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="At least 8 characters"
                disabled={loading}
              />
              <button
                type="button"
                className="btn-toggle-pw"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                title={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? 'Hide' : 'Show'}
              </button>
            </div>
            {mode === 'signup' && (
              <p className="auth-field-hint">Must contain at least 8 characters.</p>
            )}
          </div>
        )}

        <button type="submit" className="auth-submit-btn" disabled={loading}>
          {loading ? (
            <span className="auth-spinner-label">
              <span className="auth-spinner" aria-hidden="true" />
              {mode === 'signin' ? 'Signing in…' :
               mode === 'signup' ? 'Creating account…' :
               mode === 'forgot' ? 'Sending link…' :
               mode === 'reset' ? 'Updating password…' : 'Verifying…'}
            </span>
          ) : (
            mode === 'signin' ? 'Sign In' :
            mode === 'signup' ? 'Create Account' :
            mode === 'forgot' ? 'Send Reset Link' :
            mode === 'reset' ? 'Update Password' : 'Verify Email'
          )}
        </button>

        {mode === 'signup' && (
          <p className="auth-verification-notice">
            A verification link will be sent to your email to confirm your account.
          </p>
        )}
      </form>

      <div className="auth-footer">
        {mode === 'signin' && (
          <p className="auth-switch-text">
            Don't have an account?{' '}
            <button
              type="button"
              className="auth-link-btn auth-switch-btn"
              onClick={() => { setMode('signup'); setMessage({ type: '', text: '' }); }}
            >
              Sign up
            </button>
          </p>
        )}
        {mode === 'signup' && (
          <p className="auth-switch-text">
            Already have an account?{' '}
            <button
              type="button"
              className="auth-link-btn auth-switch-btn"
              onClick={() => { setMode('signin'); setMessage({ type: '', text: '' }); }}
            >
              Sign in
            </button>
          </p>
        )}
        {(mode === 'forgot' || mode === 'reset' || mode === 'verify') && (
          <p className="auth-switch-text">
            Return to{' '}
            <button
              type="button"
              className="auth-link-btn auth-switch-btn"
              onClick={() => { setMode('signin'); setMessage({ type: '', text: '' }); }}
            >
              Sign in
            </button>
          </p>
        )}
        {onCancel && (
          <div className="auth-guest-wrap">
            <button type="button" className="auth-guest-btn" onClick={onCancel}>
              Continue as Guest (Offline Mode)
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
