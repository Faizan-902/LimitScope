import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';

export default function ComparisonPage({ profiles = [], onNavigate }) {
  const [profileIdA, setProfileIdA] = useState(profiles[0]?.id ?? '');
  const [profileIdB, setProfileIdB] = useState(profiles[1]?.id ?? profiles[0]?.id ?? '');
  const [comparison, setComparison] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const requestVersion = useRef(0);

  useEffect(() => {
    requestVersion.current += 1;
    setComparison(null);
    setError(null);
    setLoading(false);
    return () => { requestVersion.current += 1; };
  }, [profileIdA, profileIdB, profiles]);

  useEffect(() => {
    if (profiles.length > 0) {
      if (!profileIdA || !profiles.some((p) => p.id === profileIdA)) {
        setProfileIdA(profiles[0]?.id ?? '');
      }
      if (!profileIdB || !profiles.some((p) => p.id === profileIdB)) {
        setProfileIdB(profiles[1]?.id ?? profiles[0]?.id ?? '');
      }
    }
  }, [profiles, profileIdA, profileIdB]);

  async function handleCompare() {
    if (!profileIdA || !profileIdB || profileIdA === profileIdB || loading) return;
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    setComparison(null);
    try {
      const data = await api.compareProfiles({ profileIdA, profileIdB });
      if (version === requestVersion.current) setComparison(data);
    } catch (err) {
      if (version === requestVersion.current) setError(err.message);
    } finally {
      if (version === requestVersion.current) setLoading(false);
    }
  }

  return (
    <div className="workspace-view">
      <div className="workspace-header">
        <h1>Optional API Comparison</h1>
        <p>Compare reported rate limits, observed behavior, and client policies between two registered APIs side-by-side.</p>
      </div>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      <div className="panel form-row">
        <div className="form-group" style={{ flex: 1 }}>
          <label htmlFor="compare-profile-a">API Profile A</label>
          <select
            id="compare-profile-a"
            value={profileIdA}
            onChange={(e) => setProfileIdA(e.target.value)}
          >
            {profiles.length === 0 && <option value="">No registered profiles</option>}
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>

        <div className="form-group" style={{ flex: 1 }}>
          <label htmlFor="compare-profile-b">API Profile B</label>
          <select
            id="compare-profile-b"
            value={profileIdB}
            onChange={(e) => setProfileIdB(e.target.value)}
          >
            {profiles.length === 0 && <option value="">No registered profiles</option>}
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </div>

        <div style={{ display: 'flex', alignItems: 'flex-end' }}>
          <button
            type="button"
            className="btn-primary"
            onClick={handleCompare}
            disabled={loading || profiles.length < 2 || profileIdA === profileIdB}
          >
            {loading ? 'Comparing...' : 'Compare APIs'}
          </button>
        </div>
        {profiles.length >= 2 && profileIdA === profileIdB && (
          <p className="field-hint" style={{ width: '100%', margin: '4px 0 0', color: 'var(--ink-soft)' }}>
            Select two distinct API profiles to compare their limits and policies.
          </p>
        )}
      </div>

      {profiles.length < 2 && (
        <div className="notice notice-info">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%', flexWrap: 'wrap', gap: '8px' }}>
            <span>At least two registered API profiles are needed to perform a side-by-side comparison.</span>
            {onNavigate && (
              <button
                type="button"
                className="button button-secondary notice-action"
                onClick={() => onNavigate('observations')}
              >
                Register API Profile →
              </button>
            )}
          </div>
        </div>
      )}

      {comparison && (
        <div className="comparison-grid">
          <div className="panel comparison-card">
            <h2>{comparison.profileA.profile?.name}</h2>
            <div className="metric-row">
              <span>Endpoint:</span>
              <code>{comparison.profileA.profile?.base_url ?? 'None'}</code>
            </div>
            <div className="metric-row">
              <span>Reported Limit:</span>
              <strong>{comparison.profileA.latestSnapshot?.extractedLimits?.limit ?? 'Not reported'}</strong>
            </div>
            <div className="metric-row">
              <span>Remaining Quota:</span>
              <strong>{comparison.profileA.latestSnapshot?.extractedLimits?.remaining ?? 'Not reported'}</strong>
            </div>
            <div className="metric-row">
              <span>Observations Imported:</span>
              <strong>{comparison.profileA.importCount}</strong>
            </div>
            <div className="metric-row">
              <span>Recommended Interval:</span>
              <strong>{comparison.profileA.policy?.recommendations?.suggestedIntervalMs?.value ? `${comparison.profileA.policy.recommendations.suggestedIntervalMs.value} ms` : 'Not generated'}</strong>
            </div>
            <div className="metric-row">
              <span>Cooldown Duration:</span>
              <strong>{comparison.profileA.policy?.recommendations?.cooldownMs?.value ? `${comparison.profileA.policy.recommendations.cooldownMs.value} ms` : 'Not generated'}</strong>
            </div>
          </div>

          <div className="panel comparison-card">
            <h2>{comparison.profileB.profile?.name}</h2>
            <div className="metric-row">
              <span>Endpoint:</span>
              <code>{comparison.profileB.profile?.base_url ?? 'None'}</code>
            </div>
            <div className="metric-row">
              <span>Reported Limit:</span>
              <strong>{comparison.profileB.latestSnapshot?.extractedLimits?.limit ?? 'Not reported'}</strong>
            </div>
            <div className="metric-row">
              <span>Remaining Quota:</span>
              <strong>{comparison.profileB.latestSnapshot?.extractedLimits?.remaining ?? 'Not reported'}</strong>
            </div>
            <div className="metric-row">
              <span>Observations Imported:</span>
              <strong>{comparison.profileB.importCount}</strong>
            </div>
            <div className="metric-row">
              <span>Recommended Interval:</span>
              <strong>{comparison.profileB.policy?.recommendations?.suggestedIntervalMs?.value ? `${comparison.profileB.policy.recommendations.suggestedIntervalMs.value} ms` : 'Not generated'}</strong>
            </div>
            <div className="metric-row">
              <span>Cooldown Duration:</span>
              <strong>{comparison.profileB.policy?.recommendations?.cooldownMs?.value ? `${comparison.profileB.policy.recommendations.cooldownMs.value} ms` : 'Not generated'}</strong>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
