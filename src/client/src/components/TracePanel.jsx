import { useId } from 'react';
import { EmptyState, SectionHeading } from './Notice.jsx';
import { formatNumber } from '../data/models.js';

export function TraceTimeline({ observations }) {
  const id = useId();
  if (!observations?.length) return null;
  const width = 720;
  const margin = 14;
  const plotWidth = width - margin * 2;
  const step = observations.length > 1 ? plotWidth / (observations.length - 1) : 0;
  return (
    <div className="timeline-wrap">
      <svg className="trace-timeline" viewBox={`0 0 ${width} 76`} role="img" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
        <title id={`${id}-title`}>Request outcome sequence</title>
        <desc id={`${id}-description`}>Requests are shown in trace order. Accepted requests sit on the upper line; rejected requests sit on the lower line. Read timestamps in the table below.</desc>
        <line x1={margin} x2={width - margin} y1="23" y2="23" className="timeline-guide" />
        <line x1={margin} x2={width - margin} y1="53" y2="53" className="timeline-guide" />
        <text x="14" y="17" className="timeline-label">ACCEPTED</text>
        <text x="14" y="70" className="timeline-label">REJECTED</text>
        {observations.map((item, index) => {
          const x = observations.length > 1 ? margin + (step * index) : width / 2;
          const y = item.accepted ? 23 : 53;
          return <circle key={item.requestId} cx={x} cy={y} r="5" className={item.accepted ? 'timeline-accepted' : 'timeline-rejected'} />;
        })}
      </svg>
      <div className="timeline-scale"><span>Request order</span><span>{observations.length} observations</span></div>
    </div>
  );
}

export function TracePanel({ trace, title = 'Observable trace', onUse, recordId }) {
  if (!trace) {
    return <section className="panel"><SectionHeading title={title} /><EmptyState title="No trace yet">Run a simulation or paste a trace in the next workspace.</EmptyState></section>;
  }
  return (
    <section className="panel trace-panel">
      <SectionHeading
        title={title}
        detail={recordId ? `Saved simulation · ${recordId}` : 'Observed timestamps and outcomes only'}
        action={onUse && <button className="button button-secondary" type="button" onClick={onUse}>Use in inference</button>}
      />
      <div className="trace-summary" aria-label="Trace metadata">
        <div><span>Requests</span><strong>{trace.metadata.requestCount}</strong></div>
        <div><span>Duration</span><strong>{formatNumber(trace.metadata.durationMs)} ms</strong></div>
        <div><span>Workload</span><strong>{trace.metadata.workload.type}</strong></div>
        <div><span>Noise changes</span><strong>{trace.metadata.noise.alteredObservations}</strong></div>
      </div>
      <TraceTimeline observations={trace.observations} />
      <div className="table-scroll trace-table-wrap">
        <table className="data-table trace-table">
          <caption>Trace observations, in virtual time order</caption>
          <thead><tr><th scope="col">Request</th><th scope="col">Timestamp</th><th scope="col">Outcome</th></tr></thead>
          <tbody>
            {trace.observations.map((item) => (
              <tr key={item.requestId}>
                <td className="mono-text">{item.requestId}</td>
                <td className="mono-text">{formatNumber(item.timestampMs)} <span className="unit">ms</span></td>
                <td><span className={`outcome outcome-${item.accepted ? 'accepted' : 'rejected'}`}><span aria-hidden="true">{item.accepted ? '✓' : '×'}</span>{item.accepted ? 'Accepted' : 'Rejected'}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="trace-caveat">This trace contains the observed outcome for each request. It does not include hidden limiter configuration or uncorrupted decisions.</p>
    </section>
  );
}
