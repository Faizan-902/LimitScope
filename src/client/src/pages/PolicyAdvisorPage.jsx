import { POLICY_EXAMPLE } from '../../../shared/policy-example.js';
import { useState, useEffect, useRef } from 'react';
import { api } from '../api/client.js';
import { MODELS } from '../data/models.js';

function hasMatchingInference(latestInference, inferenceTraceSource, profileId) {
  return Boolean(latestInference?.id && latestInference?.result && inferenceTraceSource?.importId && inferenceTraceSource.profileId === profileId);
}

export default function PolicyAdvisorPage({ profiles = [], activeProfileId, latestInference, inferenceTraceSource, onNavigate }) {
  const [selectedId, setSelectedId] = useState(activeProfileId ?? profiles[0]?.id ?? '');
  const [policyData, setPolicyData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [copied, setCopied] = useState(false);
  const [simResult, setSimResult] = useState(null);
  const [simulating, setSimulating] = useState(false);
  const [error, setError] = useState(null);
  const [useInference, setUseInference] = useState(() => hasMatchingInference(latestInference, inferenceTraceSource, selectedId));
  const selectionVersion = useRef(0);
  const policyVersion = useRef(0);
  const copyTimeout = useRef(null);

  useEffect(() => () => clearTimeout(copyTimeout.current), []);

  useEffect(() => {
    setUseInference(hasMatchingInference(latestInference, inferenceTraceSource, selectedId));
  }, [latestInference, inferenceTraceSource, selectedId]);

  useEffect(() => {
    if (selectedId && profiles.some((profile) => profile.id === selectedId)) return;
    const nextId = profiles.find((profile) => profile.id === activeProfileId)?.id ?? profiles[0]?.id ?? '';
    if (nextId !== selectedId) handleSelectProfile(nextId);
  }, [activeProfileId, profiles, selectedId]);

  useEffect(() => {
    if (!selectedId) return undefined;
    let cancelled = false;
    const version = selectionVersion.current;
    setLoading(true);
    setPolicyData(null);
    setSimResult(null);
    api.getPolicy(selectedId)
      .then((data) => { if (!cancelled && version === selectionVersion.current) { policyVersion.current += 1; setPolicyData(data); } })
      .catch((cause) => {
        if (!cancelled && version === selectionVersion.current && cause.status !== 404) setError(cause.message);
      })
      .finally(() => { if (!cancelled && version === selectionVersion.current) setLoading(false); });
    return () => { cancelled = true; };
  }, [selectedId]);

  function handleSelectProfile(id) {
    selectionVersion.current += 1;
    policyVersion.current += 1;
    setSelectedId(id);
    setPolicyData(null);
    setSimResult(null);
    setError(null);
    setUseInference(false);
    setCopied(false);
    clearTimeout(copyTimeout.current);
    setLoading(false);
    setGenerating(false);
    setSimulating(false);
  }

  async function handleGeneratePolicy() {
    if (!selectedId) return;
    const version = selectionVersion.current;
    setGenerating(true);
    setError(null);
    try {
      const data = await api.generatePolicy(selectedId, {
        ...(useInference && inferenceTraceSource?.profileId === selectedId ? {
          inferenceId: latestInference.id,
          importId: inferenceTraceSource.importId,
        } : {}),
      });
      if (version !== selectionVersion.current) return;
      policyVersion.current += 1;
      setPolicyData(data);
      setSimResult(null);
    } catch (err) {
      if (version === selectionVersion.current) setError(err.message);
    } finally {
      if (version === selectionVersion.current) setGenerating(false);
    }
  }

  const example = policyData?.leadingModel && policyData.leadingModel !== 'generic' && policyData.exportJson?.parameters
    ? null : POLICY_EXAMPLE;

  async function handleSimulate() {
    if (!selectedId) return;
    const selection = selectionVersion.current;
    const policy = policyVersion.current;
    setSimulating(true);
    setError(null);
    try {
      const sim = await api.simulatePolicy(selectedId, {
        model: example?.model ?? policyData.leadingModel,
        parameters: example?.parameters ?? policyData.exportJson.parameters,
        policy: policyData?.recommendations ?? {},
        workload: example?.workload ?? { count: 30 },
      });
      if (selection === selectionVersion.current && policy === policyVersion.current) setSimResult(sim);
    } catch (err) {
      if (selection === selectionVersion.current && policy === policyVersion.current) setError(err.message);
    } finally {
      if (selection === selectionVersion.current) setSimulating(false);
    }
  }

  async function handleCopySnippet() {
    if (!policyData?.clientCodeSnippet) return;
    const selection = selectionVersion.current;
    const policy = policyVersion.current;
    setCopied(false);
    setError(null);
    clearTimeout(copyTimeout.current);
    try {
      await navigator.clipboard.writeText(policyData.clientCodeSnippet);
      if (selection !== selectionVersion.current || policy !== policyVersion.current) return;
      setCopied(true);
      copyTimeout.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      if (selection === selectionVersion.current && policy === policyVersion.current) {
        setError('Could not copy the code snippet. Select and copy the code manually.');
      }
    }
  }

  function downloadFile(content, filename, type) {
    const blob = new Blob([content], { type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  const rec = policyData?.recommendations;
  const tiedModels = policyData?.exportJson?.tiedModels ?? [];
  const regression = simResult?.improvement.isRegression === true;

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
          <h2>No API Profiles Registered Yet</h2>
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
                onChange={(e) => handleSelectProfile(e.target.value)}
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
                disabled={!selectedId || generating || loading}
              >
                {generating ? 'Generating Policy...' : 'Synthesize Policy Advisor'}
              </button>
            </div>
          </div>

      {latestInference?.result && inferenceTraceSource?.profileId === selectedId && (
        <label className="checkbox-row">
          <input type="checkbox" checked={useInference} onChange={(event) => setUseInference(event.target.checked)} />
          <span>Use the latest inference from this profile's saved observations.</span>
        </label>
      )}

      {!policyData && !loading && !error && (
        <div className="panel empty-state">
          <h2>No Client Policy Generated Yet</h2>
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
                {tiedModels.length > 1 && <p>Tied models · {tiedModels.map((model) => MODELS[model]?.label ?? model).join(', ')}</p>}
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
            <h2>Simulate Recommended Policy</h2>
            <p>Compare an unpaced burst with the recommended pacing in virtual time.</p>
            {example && <p role="note">Illustrative example only. No inferred model parameters are available.
              Fixed window of {example.parameters.limit} requests per {example.parameters.windowMs} ms, {example.workload.count} requests total.</p>}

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
                <h3>Simulation Comparison</h3>
                <div className="comparison-columns">
                  <div className="comparison-col naive-col">
                    <h4>Naive Unpaced Run</h4>
                    <p>Accepted: <strong>{simResult.naive.accepted}</strong></p>
                    <p>Rejected (429): <strong className="text-danger">{simResult.naive.rejected}</strong></p>
                    <p>Rejection Rate: <strong>{(simResult.naive.rejectionRate * 100).toFixed(1)}%</strong></p>
                  </div>
                  <div className="comparison-col paced-col">
                    <h4>Paced Policy Run</h4>
                    <p>Accepted: <strong>{simResult.paced.accepted}</strong></p>
                    <p>Rejected (429): <strong className={regression ? 'text-danger' : 'text-success'}>{simResult.paced.rejected}</strong></p>
                    <p>Rejection Rate: <strong>{(simResult.paced.rejectionRate * 100).toFixed(1)}%</strong></p>
                  </div>
                </div>

                <div className={`improvement-summary${regression ? ' improvement-regression' : ''}`}>
                  {regression && <p><strong>Regression. Pacing increased rejections.</strong></p>}
                  <p><strong>{regression ? 'Additional rejections' : 'Rejections Avoided'}:</strong> {Math.abs(simResult.improvement.rejectionsAvoided)}</p>
                  <p><strong>{regression ? 'Rejection rate increase' : 'Rejection Reduction'}:</strong> {(Math.abs(simResult.improvement.rejectionRateReduction) * 100).toFixed(1)}%</p>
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
