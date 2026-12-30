import { DeleteProfileButton } from '../components/DeleteProfileButton.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { MODELS, MODEL_KEYS, formatPercent } from '../data/models.js';
import { EmptyState, Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';
import { RecordLookup } from '../components/RecordLookup.jsx';
import { ObservatoryHero } from '../components/ObservatoryHero.jsx';

const WORKFLOW_STEPS = [
  {
    step: '01',
    id: 'auth',
    title: 'Account & Security',
    desc: 'Isolate API profiles, inspect safely, and manage credentials with Argon2id and session cookies.',
    actionText: 'Manage account',
  },
  {
    step: '02',
    id: 'observations',
    title: 'Register API Profile',
    desc: 'Register API endpoint metadata, descriptive notes, and authorization acknowledgment.',
    actionText: 'Register API',
  },
  {
    step: '03',
    id: 'inspect',
    title: 'Inspect Reported Limits',
    desc: 'Extract authoritative rate-limit headers with single read-only requests under strict budget guardrails.',
    actionText: 'Inspect endpoint',
  },
  {
    step: '04',
    id: 'observations',
    title: 'Import / Collect Observations',
    desc: 'Import CSV/JSON traces or collect bounded controlled probe telemetry under Anti-DDoS limits.',
    actionText: 'Import observations',
  },
  {
    step: '05',
    id: 'inference',
    title: 'Analyze Candidate Algorithms',
    desc: 'Score candidate limiters across five models: fixed window, sliding log, sliding counter, token bucket, and leaky bucket.',
    actionText: 'Run inference',
  },
  {
    step: '06',
    id: 'policy',
    title: 'Client Policy Advisor',
    desc: 'Synthesize conservative pacing interval, cooldown delay, safe budget, and in-flight limits.',
    actionText: 'Generate policy',
  },
  {
    step: '07',
    id: 'simulation',
    title: 'Simulate Recommended Policy',
    desc: 'Run virtual discrete-event simulation comparing unpaced bursts against recommended client pacing.',
    actionText: 'Simulate policy',
  },
  {
    step: '08',
    id: 'compare',
    title: 'Optional Comparison & Export',
    desc: 'Compare two APIs side-by-side or download policies in machine-readable JSON or Markdown.',
    actionText: 'Compare APIs',
  },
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
  onProfileDeleted,
}) {
  const [history, setHistory] = useState([]);
  const [historyState, setHistoryState] = useState('loading');
  const [historyError, setHistoryError] = useState('');
  const historyVersion = useRef(0);
  const userId = user?.id ?? null;

  const [deletion, setDeletion] = useState(null);

  async function deleteProfile(id) {
    setDeletion({ userId, pending: true });
    try {
      await api.deleteApiProfile(id);
      onProfileDeleted(id);
      setDeletion({ userId, message: 'API profile deleted successfully.' });
    } catch (error) {
      setDeletion({ userId, error: error.message });
    }
  }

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
      <ObservatoryHero onNavigate={onNavigate} connection={connection} profileCount={profiles.length} />
      <div className="overview-introduction">
      <PageHeader
        headingLevel={2}
        eyebrow="LimitScope / API Rate-Limit Intelligence"
        title="API rate-limit intelligence, algorithm analysis & client policy advisor."
      >
        A simulation-first workspace for investigating API rate limits. Inspect reported headers when explicitly authorized,
        infer candidate algorithms, and synthesize conservative client policies from observable evidence.
      </PageHeader>
      </div>

      {/* Connectivity & Operational Health Banner */}
      {connection.state === 'offline' && (
        <Notice tone="error" title="Backend connection failed">
          {connection.message ?? 'The API is temporarily unavailable. Please try again shortly.'}
        </Notice>
      )}

      {/* Auth & Environment Status Strip */}
      <div className="platform-status-strip">
        <div className="status-item">
          <span className="status-label">Authentication:</span>
          {user ? (
            <span className="status-val text-success">
              ✓ Signed in as <strong>{user.email}</strong> {user.emailVerified ? '(Verified)' : '(Unverified)'}
            </span>
          ) : (
            <span className="status-val text-muted">
              Guest Mode · <button type="button" className="text-button" onClick={() => onNavigate('auth')}>Sign In / Register</button>
            </span>
          )}
        </div>

        <div className="status-item">
          <span className="status-label">Database Persistence:</span>
          <span className={`status-val ${connection.ready ? 'text-success' : 'text-warn'}`}>
            {connection.ready ? '● PostgreSQL / Prisma Connected'
              : connection.state === 'checking' ? '○ Checking database'
                : connection.state === 'offline' ? '○ Database status unavailable' : '○ Database unavailable'}
          </span>
        </div>

        <div className="status-item">
          <span className="status-label">Outbound Safety Guard:</span>
          <span className="status-val text-success">
            ✓ SSRF Filter Active · Anti-DDoS Budget Enforced
          </span>
        </div>
      </div>

      {/* Hero Roster Section */}
      <section className="workspace-intro">
        <div className="intro-copy">
          <p className="eyebrow-line">Rate-Limit Intelligence & Policy Advisor Workflow</p>
          <p className="intro-body">
            Move step-by-step from authoritative header inspection to algorithm inference, conservative client pacing,
            and discrete-event policy simulation. Compare two APIs or export ready-to-run client middleware.
          </p>
          <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap' }}>
            <button
              className="button button-primary"
              type="button"
              onClick={() => onNavigate(profiles.length > 0 ? 'inspect' : 'observations')}
            >
              {profiles.length > 0 ? 'Inspect Registered API' : 'Register an API Profile'} <span aria-hidden="true">→</span>
            </button>
            <button
              className="button button-secondary"
              type="button"
              onClick={() => onNavigate('policy')}
            >
              Client Policy Advisor <span aria-hidden="true">⚡</span>
            </button>
          </div>
        </div>
        <div className="model-roster" aria-label="Supported limiter models">
          <div className="roster-heading">
            <span>REFERENCE MODELS</span>
            <strong>05</strong>
          </div>
          {MODEL_KEYS.map((key, index) => (
            <div className="roster-row" key={key}>
              <span className="roster-index">0{index + 1}</span>
              <span>{MODELS[key].label}</span>
              <span className="roster-state" aria-hidden="true" />
            </div>
          ))}
          <div className="roster-foot">Identical observations · Competing hypotheses</div>
        </div>
      </section>

      {/* 8-Step Primary Workflow */}
      <section className="workspace-section" id="investigation-workflow">
        <SectionHeading
          title="Primary Investigation Workflow"
          detail="Complete the end-to-end pipeline with a single registered API, or compare multiple services."
        />
        <div className="workflow-steps-grid">
          {WORKFLOW_STEPS.map((s) => (
            <div className="workflow-step-card" key={s.step}>
              <div className="step-badge">{s.step}</div>
              <h3>{s.title}</h3>
              <p>{s.desc}</p>
              <button
                type="button"
                className="step-action-btn"
                onClick={() => onNavigate(s.id === 'auth' && user ? 'account' : s.id)}
              >
                {s.actionText} <span aria-hidden="true">→</span>
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Two Column Section: Registered Profiles & Session/Benchmark Activity */}
      <div className="overview-columns">
        {/* Left: Registered API Profiles */}
        <section className="panel overview-profiles-panel">
          <SectionHeading
            title={`Registered API Profiles (${profiles.length})`}
            detail="User-isolated API targets and observation telemetry."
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

          {deletion?.userId === userId && deletion.error && <Notice tone="error" title="Could not delete profile">{deletion.error}</Notice>}
          {deletion?.userId === userId && deletion.message && <Notice tone="success">{deletion.message}</Notice>}
          {profiles.length === 0 ? (
            <EmptyState title="No API profiles registered yet">
              Register an API to inspect reported rate limits, import trace telemetry, and generate client pacing policies.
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
                    <DeleteProfileButton profile={p} disabled={deletion?.pending} onConfirm={deleteProfile} />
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

          {/* Outbound Budget Rules Callout */}
          <div className="budget-guardrails-card">
            <h3>Outbound Request Guardrails (Anti-DDoS)</h3>
            <div className="guardrail-limits">
              <div><span>Per-Profile:</span> <strong>Max 30 req/hr · 100 req/day</strong></div>
              <div><span>Target Host:</span> <strong>Max 30 req/hr · 100 req/day</strong></div>
              <div><span>Global Outbound:</span> <strong>Max 60 req/hr · 200 req/day</strong></div>
              <div><span>Concurrency:</span> <strong>1 active request · Queue depth: 2</strong></div>
            </div>
            <p className="guardrail-note">
              Inspection requires active authorization acknowledgment. SSRF protections block private IP ranges, loopback addresses, and cloud metadata endpoints.
            </p>
          </div>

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
