import { useCallback, useEffect, useRef, useState } from 'react';
import { DeleteAnalysisButton } from '../components/DeleteAnalysisButton.jsx';
import { api } from '../api/client.js';
import { formatNumber, formatPercent } from '../data/models.js';
import { EmptyState, Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';

const METRICS = [
  ['topRankedModelAccuracy', 'Model in best set', 'Fraction of trials where the true model appears in the tied-best set.'],
  ['parameterRecoveryAccuracyWhenIdentifiable', 'Parameter recovery', 'Recovery rate on cases the benchmark marks identifiable.'],
  ['ambiguityRate', 'Ambiguity rate', 'Fraction of trials with multiple tied-best candidates.'],
  ['accuracyOnDistinguishableCases', 'Distinguishable-case accuracy', 'Model accuracy for traces marked observationally distinguishable.'],
  ['accuracyOnObservationallyAmbiguousCases', 'Ambiguous-case accuracy', 'Model accuracy for traces marked observationally ambiguous.'],
];

function SummaryMetrics({ summary }) {
  if (!summary) return <EmptyState title="Summary is not available">This record did not include benchmark metrics.</EmptyState>;
  return <>
    <div className="metric-grid">
      {METRICS.map(([key, label, help]) => <div className="metric-cell" key={key} title={help}><span>{label}</span><strong>{formatPercent(summary[key])}</strong></div>)}
    </div>
    <div className="benchmark-counts">
      <div><span>Trials</span><strong>{summary.trialCount ?? '—'}</strong></div>
      <div><span>Identifiable cases</span><strong>{summary.parameterIdentifiableCases ?? '—'}</strong></div>
      <div><span>Undetermined parameters</span><strong>{summary.parameterNotDeterminedCases ?? '—'}</strong></div>
      <div><span>Candidate-request evaluations</span><strong>{formatNumber(summary.totalCandidateRequestEvaluations, 0)}</strong></div>
      <div><span>Average evaluations / trial</span><strong>{formatNumber(summary.averageCandidateRequestEvaluations, 1)}</strong></div>
    </div>
    {summary.classifications && <div className="classification-list" aria-label="Trial classifications">{Object.entries(summary.classifications).map(([label, count]) => <div key={label}><span>{label.replaceAll('-', ' ')}</span><strong>{count}</strong></div>)}</div>}
  </>;
}

function TrialTable({ trials }) {
  if (!trials?.length) return null;
  return <div className="table-scroll">
    <table className="data-table benchmark-table">
      <caption>Measured trial outcomes from this run</caption>
      <thead><tr><th scope="col">Trial</th><th scope="col">Condition</th><th scope="col">Model in best set</th><th scope="col">Parameters recovered</th><th scope="col">Ambiguous</th><th scope="col">Fit score</th><th scope="col">Inference time</th></tr></thead>
      <tbody>{trials.map((trial) => <tr key={trial.name}>
        <td><strong>{trial.name}</strong></td><td>{trial.condition}</td>
        <td>{trial.inference.topRankedModelAccuracy ? 'Yes' : 'No'}</td>
        <td>{trial.inference.parametersRecovered ? 'Yes' : 'No'}</td>
        <td>{trial.inference.ambiguous ? 'Yes' : 'No'}</td>
        <td>{formatPercent(trial.inference.topScore)}</td>
        <td>{formatNumber(trial.inference.inferenceElapsedMs, 2)} ms</td>
      </tr>)}</tbody>
    </table>
  </div>;
}

export default function BenchmarksPage({ user, onShowAuth, latestBenchmark, onBenchmarkComplete, onDelete }) {
  const [history, setHistory] = useState([]);
  const [historyState, setHistoryState] = useState('loading');
  const [historyError, setHistoryError] = useState('');
  const [activeRecord, setActiveRecord] = useState(latestBenchmark ?? null);
  const activeSummary = activeRecord?.result?.summary ?? activeRecord?.summary ?? null;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const historyVersion = useRef(0);
  const accountVersion = useRef(0);
  const recordRequest = useRef(null);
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
      const payload = await api.listBenchmarks(20);
      if (historyVersion.current !== version) return;
      setHistory(Array.isArray(payload?.items) ? payload.items : []);
      setHistoryState('loaded');
    } catch (requestError) {
      if (historyVersion.current !== version) return;
      setHistoryError(requestError.message);
      setHistoryState('error');
    }
  }, [userId]);

  useEffect(() => { loadHistory(); }, [loadHistory]);
  useEffect(() => {
    setActiveRecord(null);
    setSelectedId('');
    setError('');
    setLoading(false);
    return () => {
      historyVersion.current += 1;
      accountVersion.current += 1;
      recordRequest.current?.controller.abort();
    };
  }, [userId]);

  useEffect(() => {
    if (latestBenchmark) {
      setActiveRecord(latestBenchmark);
    }
  }, [latestBenchmark]);

  async function runBenchmark() {
    if (!userId) { onShowAuth?.(); return; }
    if (loading) return;
    const account = accountVersion.current;
    recordRequest.current?.controller.abort();
    setSelectedId('');
    setLoading(true);
    setError('');
    try {
      const result = await api.runBenchmark();
      if (accountVersion.current !== account) return;
      setActiveRecord(result);
      onBenchmarkComplete(result);
      await loadHistory();
    } catch (requestError) {
      if (accountVersion.current === account) setError(requestError.message);
    } finally {
      if (accountVersion.current === account) setLoading(false);
    }
  }

  async function openHistory(id) {
    recordRequest.current?.controller.abort();
    const controller = new AbortController();
    recordRequest.current = { id, controller };
    setSelectedId(id);
    setError('');
    try {
      const record = await api.getRecord('benchmarks', id, { signal: controller.signal });
      if (!controller.signal.aborted) setActiveRecord(record);
    } catch (requestError) {
      if (!controller.signal.aborted) setError(requestError.message);
    } finally {
      if (recordRequest.current?.controller === controller) recordRequest.current = null;
    }
  }

  function deleteCallback(account) {
    return (id) => {
      onDelete(id);
      if (accountVersion.current !== account) return;
      if (recordRequest.current?.id === id) recordRequest.current.controller.abort();
      setHistory((current) => current.filter((item) => item.id !== id));
      setActiveRecord((current) => current?.id === id ? null : current);
      setSelectedId((current) => current === id ? '' : current);
      loadHistory();
    };
  }

  return (
    <div className="page-stack">
      <PageHeader eyebrow="Analysis / benchmarks" title="Measure the fixed benchmark." aside={<span className="limit-chip">11 seeded trials</span>}>
        The API runs one bounded benchmark configuration. Results describe these simulated cases only; they do not establish accuracy on every possible limiter.
      </PageHeader>

      <section className="panel benchmark-run-panel">
        <div><SectionHeading title="Run benchmark" detail="Uses the backend's fixed trace schedules, candidate grid, and noise seeds." />
          <p className="method-note"><strong>Measured timing</strong><span>Inference timings use a local high-resolution clock and vary with machine and system load.</span></p>
        </div>
        <button className="button button-primary" type="button" disabled={loading || (!userId && !onShowAuth)} onClick={runBenchmark}>{!userId ? 'Sign in to run benchmark' : loading ? 'Running 11 trials…' : 'Run fixed benchmark'}</button>
      </section>
      {error && <Notice tone="error" title="Benchmark request failed">{error}</Notice>}

      <div className="benchmark-layout">
        <section className="panel benchmark-history-panel">
          <SectionHeading title="Saved summaries" detail="The API returns the latest 20 benchmark summaries." />
          {historyState === 'guest' && <EmptyState title="Sign in to view saved summaries">Benchmark history belongs to your account.</EmptyState>}
          {historyState === 'loading' && <p className="loading-line" role="status">Loading saved summaries…</p>}
          {historyState === 'error' && <Notice tone="error" title="Could not load saved summaries" onRetry={loadHistory}>{historyError}</Notice>}
          {historyState === 'loaded' && history.length === 0 && <EmptyState title="No benchmark history">Run the fixed benchmark to save a summary.</EmptyState>}
          {historyState === 'loaded' && history.length > 0 && <ul className="saved-benchmark-list">{history.map((item) => <li key={item.id}><button className={selectedId === item.id ? 'saved-benchmark-active' : ''} type="button" disabled={loading} onClick={() => openHistory(item.id)}><span><strong>{item.summary?.trialCount ?? item.trial_count ?? '—'} trials</strong><code>{item.id}</code></span><span className="saved-benchmark-score">{formatPercent(item.summary?.topRankedModelAccuracy)}</span></button></li>)}</ul>}
        </section>

        <section className="panel benchmark-summary-panel">
          <SectionHeading title={activeRecord ? 'Benchmark summary' : 'Results'} detail={activeRecord ? `Record ${activeRecord.id}` : 'Run or retrieve a saved benchmark.'} />
          {activeRecord ? <SummaryMetrics summary={activeSummary} /> : <EmptyState title="No summary selected">Choose a saved benchmark or run the fixed benchmark.</EmptyState>}
          {activeRecord?.id && onDelete && <DeleteAnalysisButton key={activeRecord.id} resource="benchmarks" recordId={activeRecord.id} label="benchmark" onDeleted={deleteCallback(accountVersion.current)} />}
        </section>
      </div>

      {activeRecord?.result?.trials && <section className="panel"><SectionHeading title="Trial detail" detail="Each timing is a local measurement, not a performance guarantee." /><TrialTable trials={activeRecord.result.trials} /></section>}
      <details className="panel metric-definitions">
        <summary>Metric definitions and limits</summary>
        <dl>{METRICS.map(([key, label, help]) => <div key={key}><dt>{label}</dt><dd>{help} Source field: <code>{key}</code>.</dd></div>)}<div><dt>Classification</dt><dd>Trials are labeled incorrect, correct-but-ambiguous, or correct-unique based on the benchmark's fixed ground truth and the tied-best set.</dd></div></dl>
        <p>The benchmark is a small deterministic fixture. Timing, accuracy, and ambiguity rates should not be generalized beyond these 11 trials.</p>
      </details>
    </div>
  );
}
