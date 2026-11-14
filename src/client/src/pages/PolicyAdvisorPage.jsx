import { useState, useEffect } from 'react';
import { api } from '../api/client.js';

export default function PolicyAdvisorPage({ profiles = [], activeProfileId, latestInference, onNavigate }) {
  const [selectedId, setSelectedId] = useState(activeProfileId ?? profiles[0]?.id ?? '');
  const [policyData, setPolicyData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [simResult, setSimResult] = useState(null);
  const [simulating, setSimulating] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!selectedId) return;
    setLoading(true);
    api.getPolicy(selectedId)
      .then((data) => setPolicyData(data))
      .catch(() => setPolicyData(null))
      .finally(() => setLoading(false));
  }, [selectedId]);

  async function handleGeneratePolicy() {
    if (!selectedId) return;
    setGenerating(true);
    setError(null);
    try {
      const data = await api.generatePolicy(selectedId, {
        inferenceResult: latestInference ?? undefined,
      });
      setPolicyData(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setGenerating(false);
    }
  }

  async function handleSimulate() {
    if (!selectedId) return;
    setSimulating(true);
    try {
      const sim = await api.simulatePolicy(selectedId, {
        model: policyData?.leadingModel ?? 'fixed-window',
        parameters: policyData?.exportJson?.parameters ?? { limit: 10, windowMs: 1000 },
        policy: policyData?.recommendations ?? {},
        workload: { count: 30 },
      });
      setSimResult(sim);
    } catch (err) {
      setError(err.message);
    } finally {
      setSimulating(false);
    }
  }

  function handleCopySnippet() {
    if (!policyData?.clientCodeSnippet) return;
    navigator.clipboard.writeText(policyData.clientCodeSnippet);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  function downloadFile(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }

  const rec = policyData?.recommendations;

  return (
    <div className="workspace-view">
      <div className="workspace-header">
        <h1>Algorithm-Aware Client Policy Advisor</h1>
        <p>Generates conservative pacing, backpressure, and backoff recommendations based on observed rate-limit behavior.</p>
      </div>

      {error && (
        <div className="notice notice-error" role="alert">
          {error}
        </div>
      )}

      {profiles.length === 0 ? (
        <div className="panel empty-state">
          <span className="empty-mark" aria-hidden="true">⚡</span>
          <h3>No API Profiles Registered Yet</h3>
          <p>Register an API profile and import or inspect rate-limit observations to synthesize an algorithm-aware client policy.</p>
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
              <label htmlFor="policy-profile-select">Select API Profile</label>
              <select
                id="policy-profile-select"
                value={selectedId}
                onChange={(e) => setSelectedId(e.target.value)}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div style={{ display: 'flex', alignItems: 'flex-end' }}>
              <button
                type="button"
                className="btn-primary"
                onClick={handleGeneratePolicy}
                disabled={!selectedId || generating}
              >
                {generating ? 'Generating Policy...' : 'Synthesize Policy Advisor'}
              </button>
            </div>
          </div>

      {!policyData && !loading && (
        <div className="panel empty-state">
          <h3>No Client Policy Generated Yet</h3>
          <p>Click "Synthesize Policy Advisor" above to generate algorithm-aware pacing recommendations for this API.</p>
        </div>
      )}

      {policyData && rec && (
        <div className="policy-layout">
          {/* Main Recommendations Grid */}
          <div className="panel recommendations-panel">
            <div className="panel-header-with-actions">
              <div>
                <h2>Recommended Client Parameters</h2>
                <span className="badge badge-model">{policyData.leadingModel}</span>
                {policyData.isAmbiguous && <span className="badge badge-ambiguous">Ambiguous Evidence</span>}
              </div>
              <div className="export-actions">
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => downloadFile(JSON.stringify(policyData.exportJson, null, 2), 'client-policy.json', 'application/json')}
                >
                  Download JSON
                </button>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => downloadFile(policyData.markdownReport, 'client-policy-report.md', 'text/markdown')}
                >
                  Download Markdown
                </button>
              </div>
            </div>

            <div className="policy-cards-grid">
              <div className="policy-metric-card">
                <span className="policy-metric-label">Safe Request Budget</span>
                <span className="policy-metric-val">{rec.safeRequestBudget?.value}</span>
                <span className="policy-metric-unit">{rec.safeRequestBudget?.unit}</span>
                <span className={`tag tag-${rec.safeRequestBudget?.tag?.toLowerCase().replace(/\s+/g, '-')}`}>
                  {rec.safeRequestBudget?.tag}
                </span>
                <p className="policy-metric-desc">{rec.safeRequestBudget?.explanation}</p>
              </div>

              <div className="policy-metric-card">
                <span className="policy-metric-label">Suggested Interval</span>
                <span className="policy-metric-val">{rec.suggestedIntervalMs?.value} ms</span>
                <span className="policy-metric-unit">{rec.suggestedIntervalMs?.unit}</span>
                <span className={`tag tag-${rec.suggestedIntervalMs?.tag?.toLowerCase().replace(/\s+/g, '-')}`}>
                  {rec.suggestedIntervalMs?.tag}
                </span>
                <p className="policy-metric-desc">{rec.suggestedIntervalMs?.explanation}</p>
              </div>

              <div className="policy-metric-card">
                <span className="policy-metric-label">Cooldown / Base Delay</span>
                <span className="policy-metric-val">{rec.cooldownMs?.value} ms</span>
                <span className="policy-metric-unit">{rec.cooldownMs?.unit}</span>
                <span className={`tag tag-${rec.cooldownMs?.tag?.toLowerCase().replace(/\s+/g, '-')}`}>
                  {rec.cooldownMs?.tag}
                </span>
                <p className="policy-metric-desc">{rec.cooldownMs?.explanation}</p>
              </div>

              <div className="policy-metric-card">
                <span className="policy-metric-label">Max In-Flight Concurrency</span>
                <span className="policy-metric-val">{rec.maxInFlightRequests?.value}</span>
                <span className="policy-metric-unit">{rec.maxInFlightRequests?.unit}</span>
                <span className={`tag tag-${rec.maxInFlightRequests?.tag?.toLowerCase().replace(/\s+/g, '-')}`}>
                  {rec.maxInFlightRequests?.tag}
                </span>
                <p className="policy-metric-desc">{rec.maxInFlightRequests?.explanation}</p>
              </div>
            </div>

            {/* Model Guidance */}
            <div className="model-guidance-section">
              <h3>Algorithm-Specific Guidance</h3>
              {policyData.modelGuidance?.map((g, idx) => (
                <div key={idx} className="guidance-item">
                  <strong>{g.title}</strong>
                  <p>{g.text}</p>
                </div>
              ))}
            </div>

            {/* Client Code Snippet */}
            <div className="snippet-section">
              <div className="snippet-header">
                <h3>Copyable Client Implementation (JavaScript)</h3>
                <button type="button" className="btn-secondary" onClick={handleCopySnippet}>
                  {copied ? '✓ Copied' : 'Copy Code Snippet'}
                </button>
              </div>
              <pre className="code-block">{policyData.clientCodeSnippet}</pre>
            </div>
          </div>

          {/* Policy Simulation Widget */}
          <div className="panel simulation-widget-panel">
            <h3>Simulate Recommended Policy</h3>
            <p>Runs a virtual test comparing unpaced burst client behavior against this recommended policy.</p>

            <button
              type="button"
              className="btn-accent"
              onClick={handleSimulate}
              disabled={simulating}
            >
              {simulating ? 'Running Simulation...' : 'Simulate Policy vs Naive Workload'}
            </button>

            {simResult && (
              <div className="sim-comparison-results">
                <h4>Simulation Comparison</h4>
                <div className="comparison-columns">
                  <div className="comparison-col naive-col">
                    <h5>Naive Unpaced Run</h5>
                    <p>Accepted: <strong>{simResult.naive.accepted}</strong></p>
                    <p>Rejected (429): <strong className="text-danger">{simResult.naive.rejected}</strong></p>
                    <p>Rejection Rate: <strong>{(simResult.naive.rejectionRate * 100).toFixed(1)}%</strong></p>
                  </div>
                  <div className="comparison-col paced-col">
                    <h5>Paced Policy Run</h5>
                    <p>Accepted: <strong>{simResult.paced.accepted}</strong></p>
                    <p>Rejected (429): <strong className="text-success">{simResult.paced.rejected}</strong></p>
                    <p>Rejection Rate: <strong>{(simResult.paced.rejectionRate * 100).toFixed(1)}%</strong></p>
                  </div>
                </div>

                <div className="improvement-summary">
                  <p><strong>Rejections Avoided:</strong> {simResult.improvement.rejectionsAvoided}</p>
                  <p><strong>Rejection Reduction:</strong> {(simResult.improvement.rejectionRateReduction * 100).toFixed(1)}%</p>
                </div>
                <small className="disclaimer">{simResult.note}</small>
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
