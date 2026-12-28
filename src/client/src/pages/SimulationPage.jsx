import { useResultFocus } from '../components/useResultFocus.js';
import { useState } from 'react';
import { DeleteAnalysisButton } from '../components/DeleteAnalysisButton.jsx';
import { api } from '../api/client.js';
import { MODELS, MODEL_KEYS, formatNumber } from '../data/models.js';
import { Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';
import { TracePanel } from '../components/TracePanel.jsx';

const WORKLOADS = [
  ['sequential', 'Sequential', 'Requests arrive after a fixed interval.'],
  ['burst', 'Burst', 'All requests arrive at virtual time zero.'],
  ['steady', 'Steady', 'Requests are spaced across the duration.'],
  ['boundary', 'Near boundaries', 'Requests cluster around model timing boundaries.'],
  ['random', 'Seeded random', 'Sorted request times repeat with the same seed.'],
];

function parseDraft(value) {
  return String(value).trim() === '' ? NaN : Number(value);
}

export default function SimulationPage({ user, onShowAuth, latestSimulation, onSimulationComplete, onUseTrace, onDelete }) {
  const resultRef = useResultFocus(latestSimulation?.id);
  const [model, setModel] = useState('fixed-window');
  const [parameters, setParameters] = useState({ ...MODELS['fixed-window'].defaults });
  const [workloadType, setWorkloadType] = useState('sequential');
  const [requestCount, setRequestCount] = useState(24);
  const [durationMs, setDurationMs] = useState(10_000);
  const [intervalMs, setIntervalMs] = useState(100);
  const [seed, setSeed] = useState(42);
  const [noiseEnabled, setNoiseEnabled] = useState(false);
  const [noiseRate, setNoiseRate] = useState(5);
  const [noiseSeed, setNoiseSeed] = useState(99);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [validation, setValidation] = useState('');

  const trace = latestSimulation?.trace;
  const chosenDescription = MODELS[model].description;

  function chooseModel(next) {
    setModel(next);
    setParameters({ ...MODELS[next].defaults });
    setValidation('');
  }

  function updateParameter(key, value) {
    setParameters((current) => ({ ...current, [key]: value }));
    setValidation('');
  }

  function validate({ parameters, requestCount, durationMs, intervalMs, seed, noiseSeed, noiseRate }) {
    if (!Number.isSafeInteger(requestCount) || requestCount < 0 || requestCount > 2000) return 'Request count must be from 0 through 2,000.';
    if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > 86_400_000) return 'Duration must be from 0 through 86,400,000 ms.';
    for (const field of MODELS[model].parameters) {
      const value = parameters[field.key];
      if (!Number.isFinite(value) || value < field.min || (field.integer && !Number.isSafeInteger(value))) return `${field.label} must be a valid ${field.integer ? 'positive whole number' : 'positive number'}.`;
    }
    if (workloadType === 'sequential' && (!Number.isFinite(intervalMs) || intervalMs < 0)) return 'Inter-arrival time must be a non-negative number.';
    if (workloadType === 'sequential' && requestCount > 0 && (requestCount - 1) * intervalMs > durationMs) return 'The sequential intervals exceed the simulation duration.';
    if (workloadType === 'boundary' && requestCount > 0) {
      const boundaryPeriod = parameters.windowMs ?? (1000 / (parameters.refillRatePerSecond ?? parameters.leakRatePerSecond));
      const countBoundaries = Math.ceil(requestCount / 3);
      if (countBoundaries * boundaryPeriod + Math.min(1, boundaryPeriod / 4) > durationMs) return 'Increase the duration to fit all boundary-near requests.';
    }
    if (workloadType === 'random' && (!Number.isSafeInteger(seed) || seed < 0 || seed > 0xffff_ffff)) return 'Seeded random workloads need a seed from 0 through 4,294,967,295.';
    if (noiseEnabled && (!Number.isSafeInteger(noiseSeed) || noiseSeed < 0 || noiseSeed > 0xffff_ffff)) return 'Noise needs a seed from 0 through 4,294,967,295.';
    if (noiseEnabled && (!Number.isFinite(noiseRate) || noiseRate < 0 || noiseRate > 25)) return 'Noise rate must be from 0 through 25 percent.';
    return '';
  }

  async function run(event) {
    event.preventDefault();
    if (!user?.id) { onShowAuth?.(); return; }
    const input = {
      parameters: Object.fromEntries(Object.entries(parameters).map(([key, value]) => [key, parseDraft(value)])),
      requestCount: parseDraft(requestCount),
      durationMs: parseDraft(durationMs),
      intervalMs: parseDraft(intervalMs),
      seed: parseDraft(seed),
      noiseRate: parseDraft(noiseRate),
      noiseSeed: parseDraft(noiseSeed),
    };
    const message = validate(input);
    setValidation(message);
    setError('');
    if (message || loading) return;
    setLoading(true);
    try {
      const workload = { type: workloadType };
      if (workloadType === 'sequential') workload.interArrivalMs = input.intervalMs;
      const body = {
        model,
        parameters: input.parameters,
        requestCount: input.requestCount,
        durationMs: input.durationMs,
        workload,
        ...(workloadType === 'random' ? { seed: input.seed } : {}),
        ...(noiseEnabled ? { noise: { enabled: true, rate: input.noiseRate / 100, seed: input.noiseSeed } } : {}),
      };
      const result = await api.createSimulation(body);
      onSimulationComplete(result);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Workspace / simulation" title="Build a request trace." aside={<span className="limit-chip">API cap · 2,000 requests</span>}>
        Start with the default settings to see which requests get through. All requests are simulated.
      </PageHeader>

      <div className="simulation-layout">
        <form className="panel form-panel" noValidate onSubmit={run}>
          <SectionHeading title="Simulation setup" detail="1,000 milliseconds (ms) = 1 second." />
          <div className="field-group">
            <label htmlFor="simulation-model">Limiter model</label>
            <select id="simulation-model" value={model} onChange={(event) => chooseModel(event.target.value)}>
              {MODEL_KEYS.map((key) => <option key={key} value={key}>{MODELS[key].label}</option>)}
            </select>
            <p className="field-hint">{chosenDescription}</p>
          </div>

          <fieldset className="parameter-fieldset">
            <legend>Model parameters</legend>
            <div className="form-grid">
              {MODELS[model].parameters.map((field) => (
                <div className="field-group" key={field.key}>
                  <label htmlFor={`simulation-${field.key}`}>{field.label}</label>
                  <input id={`simulation-${field.key}`} type="number" min={field.min} step={field.step} value={parameters[field.key]} onChange={(event) => updateParameter(field.key, event.target.value)} required />
                </div>
              ))}
            </div>
          </fieldset>

          <fieldset className="parameter-fieldset">
            <legend>Workload</legend>
            <div className="field-group">
              <label htmlFor="workload-type">Request pattern</label>
              <select id="workload-type" value={workloadType} onChange={(event) => setWorkloadType(event.target.value)}>
                {WORKLOADS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
              <p className="field-hint">{WORKLOADS.find(([value]) => value === workloadType)?.[2]}</p>
            </div>
            <div className="form-grid">
              <div className="field-group"><label htmlFor="request-count">Request count</label><input id="request-count" type="number" min="0" max="2000" step="1" value={requestCount} onChange={(event) => setRequestCount(event.target.value)} /></div>
              <div className="field-group"><label htmlFor="duration-ms">Duration (ms)</label><input id="duration-ms" type="number" min="0" max="86400000" step="any" value={durationMs} onChange={(event) => setDurationMs(event.target.value)} /></div>
              {workloadType === 'sequential' && <div className="field-group"><label htmlFor="inter-arrival">Inter-arrival time (ms)</label><input id="inter-arrival" type="number" min="0" step="any" value={intervalMs} onChange={(event) => setIntervalMs(event.target.value)} /></div>}
              {workloadType === 'random' && <div className="field-group"><label htmlFor="workload-seed">Workload seed</label><input id="workload-seed" type="number" min="0" max="4294967295" step="1" value={seed} onChange={(event) => setSeed(event.target.value)} /></div>}
            </div>
          </fieldset>

          <details><summary>Advanced settings for noisy data</summary>
          <fieldset className="parameter-fieldset noise-fieldset">
            <legend>Observation noise</legend>
            <label className="checkbox-row"><input type="checkbox" checked={noiseEnabled} onChange={(event) => setNoiseEnabled(event.target.checked)} /><span><strong>Corrupt a controlled share of outcomes</strong><small>Noise flips observations only; limiter behavior stays unchanged.</small></span></label>
            {noiseEnabled && <div className="form-grid noise-fields">
              <div className="field-group"><label htmlFor="noise-rate">Noise rate (%)</label><input id="noise-rate" type="number" min="0" max="25" step="0.1" value={noiseRate} onChange={(event) => setNoiseRate(event.target.value)} /></div>
              <div className="field-group"><label htmlFor="noise-seed">Noise seed</label><input id="noise-seed" type="number" min="0" max="4294967295" step="1" value={noiseSeed} onChange={(event) => setNoiseSeed(event.target.value)} /></div>
            </div>}
          </fieldset></details>

          {(validation || error) && <Notice tone="error" title={validation ? 'Check the simulation settings' : 'Simulation failed'}>{validation || error}</Notice>}
          <div className="form-submit-row"><span className="field-hint">Results are saved by the API and returned with a record ID.</span><button className="button button-primary" type="submit" disabled={loading || (!user?.id && !onShowAuth)}>{!user?.id ? 'Sign in to generate trace' : loading ? 'Generating trace…' : 'Generate trace'}</button></div>
        </form>

        <div className="simulation-results" ref={resultRef} tabIndex={-1} role="region" aria-label="Simulation results">
          {trace ? <TracePanel trace={trace} recordId={latestSimulation.id} onUse={onUseTrace} /> : (
            <section className="panel result-placeholder"><SectionHeading title="Trace output" detail="Your observations will appear here." /><div className="placeholder-lines" aria-hidden="true"><span /><span /><span /><span /></div><p>Each request is evaluated at a virtual timestamp. No external system is contacted.</p></section>
          )}
          {latestSimulation && <div className="success-banner"><span aria-hidden="true">✓</span><div><strong>Trace generated and saved</strong><code>{latestSimulation.id}</code></div></div>}
          {latestSimulation?.id && onDelete && <DeleteAnalysisButton key={latestSimulation.id} resource="simulations" recordId={latestSimulation.id} label="simulation" onDeleted={onDelete} />}
          {latestSimulation && <p className="parameter-caption">Simulated with {MODELS[latestSimulation.configuration.model]?.label} · {Object.entries(latestSimulation.configuration.parameters).map(([key, value]) => `${key}: ${formatNumber(value)}`).join(' · ')}</p>}
        </div>
      </div>
    </div>
  );
}
