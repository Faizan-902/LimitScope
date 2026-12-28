import { useResultFocus } from '../components/useResultFocus.js';
import { FitReport, TrafficReport } from '../components/Reports.jsx';
import { useCallback, useMemo, useState } from 'react';
import { DeleteAnalysisButton } from '../components/DeleteAnalysisButton.jsx';
import { api } from '../api/client.js';
import { MODELS, buildObservableTrace, formatNumber, formatPercent } from '../data/models.js';
import { EmptyState, Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';
import { SearchSpaceEditor } from '../components/SearchSpaceEditor.jsx';
import { TraceInput } from '../components/TraceInput.jsx';

function compactPredictions(values = []) {
  if (values.length <= 48) return values.map((value) => value ? '1' : '0').join('');
  return `${values.slice(0, 48).map((value) => value ? '1' : '0').join('')}… (${values.length})`;
}

function Explanation({ id }) {
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState('');
  const [error, setError] = useState('');

  async function explain() {
    setLoading(true);
    setError('');
    try {
      const result = await api.explainInference(id);
      setText(result.explanation);
    } catch (failure) {
      setError(failure.message);
    } finally {
      setLoading(false);
    }
  }

  return <section className="panel">
    <SectionHeading title="AI explanation" detail="Only model names and summary counts are shared with Groq when you click. AI can make mistakes." />
    {!text && <button className="button button-primary" type="button" disabled={loading} onClick={explain}>
      {loading ? 'Explaining…' : 'Explain with Groq'}
    </button>}
    <div role="status">{text && <p>{text}</p>}</div>
    {error && <Notice tone="error" title="Explanation unavailable">{error}</Notice>}
  </section>;
}

function CandidateTable({ result }) {
  const bestIds = new Set((result.bestCandidates ?? []).map((candidate) => candidate.candidateId));
  return (
    <div className="table-scroll">
      <table className="data-table candidate-table">
        <caption>Candidate scores and predicted outcomes · 1 accepted, 0 rejected</caption>
        <thead><tr><th scope="col">Rank</th><th scope="col">Model and parameters</th><th scope="col">Matches</th><th scope="col">Mismatches</th><th scope="col">Mismatch rate</th><th scope="col">Fit heuristic</th><th scope="col">Predictions</th></tr></thead>
        <tbody>
          {(result.ranking ?? []).map((candidate, index) => {
            const tied = bestIds.has(candidate.candidateId);
            return <tr className={tied ? 'candidate-best' : ''} key={candidate.candidateId}>
              <td>{tied ? <span className="best-rank">Best tie</span> : index + 1}</td>
              <td><strong>{MODELS[candidate.model]?.label ?? candidate.model}</strong><code>{Object.entries(candidate.parameters ?? {}).map(([key, value]) => `${key}=${formatNumber(value)}`).join(' · ')}</code></td>
              <td>{candidate.matchingObservations}</td>
              <td>{candidate.mismatchCount}</td>
              <td>{formatPercent(candidate.mismatchRate)}</td>
              <td><strong>{formatPercent(candidate.fitScore)}</strong><span className="subcell">heuristic</span></td>
              <td><code className="prediction-sequence" title={(candidate.predictedOutcomes ?? []).map((value) => value ? 'accepted' : 'rejected').join(', ')}>{compactPredictions(candidate.predictedOutcomes)}</code></td>
            </tr>;
          })}
        </tbody>
      </table>
    </div>
  );
}

function AmbiguityReport({ result }) {
  const ambiguity = result.ambiguity ?? {};
  const equivalentGroups = (ambiguity.observationalEquivalenceGroups ?? []).filter((group) => group.candidateIds?.length > 1);
  const ambiguousModels = Object.entries(ambiguity.parameterAmbiguity ?? {}).filter(([, ambiguous]) => ambiguous).map(([model]) => MODELS[model]?.label ?? model);
  return (
    <section className="panel ambiguity-panel">
      <SectionHeading title="What the trace can resolve" detail="Tied models matched the same number of requests. Their order does not indicate a winner." />
      <div className="ambiguity-grid">
        <div className={`ambiguity-item ${ambiguity.modelAmbiguity ? 'ambiguity-present' : ''}`}><span>Model ambiguity</span><strong>{ambiguity.modelAmbiguity ? 'Multiple models tie' : 'No model tie'}</strong><p>{ambiguity.modelAmbiguity ? `Best set includes ${ambiguity.bestModels?.map((model) => MODELS[model]?.label ?? model).join(', ')}.` : 'One model appears among the best-scoring candidates.'}</p></div>
        <div className={`ambiguity-item ${ambiguousModels.length ? 'ambiguity-present' : ''}`}><span>Parameter ambiguity</span><strong>{ambiguousModels.length ? 'Multiple configurations tie' : 'No parameter tie in best models'}</strong><p>{ambiguousModels.length ? ambiguousModels.join(', ') : 'Each best model has one tied-best configuration.'}</p></div>
        <div className={`ambiguity-item ${equivalentGroups.length ? 'ambiguity-present' : ''}`}><span>Observational equivalence</span><strong>{equivalentGroups.length ? `${equivalentGroups.length} identical prediction group${equivalentGroups.length === 1 ? '' : 's'}` : 'No equivalent candidates'}</strong><p>{equivalentGroups.length ? equivalentGroups.map((group) => `${group.candidateIds.length} candidates predict the same trace`).join('; ') : 'No evaluated candidates share a complete outcome sequence.'}</p></div>
      </div>
    </section>
  );
}

export default function InferencePage({ user, onShowAuth, latestTrace, latestTraceLabel, latestTraceSource, latestInference, onInferenceComplete, onNavigateToPolicy, onDelete }) {
  const resultRef = useResultFocus(latestInference?.id);
  const [trace, setTrace] = useState(latestTrace ?? null);
  const [gridDraft, setGridDraft] = useState(null);
  const [gridError, setGridError] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const workEstimate = useMemo(() => {
    if (!gridDraft?.grid || !trace?.observations) return null;
    return gridDraft.candidateCount * trace.observations.length;
  }, [gridDraft, trace]);
  const handleGridChange = useCallback((draft, message) => {
    setGridDraft(draft);
    setGridError(message ?? '');
  }, []);

  async function runInference(event) {
    event.preventDefault();
    if (!user?.id) { onShowAuth?.(); return; }
    setError('');
    if (!trace) { setError('Choose a simulation trace or paste an observable trace.'); return; }
    if (gridError || !gridDraft?.grid) { setError(gridError || 'Create a valid candidate search space.'); return; }
    if (workEstimate > 25_000) { setError('This search exceeds 25,000 candidate-request evaluations. Reduce the grid or trace length.'); return; }
    if (loading) return;
    setLoading(true);
    try {
      const observableTrace = buildObservableTrace(trace);
      const result = await api.infer({ trace: observableTrace, searchSpace: gridDraft.grid });
      onInferenceComplete({ ...result, result: result.result }, observableTrace, gridDraft.grid, trace === latestTrace ? latestTraceSource : null);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Workspace / inference" title="Compare competing explanations." aside={<span className="limit-chip">Finite search · 100 candidates max</span>}>
        Choose a simulation or imported log. Run inference to see which rate limits best match the accepted and rejected requests.
      </PageHeader>
      <form className="inference-form" onSubmit={runInference}>
        <section className="panel form-panel">
          <SectionHeading title="Observed evidence" detail="Only observable trace fields are sent to inference." />
          {latestTraceSource && trace === latestTrace && trace?.observations?.length > 0 && <TrafficReport records={trace.observations} />}
          <TraceInput latestTrace={latestTrace} latestTraceLabel={latestTraceLabel} onChangeTrace={setTrace} />
        </section>
        <section className="panel form-panel">
          <SectionHeading title="Candidate configurations" detail="Try the defaults first. Each combination of settings counts as one candidate." />
          <SearchSpaceEditor onChange={handleGridChange} />
          {gridDraft && <p className={`work-estimate ${workEstimate > 25_000 ? 'work-estimate-error' : ''}`} aria-live="polite">{gridDraft.candidateCount} candidates × {trace?.observations?.length ?? '—'} observations = {workEstimate ?? '—'} evaluations</p>}
          {gridError && <p className="field-error" role="alert">{gridError}</p>}
          <div className="method-note"><strong>How to read fit</strong><span>Fit score is matching observations divided by trace length. It is a heuristic, not a probability. Search covers only the values shown above.</span></div>
          {error && <Notice tone="error" title="Inference could not run">{error}</Notice>}
          <div className="form-submit-row"><span className="field-hint">The server validates the full trace and search bounds again.</span><button className="button button-primary" type="submit" disabled={loading || (!user?.id && !onShowAuth)}>{!user?.id ? 'Sign in to run inference' : loading ? 'Scoring candidates…' : 'Run inference'}</button></div>
        </section>
      </form>

      {latestInference ? <div className="page-stack result-stack" ref={resultRef} tabIndex={-1} role="region" aria-label="Inference results">
        <section className="panel inference-summary-panel">
          <div className="inference-summary-title">
            <div>
              <p className="page-kicker">Saved inference · {latestInference.id}</p>
              <h2>{latestInference.result.bestCandidates.length} tied-best candidate{latestInference.result.bestCandidates.length === 1 ? '' : 's'}</h2>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="limit-chip">{latestInference.result.observationCount} observations</span>
              {onNavigateToPolicy && (
                <button type="button" className="button button-primary" onClick={onNavigateToPolicy}>
                  Synthesize Client Policy →
                </button>
              )}
            </div>
          </div>
          <p>Every tied-best candidate has the same mismatch count. Ordering in the table is for readability and does not indicate which one is the real limiter.</p>
          {latestInference.id && onDelete && <DeleteAnalysisButton key={latestInference.id} resource="inference" recordId={latestInference.id} label="inference" onDeleted={onDelete} />}
        </section>
        <FitReport result={latestInference.result} />
        <AmbiguityReport result={latestInference.result} />
        {latestInference.aiAvailable && latestInference.id && <Explanation key={latestInference.id} id={latestInference.id} />}
        <section className="panel"><SectionHeading title="Candidate ranking" detail={`${latestInference.result.candidateCount} candidates · ${latestInference.result.candidateRequestEvaluations} candidate-request evaluations`} /><CandidateTable result={latestInference.result} /></section>
      </div> : <section className="panel result-placeholder"><SectionHeading title="Inference result" detail="Candidate scores and ambiguity evidence will appear here." /><EmptyState title="No inference in this session">Choose an observable trace and a finite candidate grid to compare models.</EmptyState></section>}
    </div>
  );
}
