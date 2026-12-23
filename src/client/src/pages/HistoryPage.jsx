import { useState, useEffect } from 'react';
import { api } from '../api/client.js';

export default function HistoryPage({ profiles = [], activeProfileId, onNavigate }) {
  const [selectedId, setSelectedId] = useState(activeProfileId ?? profiles[0]?.id ?? '');
  const [inspections, setInspections] = useState([]);
  const [imports, setImports] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const profileId = profiles.some((profile) => profile.id === selectedId)
    ? selectedId
    : profiles.find((profile) => profile.id === activeProfileId)?.id ?? profiles[0]?.id ?? '';

  useEffect(() => {
    let cancelled = false;
    setInspections([]);
    setImports([]);
    setError(null);
    if (!profileId) { setLoading(false); return undefined; }
    setLoading(true);
    api.getApiProfile(profileId)
      .then((data) => {
        if (cancelled) return;
        setInspections(data.inspections ?? []);
        setImports(data.imports ?? []);
      })
      .catch((err) => { if (!cancelled) setError(err.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [profileId]);

  return (
    <div className="workspace-view">
      <div className="workspace-header">
        <h1>Observation & Inspection History</h1>
        <p>Review historical inspection snapshots, changes in reported headers, and imported trace telemetry.</p>
      </div>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {profiles.length === 0 ? (
        <div className="panel empty-state">
          <span className="empty-mark" aria-hidden="true">◷</span>
          <h2>No API Profiles Registered Yet</h2>
          <p>Register an API profile to view historical inspection snapshots and observation imports.</p>
          {onNavigate && (
            <div style={{ marginTop: '16px' }}>
              <button
                type="button"
                className="btn-primary"
                onClick={() => onNavigate('observations')}
              >
                Register an API Profile →
              </button>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="panel form-row">
            <div className="form-group" style={{ flex: 1 }}>
              <label htmlFor="history-profile-select">Select API Profile</label>
              <select
                id="history-profile-select"
                value={profileId}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
          </div>

      {loading && <p role="status">Loading profile history…</p>}
      <div className="history-sections-grid" aria-busy={loading}>
        <div className="panel history-col">
          <h2>Inspection Snapshots ({inspections.length})</h2>
          {inspections.length === 0 ? (
            <p className="empty-subtext">No inspection snapshots recorded yet. Use the Inspect API workspace to perform one-shot inspection.</p>
          ) : (
            <div className="timeline-list">
              {inspections.map((item, idx) => {
                const prev = inspections[idx + 1];
                const previousLimit = prev?.extractedLimits?.limit;
                const currentLimit = item.extractedLimits?.limit;
                const quotaChanged = previousLimit != null && currentLimit != null && previousLimit !== currentLimit;
                return (
                  <div key={item.id} className="timeline-item">
                    <div className="timeline-header">
                      <span className="timeline-time">{new Date(item.createdAt).toLocaleString()}</span>
                      <span className={`status-pill status-${item.httpStatus === 200 ? 'ok' : 'warn'}`}>
                        HTTP {item.httpStatus}
                      </span>
                    </div>
                    <div className="timeline-body">
                      <div>Limit: <strong>{item.extractedLimits?.limit ?? 'N/A'}</strong></div>
                      <div>Remaining: <strong>{item.extractedLimits?.remaining ?? 'N/A'}</strong></div>
                      <div>Reset In: <strong>{item.extractedLimits?.resetSeconds != null ? `${item.extractedLimits.resetSeconds}s` : 'N/A'}</strong></div>
                      {quotaChanged && (
                        <div className="quota-change-alert">
                          ⚠️ Quota limit changed from {previousLimit} to {currentLimit}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="panel history-col">
          <h2>Observation Imports ({imports.length})</h2>
          {imports.length === 0 ? (
            <p className="empty-subtext">No observation imports stored yet for this profile.</p>
          ) : (
            <div className="timeline-list">
              {imports.map((item) => (
                <div key={item.id} className="timeline-item">
                  <div className="timeline-header">
                    <span className="timeline-time">{new Date(item.created_at).toLocaleString()}</span>
                    <span className="badge badge-format">{item.source_format?.toUpperCase()}</span>
                  </div>
                  <div className="timeline-body">
                    <div>Observations: <strong>{item.observation_count}</strong></div>
                    <div>Import ID: <code>{item.id.slice(0, 8)}...</code></div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
        </>
      )}
    </div>
  );
}
