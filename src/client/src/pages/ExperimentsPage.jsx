import { useCallback, useState } from 'react';
import { DeleteAnalysisButton } from '../components/DeleteAnalysisButton.jsx';
import { api } from '../api/client.js';
import { MODELS, buildObservableTrace, formatNumber, formatPercent } from '../data/models.js';
import { EmptyState, Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';
import { SearchSpaceEditor } from '../components/SearchSpaceEditor.jsx';
import { TraceInput } from '../components/TraceInput.jsx';

function OutcomeSequence({ outcomes = [] }) {
  return <span className="outcome-sequence" aria-label={outcomes.map((outcome) => outcome ? 'accepted' : 'rejected').join(', ')}>{outcomes.map((outcome, index) => <span key={index} className={`outcome-dot ${outcome ? 'outcome-dot-accepted' : 'outcome-dot-rejected'}`} title={outcome ? 'Accepted' : 'Rejected'}>{outcome ? '✓' : '×'}</span>)}</span>;
}

function Recommendation({ result }) {
  const recommendation = result.recommendation;
  const explanation = result.noDistinguishingExperiment
    ? 'Every tested schedule produced the same outcome group. This candidate set is observationally indistinguishable under the tested schedules.'
    : `This schedule creates ${recommendation.outcomeGroups.length} distinct outcome groups, separating ${recommendation.separatedCandidatePairs} of ${recommendation.totalCandidatePairs} candidate pairs.`;
  return (
    <div className="page-stack result-stack">
      <section className={`panel recommendation-panel ${result.noDistinguishingExperiment ? 'recommendation-none' : ''}`}>
        <div className="recommendation-head"><div><p className="page-kicker">Saved experiment · {result.id}</p><h2>{result.noDistinguishingExperiment ? 'No tested schedule separates these candidates' : `${recommendation.type[0].toUpperCase()}${recommendation.type.slice(1)} schedule recommended`}</h2></div><div className="recommendation-score"><strong>{formatPercent(recommendation.separationScore)}</strong><span>candidate-pair separation</span></div></div>
        <p>{explanation}</p>
        <div className="schedule-strip"><span className="schedule-label">Virtual timestamps</span>{recommendation.timestampsMs.map((timestamp, index) => <span className="schedule-time" key={`${timestamp}-${index}`}>{formatNumber(timestamp)}<small>ms</small></span>)}</div>
        <div className="recommendation-meta"><span>{recommendation.separatedCandidatePairs} / {recommendation.totalCandidatePairs} pairs split</span><span>{result.testedScheduleCount} schedules tested</span><span>{result.candidateRequestEvaluations.toLocaleString()} evaluations</span></div>
      </section>
      <section className="panel">
        <SectionHeading title="Predicted outcomes" detail="Each sequence corresponds to a candidate model/configuration. ✓ accepted · × rejected." />
        <div className="table-scroll">
          <table className="data-table experiment-table">
            <caption>Candidate predictions for the recommended schedule</caption>
            <thead><tr><th scope="col">Model</th><th scope="col">Parameters</th><th scope="col">Predicted outcomes</th></tr></thead>
            <tbody>{recommendation.predictions.map((prediction) => <tr key={prediction.candidateId}>
              <td><strong>{MODELS[prediction.model]?.label ?? prediction.model}</strong><code>{prediction.candidateId}</code></td>
              <td><code>{Object.entries(prediction.parameters ?? {}).map(([key, value]) => `${key}=${formatNumber(value)}`).join(' · ')}</code></td>
              <td><OutcomeSequence outcomes={prediction.outcomes} /></td>
            </tr>)}</tbody>
          </table>
        </div>
      </section>
      <section className="panel">
        <SectionHeading title="Outcome groups" detail="Candidates grouped by identical predictions for this schedule." />
        <div className="outcome-groups">{recommendation.outcomeGroups.map((group, index) => <div className="outcome-group" key={`${group.candidateIds.join('|')}-${index}`}><span className="group-label">Group {index + 1}</span><OutcomeSequence outcomes={group.outcomes} /><span className="group-candidates">{group.candidateIds.length} candidate{group.candidateIds.length === 1 ? '' : 's'}</span><code>{group.candidateIds.join(', ')}</code></div>)}</div>
      </section>
    </div>
  );
}

export default function ExperimentsPage({ user, onShowAuth, latestTrace, latestTraceLabel, latestInference, latestInferenceTrace, latestSearchSpace, latestExperiment, onExperimentComplete, onDelete }) {
  const inferenceCount = latestInference?.result?.ranking?.length ?? 0;
  const inferenceAvailable = Boolean(latestInferenceTrace && inferenceCount > 0 && inferenceCount <= 20);
  const [preferInference, setPreferInference] = useState(inferenceAvailable);
  const useInference = preferInference && inferenceAvailable;
  const [trace, setTrace] = useState(useInference ? latestInferenceTrace : latestTrace ?? null);
  const [gridDraft, setGridDraft] = useState(null);
  const [gridError, setGridError] = useState('');
  const [requestCount, setRequestCount] = useState(4);
  const [maxSchedules, setMaxSchedules] = useState(20);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const handleGridChange = useCallback((draft, message) => {
    setGridDraft(draft);
    setGridError(message ?? '');
  }, []);

  function switchSource(inferenceMode) {
    setPreferInference(inferenceMode);
    setTrace(inferenceMode ? latestInferenceTrace : latestTrace ?? null);
    setError('');
  }

  async function run(event) {
    event.preventDefault();
    if (!user?.id) { onShowAuth?.(); return; }
    setError('');
    if (!trace) { setError('Choose a trace before selecting an experiment.'); return; }
    if (!useInference && (gridError || !gridDraft?.grid)) { setError(gridError || 'Create a valid candidate search space.'); return; }
    if (!useInference && gridDraft.candidateCount > 20) { setError('Experiment selection supports at most 20 search candidates. Reduce the grid.'); return; }
    if (!Number.isInteger(Number(requestCount)) || Number(requestCount) < 3 || Number(requestCount) > 10) { setError('Requests per schedule must be a whole number from 3 through 10.'); return; }
    if (!Number.isInteger(Number(maxSchedules)) || Number(maxSchedules) < 1 || Number(maxSchedules) > 20) { setError('Maximum schedules must be a whole number from 1 through 20.'); return; }
    if (loading) return;
    setLoading(true);
    try {
      const body = {
        trace: buildObservableTrace(useInference ? latestInferenceTrace : trace),
        ...(useInference ? { inferenceResult: latestInference.result } : { searchSpace: gridDraft.grid }),
        options: { requestsPerSchedule: Number(requestCount), maxSchedules: Number(maxSchedules) },
      };
      const response = await api.selectExperiment(body);
      onExperimentComplete(response);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Workspace / experiment selection" title="Choose the next informative request." aside={<span className="limit-chip">No new traffic is sent</span>}>
        The backend replays each plausible candidate against bounded virtual schedules and ranks how often their predictions differ.
      </PageHeader>
      <form className="inference-form" noValidate onSubmit={run}>
        <section className="panel form-panel">
          <SectionHeading title="Candidate source" detail="Use a saved inference result or provide a finite grid." />
          <div className="choice-list">
            <label className={`choice-row ${useInference ? 'choice-row-active' : ''}`}><input type="radio" name="experiment-source" checked={useInference} disabled={!inferenceAvailable} onChange={() => switchSource(true)} /><span><strong>Last inference result</strong><small>{inferenceCount > 20 ? 'This inference has more than the experiment API’s 20-candidate input limit.' : inferenceAvailable ? `${inferenceCount} candidates · uses the same trace as that inference` : 'Run inference first to enable this option.'}</small></span></label>
            <label className={`choice-row ${!useInference ? 'choice-row-active' : ''}`}><input type="radio" name="experiment-source" checked={!useInference} onChange={() => switchSource(false)} /><span><strong>Candidate search space</strong><small>Evaluate a new finite grid against a selected trace.</small></span></label>
          </div>
          {useInference ? <TraceInput key="inference-trace" latestTrace={latestTrace} latestTraceLabel={latestTraceLabel} fixedTrace={latestInferenceTrace} onChangeTrace={setTrace} /> : <TraceInput key="grid-trace" latestTrace={latestTrace} latestTraceLabel={latestTraceLabel} onChangeTrace={setTrace} />}
        </section>
        {!useInference && <section className="panel form-panel"><SectionHeading title="Candidate configurations" detail="Experiment selection accepts up to 20 candidates." />
          <SearchSpaceEditor key="experiment-search-grid" initialGrid={latestSearchSpace ?? undefined} onChange={handleGridChange} />
          {gridError && <p className="field-error" role="alert">{gridError}</p>}
          {gridDraft && <p className={`work-estimate ${gridDraft.candidateCount > 20 ? 'work-estimate-error' : ''}`} aria-live="polite">{gridDraft.candidateCount} candidate configurations</p>}
        </section>}
        <section className="panel form-panel">
          <SectionHeading title="Schedule bounds" detail="The backend generates burst, steady, and model-boundary schedules." />
          <div className="form-grid schedule-options">
            <div className="field-group"><label htmlFor="experiment-requests">Requests per schedule</label><input id="experiment-requests" type="number" min="3" max="10" step="1" value={requestCount} onChange={(event) => setRequestCount(event.target.value)} /></div>
            <div className="field-group"><label htmlFor="experiment-max-schedules">Maximum schedules</label><input id="experiment-max-schedules" type="number" min="1" max="20" step="1" value={maxSchedules} onChange={(event) => setMaxSchedules(event.target.value)} /></div>
          </div>
          {error && <Notice tone="error" title="Experiment selection failed">{error}</Notice>}
          <div className="form-submit-row"><span className="field-hint">Predictions are generated in virtual time by the existing API.</span><button className="button button-primary" type="submit" disabled={loading || (!user?.id && !onShowAuth)}>{!user?.id ? 'Sign in to select an experiment' : loading ? 'Evaluating schedules…' : 'Select an experiment'}</button></div>
        </section>
      </form>
      {latestExperiment ? <Recommendation result={latestExperiment.result} /> : <section className="panel result-placeholder"><SectionHeading title="Recommendation" detail="The highest-separation schedule will appear here." /><EmptyState title="No experiment selected">Choose candidates and a trace to compare the proposed schedules.</EmptyState></section>}
      {latestExperiment?.id && onDelete && <DeleteAnalysisButton key={latestExperiment.id} resource="experiments" recordId={latestExperiment.id} label="experiment" onDeleted={onDelete} />}
    </div>
  );
}
