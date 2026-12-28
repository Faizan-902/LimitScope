import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { MODELS, formatPercent } from '../data/models.js';
import { EmptyState, Notice, SectionHeading } from '../components/Notice.jsx';
import { RecordLookup } from '../components/RecordLookup.jsx';
import { ObservatoryHero } from '../components/ObservatoryHero.jsx';

const WORKFLOW_STEPS = [
  ['observations', 'Register API Profile', 'Choose a name for your logs. The API address is optional.', 'Set up a profile'],
  ['observations', 'Import your logs', 'Paste or upload CSV or JSON, then check the timeline before saving.', 'Open imports'],
  ['inference', 'Compare rate limits', 'See which models explain your results and where they disagree.', 'Run inference'],
  ['policy', 'Client Policy Advisor', 'Use your saved results to test how often your app should send requests.', 'Review pacing'],
  ['simulation', 'Simulation', 'Generate sample requests without contacting an API.', 'Open simulator'],
  ['compare', 'Compare two APIs', 'Review differences between two saved profiles.', 'Compare profiles'],
  ['inspect', 'Inspect Reported Limits', 'Optional. Only for authorized endpoints where active inspection is enabled.', 'Review inspection settings'],
  ['account', 'Account & Security', 'Manage sign-in and check your email verification status.', 'Manage account'],
];

function percent(value) {
  return Number.isFinite(value) ? formatPercent(value) : 'Not reported';
}

export default function OverviewPage({
  onNavigate,
  connection,
  user,
  profiles = [],
  latestSimulation,
  latestInference,
  onSelectProfile,
}) {
  const [history, setHistory] = useState([]);
  const [historyState, setHistoryState] = useState('loading');
  const [historyError, setHistoryError] = useState('');
  const historyVersion = useRef(0);
  const userId = user?.id ?? null;

  const loadHistory = useCallback(async () => {
    const version = ++historyVersion.current;
    if (!userId) {
      setHistory([]);
      setHistoryState('guest');
      setHistoryError('');
      return;
    }
    setHistoryState('loading');
    setHistoryError('');
    try {
      const payload = await api.listBenchmarks(5);
      if (historyVersion.current !== version) return;
      setHistory(Array.isArray(payload?.items) ? payload.items : []);
      setHistoryState('loaded');
    } catch (error) {
      if (historyVersion.current !== version) return;
      setHistoryError(error.message);
      setHistoryState('error');
    }
  }, [userId]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  return (
    <div className="page-stack overview-observatory">
      <ObservatoryHero onNavigate={onNavigate} />
      {/* Connectivity & Operational Health Banner */}
      {connection.state === 'offline' && (
        <Notice tone="error" title="Backend connection failed">
          {connection.message ?? 'The API is temporarily unavailable. Please try again shortly.'}
        </Notice>
      )}

      {connection.state === 'online' && connection.ready === false && <Notice tone="error" title="Database unavailable">Saved work may be unavailable. Try again shortly.</Notice>}
      {[0, 4].map(offset => (
        <section className="workspace-section" key={offset}>
          <SectionHeading
            title={offset ? 'Other tools' : 'Primary Investigation Workflow'}
            detail={offset ? 'Use these when you need them.' : 'Start here if you have authorized API logs. Sign in to save and analyze them.'}
          />
          <div className="workflow-steps-grid">
            {WORKFLOW_STEPS.slice(offset, offset + 4).map(([id, title, description, action], index) => (
              <div className="workflow-step-card" key={title}>
                {!offset && <div className="step-badge">0{index + 1}</div>}
                <h3>{title}</h3>
                <p>{description}</p>
                <button type="button" className="step-action-btn" onClick={() => onNavigate(id === 'account' && !user ? 'auth' : id)}>
                  {action} <span aria-hidden="true">→</span>
                </button>
              </div>
            ))}
          </div>
        </section>
      ))}

      {/* Two Column Section: Registered Profiles & Session/Benchmark Activity */}
      <div className="overview-columns">
        {/* Left: Registered API Profiles */}
        <section className="panel overview-profiles-panel">
          <SectionHeading
            title={`Registered API Profiles (${profiles.length})`}
            detail="Your saved APIs and request logs."
            action={
              <button
                className="text-button"
                type="button"
                onClick={() => onNavigate('observations')}
              >
                + Add Profile
              </button>
            }
          />

          {profiles.length === 0 ? (
            <EmptyState title="No API profiles registered yet">
              Create a profile to organize your logs and compare results.
            </EmptyState>
          ) : (
            <div className="overview-profile-list">
              {profiles.slice(0, 6).map((p) => (
                <div key={p.id} className="overview-profile-item">
                  <div className="profile-main-meta">
                    <strong>{p.name}</strong>
                    <code>{p.base_url || 'No HTTPS endpoint (import only)'}</code>
                    <small>Created {new Date(p.created_at).toLocaleDateString()}</small>
                  </div>
                  <div className="profile-actions-strip">
                    <button
                      type="button"
                      className="btn-sm btn-secondary"
                      onClick={() => {
                        if (onSelectProfile) onSelectProfile(p.id);
                        onNavigate('inspect');
                      }}
                    >
                      Inspect
                    </button>
                    <button
                      type="button"
                      className="btn-sm btn-secondary"
                      onClick={() => {
                        if (onSelectProfile) onSelectProfile(p.id);
                        onNavigate('policy');
                      }}
                    >
                      Policy
                    </button>
                    <button
                      type="button"
                      className="btn-sm btn-secondary"
                      onClick={() => {
                        if (onSelectProfile) onSelectProfile(p.id);
                        onNavigate('history');
                      }}
                    >
                      History
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Right: Active Session & Benchmark Activity */}
        <section className="panel overview-results">
          <SectionHeading
            title="Active Session State"
            detail="Transient simulations, inferences, and latest benchmark metrics."
          />

          {!latestSimulation && !latestInference ? (
            <div style={{ marginBottom: '16px' }}>
              <EmptyState title="No active simulation or inference in memory">
                Run a simulation in the lab or score candidate algorithms to see session details.
              </EmptyState>
            </div>
          ) : (
            <div className="session-records" style={{ marginBottom: '20px' }}>
              {latestSimulation && (
                <div className="session-record">
                  <span className="record-kind">SIMULATION</span>
                  <strong>{MODELS[latestSimulation.configuration.model]?.label ?? latestSimulation.configuration.model}</strong>
                  <code>{latestSimulation.id}</code>
                  <button className="text-button" type="button" onClick={() => onNavigate('simulation')}>
                    View trace
                  </button>
                </div>
              )}
              {latestInference && (
                <div className="session-record">
                  <span className="record-kind">INFERENCE</span>
                  <strong>{latestInference.result.bestCandidates.length} tied-best candidate{latestInference.result.bestCandidates.length === 1 ? '' : 's'}</strong>
                  <code>{latestInference.id}</code>
                  <button className="text-button" type="button" onClick={() => onNavigate('inference')}>
                    View ranking
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Recent Benchmarks */}
          <div style={{ marginTop: '20px' }}>
            <SectionHeading
              title="Recent Benchmarks"
              detail="Fixed synthetic workload benchmark runs."
              action={
                <button className="text-button" type="button" onClick={() => onNavigate('benchmarks')}>
                  Open benchmarks
                </button>
              }
            />
            {historyState === 'loading' && <p className="loading-line" role="status">Loading benchmark history…</p>}
            {historyState === 'guest' && <p className="field-hint">Sign in to view your saved benchmark summaries.</p>}
            {historyState === 'error' && (
              <Notice tone="error" title="Could not load benchmark history" onRetry={loadHistory}>
                {historyError}
              </Notice>
            )}
            {historyState === 'loaded' && history.length === 0 && (
              <EmptyState title="No benchmark runs yet">
                Run the fixed benchmark to measure model separation accuracy.
              </EmptyState>
            )}
            {historyState === 'loaded' && history.length > 0 && (
              <div className="history-list">
                {history.map((item) => {
                  const summary = item.summary ?? {};
                  return (
                    <div className="history-row" key={item.id}>
                      <div>
                        <strong>{summary.trialCount ?? item.trial_count ?? 0} trials</strong>
                        <span>{item.id}</span>
                      </div>
                      <div className="history-score">
                        <strong>{percent(summary.topRankedModelAccuracy)}</strong>
                        <span>model in best set</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>

      <RecordLookup />
    </div>
  );
}
