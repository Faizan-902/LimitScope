import { useState, useEffect, useCallback, useRef } from 'react';
import { api } from '../api/client.js';

export default function InspectPage({
  user,
  profiles = [],
  activeProfileId,
  onSelectProfile,
  onAnalyzeTrace,
  onNavigate,
  onShowAuth,
}) {
  const [selectedId, setSelectedId] = useState(activeProfileId ?? profiles[0]?.id ?? '');
  const [profileData, setProfileData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [authAck, setAuthAck] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [observing, setObserving] = useState(false);
  const [obsCount, setObsCount] = useState('5');
  const [obsInterval, setObsInterval] = useState('2000');
  const [latestSnapshot, setLatestSnapshot] = useState(null);
  const [latestObsResult, setLatestObsResult] = useState(null);
  const [error, setError] = useState(null);
  const selectedRef = useRef(selectedId);
  const verified = user?.emailVerified === true;
  const requestVersion = useRef(0);

  const loadProfile = useCallback(async (id) => {
    if (!id) return;
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    try {
      const data = await api.getApiProfile(id);
      if (version !== requestVersion.current || selectedRef.current !== id) return;
      setProfileData(data);
      setLatestSnapshot(data.inspections?.[0] ?? null);
    } catch (err) {
      if (version === requestVersion.current) setError(err.message);
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedId) loadProfile(selectedId);
  }, [selectedId, loadProfile]);

  useEffect(() => {
    if (selectedId && profiles.some((profile) => profile.id === selectedId)) return;
    const nextId = profiles.find((profile) => profile.id === activeProfileId)?.id ?? profiles[0]?.id ?? '';
    if (nextId === selectedId) return;
    selectedRef.current = nextId;
    requestVersion.current += 1;
    setSelectedId(nextId);
    setProfileData(null);
    setLatestSnapshot(null);
    setLatestObsResult(null);
    setAuthAck(false);
    setError(null);
    setLoading(Boolean(nextId));
  }, [activeProfileId, profiles, selectedId]);

  async function handleOneShotInspect() {
    if (!verified || !selectedId || !authAck || loading || profileData?.id !== selectedId) return;
    setInspecting(true);
    setError(null);
    try {
      const snapshot = await api.inspectProfile(selectedId, { authAck: true });
      if (selectedRef.current === selectedId) {
        setLatestSnapshot(snapshot);
        await loadProfile(selectedId);
      }
    } catch (err) {
      if (selectedRef.current === selectedId) setError(err.message);
    } finally {
      setInspecting(false);
    }
  }

  async function handleControlledObserve() {
    if (!verified || !selectedId || !authAck || loading || profileData?.id !== selectedId) return;
    const requestCount = Number(obsCount);
    const interArrivalMs = Number(obsInterval);
    if (!/^\d+$/.test(obsCount) || !Number.isSafeInteger(requestCount) || requestCount < 2 || requestCount > 25) {
      setError('Request count must be a whole number from 2 through 25.');
      return;
    }
    if (!/^\d+$/.test(obsInterval) || !Number.isSafeInteger(interArrivalMs) || interArrivalMs < 2000 || interArrivalMs > 60000) {
      setError('Interval must be a whole number from 2000 through 60000 milliseconds.');
      return;
    }
    setObserving(true);
    setError(null);
    try {
      const result = await api.observeProfile(selectedId, {
        authAck: true,
        requestCount,
        interArrivalMs,
      });
      if (selectedRef.current === selectedId) {
        setLatestObsResult(result);
        await loadProfile(selectedId);
      }
    } catch (err) {
      if (selectedRef.current === selectedId) setError(err.message);
    } finally {
      setObserving(false);
    }
  }

  const profile = profileData ?? profiles.find((p) => p.id === selectedId);
  const targetUrl = profile?.base_url ?? profile?.baseUrl ?? null;

  return (
    <div className="workspace-view">
      <div className="workspace-header">
        <h1>Inspect API Rate Limits</h1>
        <p>Inspect reported rate-limit headers with single read-only requests or run controlled observation schedules.</p>
      </div>

      {user && !verified && (
        <div className="notice">
          Verify your email before starting active inspection.
          {onNavigate && <button type="button" className="button button-secondary" onClick={() => onNavigate('account')}>Open account settings</button>}
        </div>
      )}

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {profiles.length === 0 ? (
        <div className="panel empty-state">
          <span className="empty-mark" aria-hidden="true">⌕</span>
          <h2>No API Profiles Registered Yet</h2>
          <p>
            {user
              ? 'Register an API profile with its target HTTPS endpoint to inspect live rate-limit headers with single read-only requests.'
              : 'Sign in to register an API profile and inspect live rate-limit headers with single read-only requests.'}
          </p>
          <div style={{ marginTop: '16px', display: 'flex', gap: '8px', justifyContent: 'center', flexWrap: 'wrap' }}>
            {!user && onShowAuth && (
              <button
                type="button"
                className="btn-primary"
                onClick={onShowAuth}
              >
                Sign In / Sign Up →
              </button>
            )}
            {onNavigate && (
              <button
                type="button"
                className={user ? 'btn-primary' : 'btn-secondary'}
                onClick={() => onNavigate('observations')}
              >
                Register an API Profile →
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="panel profile-selector-panel">
            <div className="form-row">
              <div className="form-group" style={{ flex: 1 }}>
                <label htmlFor="inspect-profile-select">Select Registered API Profile</label>
                <select
                  id="inspect-profile-select"
                  value={selectedId}
                  onChange={(e) => {
                    const id = e.target.value;
                    selectedRef.current = id;
                    requestVersion.current += 1;
                    setSelectedId(id);
                    setProfileData(null);
                    setLatestSnapshot(null);
                    setLatestObsResult(null);
                    setAuthAck(false);
                    setError(null);
                    setLoading(true);
                    if (onSelectProfile) onSelectProfile(id);
                  }}
                  disabled={inspecting || observing}
                >
                  {profiles.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.base_url ?? 'No URL'})
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {profile && (
              <div className="profile-metadata-summary">
                <div><strong>Endpoint:</strong> <code>{targetUrl ?? 'None specified'}</code></div>
                <div><strong>Notes:</strong> {profile.notes ?? 'None'}</div>
              </div>
            )}
          </div>

          {!targetUrl ? (
            <div className="notice notice-info">
              This profile has no target HTTPS URL registered. You can add one in the API observations workspace or use manual CSV/JSON observation import.
            </div>
          ) : (
            <div className="inspection-actions-grid">
          {/* One-Shot Inspection Card */}
          <div className="panel inspect-card">
            <h2>One-Shot Inspection</h2>
            <p className="card-subtext">Sends exactly 1 read-only request to extract authoritative rate-limit headers.</p>

            <div className="form-group checkbox-group">
              <label>
                <input
                  type="checkbox"
                  checked={authAck}
                  disabled={loading || profileData?.id !== selectedId}
                  onChange={(e) => setAuthAck(e.target.checked)}
                />
                I confirm I am authorized to inspect this endpoint for rate-limit analysis.
              </label>
            </div>

            <button
              type="button"
              className="btn-primary"
              onClick={handleOneShotInspect}
              disabled={!verified || !authAck || loading || profileData?.id !== selectedId || inspecting || observing}
            >
              {inspecting ? 'Inspecting...' : 'Run One-Shot Inspection'}
            </button>

            {latestSnapshot && (
              <div className="snapshot-result-box">
                <h3>Latest Inspection Snapshot</h3>
                <div className="snapshot-meta">
                  <span className={`status-pill status-${latestSnapshot.httpStatus === 200 ? 'ok' : 'warn'}`}>
                    HTTP {latestSnapshot.httpStatus}
                  </span>
                  <span>{latestSnapshot.durationMs}ms</span>
                  <span>{new Date(latestSnapshot.createdAt).toLocaleTimeString()}</span>
                </div>

                <div className="header-badges">
                  <div className="header-badge">
                    <span className="badge-label">Limit</span>
                    <span className="badge-value">{latestSnapshot.extractedLimits?.limit ?? 'N/A'}</span>
                  </div>
                  <div className="header-badge">
                    <span className="badge-label">Remaining</span>
                    <span className="badge-value">{latestSnapshot.extractedLimits?.remaining ?? 'N/A'}</span>
                  </div>
                  <div className="header-badge">
                    <span className="badge-label">Reset In</span>
                    <span className="badge-value">
                      {latestSnapshot.extractedLimits?.resetSeconds != null ? `${latestSnapshot.extractedLimits.resetSeconds}s` : 'N/A'}
                    </span>
                  </div>
                  <div className="header-badge">
                    <span className="badge-label">Retry-After</span>
                    <span className="badge-value">
                      {latestSnapshot.extractedLimits?.retryAfterSeconds != null ? `${latestSnapshot.extractedLimits.retryAfterSeconds}s` : 'None'}
                    </span>
                  </div>
                </div>

                <details className="raw-headers-details">
                  <summary>View allowlisted response headers</summary>
                  <pre>{JSON.stringify(latestSnapshot.rateLimitHeaders, null, 2)}</pre>
                </details>
              </div>
            )}
          </div>

          {/* Controlled Observation Run Card */}
          <div className="panel observe-card">
            <h2>Controlled Observation Run</h2>
            <p className="card-subtext">Collects a bounded sequence of observations to observe limiter transitions.</p>

            <div className="form-row">
              <div className="form-group">
                <label htmlFor="obs-count">Request Count (2 - 25)</label>
                <input
                  id="obs-count"
                  type="number"
                  min={2}
                  max={25}
                  value={obsCount}
                  onChange={(e) => setObsCount(e.target.value)}
                  disabled={observing}
                />
              </div>
              <div className="form-group">
                <label htmlFor="obs-interval">Interval (ms, 2000–60000)</label>
                <input
                  id="obs-interval"
                  type="number"
                  min={2000}
                  max={60000}
                  step={1}
                  value={obsInterval}
                  onChange={(e) => setObsInterval(e.target.value)}
                  disabled={observing}
                />
              </div>
            </div>

            <div className="budget-notice">
              <strong>Anti-DDoS Safety:</strong> Max 1 observation run active globally. Automatically halts on HTTP 429, quota exhaustion, 401/403, or unexpected redirect.
            </div>

            <button
              type="button"
              className="btn-accent"
              onClick={handleControlledObserve}
              disabled={!verified || !authAck || loading || profileData?.id !== selectedId || inspecting || observing}
            >
              {observing ? 'Collecting Observations...' : `Run Observation (${obsCount} requests)`}
            </button>

            {latestObsResult && (
              <div className="obs-result-box">
                <h3>Observation Run Complete</h3>
                <p><strong>Stop Reason:</strong> {latestObsResult.stopReason}</p>
                <p><strong>Observations Collected:</strong> {latestObsResult.observationCount}</p>
                {onAnalyzeTrace && latestObsResult.trace && (
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={() => onAnalyzeTrace(latestObsResult.trace, { importId: latestObsResult.id, profileId: latestObsResult.profileId })}
                  >
                    Analyze Plausible Algorithms in Analysis Workspace →
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      )}
        </>
      )}
    </div>
  );
}
