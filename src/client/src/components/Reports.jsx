import { MODELS } from '../data/models.js';

export function TrafficReport({ records }) {
  if (!records.length) return null;
  const duration = records.at(-1).timestampMs;
  const count = Math.min(12, records.length, Math.floor(duration) + 1);
  const bins = Array.from({ length: count }, () => ({ accepted: 0, rejected: 0 }));
  let rejected = 0;
  for (const row of records) {
    const index = Math.min(count - 1, Math.floor(row.timestampMs * count / (duration || 1)));
    bins[index][row.accepted ? 'accepted' : 'rejected']++;
    if (!row.accepted) rejected++;
  }
  const peak = Math.max(...bins.map(bin => bin.accepted + bin.rejected));
  return <figure className="traffic-report">
    <figcaption><strong>Request outcomes over time</strong>
      <p>{records.length - rejected} accepted · {rejected} rejected ({(100 * rejected / records.length).toFixed(1)}%){records.some(row => Number.isInteger(row.status)) && <> · {records.filter(row => row.status === 429).length} HTTP 429</>}</p>
    </figcaption>
    <svg viewBox="0 0 360 90" width="100%" aria-hidden="true">
      {bins.map(({ accepted, rejected }, i) => {
        const width = 360 / count;
        const base = 90 - accepted * 90 / peak;
        return <g key={i}>
          <rect x={i * width + 2} width={width - 4} y={base} height={90 - base} fill="var(--ink-soft)" />
          <rect x={i * width + 2} width={width - 4} y={base - rejected * 90 / peak} height={rejected * 90 / peak} fill="var(--teal)" />
        </g>;
      })}
    </svg>
    <p className="field-hint">0 to {duration} ms · Accepted below, rejected above · Peak {peak} per interval</p>
    <details><summary>Interval counts</summary>
      <table className="data-table"><thead><tr><th>From (ms)</th><th>Accepted</th><th>Rejected</th></tr></thead>
        <tbody>{bins.map((bin, i) => <tr key={i}><td>{Number((duration * i / count).toFixed(3))}</td><td>{bin.accepted}</td><td>{bin.rejected}</td></tr>)}</tbody>
      </table>
    </details>
  </figure>;
}

export function FitReport({ result }) {
  const scores = new Map();
  for (const candidate of result.ranking ?? []) {
    scores.set(candidate.model, Math.max(scores.get(candidate.model) ?? 0, candidate.matchingObservations));
  }
  if (!scores.size) return null;
  return <section className="panel">
    <h3>Best agreement by model</h3>
    <p className="field-hint">Matching outcomes for each family’s strongest tested configuration. Agreement measures fit to this trace, not certainty.</p>
    {[...scores].map(([model, matches]) => <label key={model} className="fit-row">
      <span>{MODELS[model]?.label ?? model}</span>
      <meter min="0" max={result.observationCount} value={matches} />
      <span>{matches} / {result.observationCount}</span>
    </label>)}
  </section>;
}
