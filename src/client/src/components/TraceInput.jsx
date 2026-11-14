import { useMemo, useState } from 'react';
import { buildObservableTrace } from '../data/models.js';

export function TraceInput({ latestTrace, fixedTrace, latestTraceLabel = 'Latest simulation trace', onChangeTrace }) {
  const [mode, setMode] = useState(fixedTrace ? 'inference' : latestTrace ? 'latest' : 'paste');
  const [raw, setRaw] = useState('');
  const [parseError, setParseError] = useState('');
  const selectedTrace = fixedTrace ?? (mode === 'latest' ? latestTrace : null);
  const sample = useMemo(() => latestTrace ? JSON.stringify(latestTrace, null, 2) : '', [latestTrace]);

  function updateMode(nextMode) {
    setMode(nextMode);
    setParseError('');
    if (nextMode === 'latest' && latestTrace) onChangeTrace(latestTrace);
    if (nextMode === 'paste') onChangeTrace(null);
    if (nextMode === 'inference' && fixedTrace) onChangeTrace(fixedTrace);
  }

  function parseTrace(value) {
    setRaw(value);
    setParseError('');
    try {
      const parsed = JSON.parse(value);
      onChangeTrace(buildObservableTrace(parsed));
    } catch (error) {
      onChangeTrace(null);
      if (value.trim()) setParseError(error instanceof SyntaxError ? 'Trace JSON could not be parsed.' : error.message);
    }
  }

  return (
    <fieldset className="trace-source-fieldset">
      <legend>Trace source</legend>
      {fixedTrace ? (
        <div className="selected-trace-card"><strong>Last inference trace</strong><span>{fixedTrace.metadata.requestCount} observations · used with its matching inference result</span></div>
      ) : (
        <>
          <div className="segmented-control" role="group" aria-label="Choose trace source">
            <button type="button" className={mode === 'latest' ? 'is-selected' : ''} disabled={!latestTrace} onClick={() => updateMode('latest')}>{latestTraceLabel.replace(/ trace$/i, '')}</button>
            <button type="button" className={mode === 'paste' ? 'is-selected' : ''} onClick={() => updateMode('paste')}>Paste trace JSON</button>
          </div>
          {mode === 'latest' && latestTrace && (
            <div className="selected-trace-card"><strong>{latestTraceLabel}</strong><span>{latestTrace.metadata.requestCount} observations · {latestTrace.metadata.workload.type} workload</span></div>
          )}
          {mode === 'paste' && (
            <div className="field-group">
              <label htmlFor="trace-json">Observable trace JSON</label>
              <textarea
                id="trace-json"
                className="code-input trace-json-input"
                spellCheck="false"
                value={raw}
                onChange={(event) => parseTrace(event.target.value)}
                placeholder={sample || '{ "schemaVersion": 1, "metadata": { … }, "observations": [ … ] }'}
                rows={8}
                aria-describedby={parseError ? 'trace-parse-error' : 'trace-json-hint'}
              />
              <p id={parseError ? 'trace-parse-error' : 'trace-json-hint'} className={parseError ? 'field-error' : 'field-hint'}>
                {parseError || 'The client sends only schema fields for the observable trace. Hidden ground-truth fields are discarded.'}
              </p>
            </div>
          )}
        </>
      )}
      {selectedTrace && !fixedTrace && <span className="sr-only">Selected trace has {selectedTrace.metadata.requestCount} observations.</span>}
    </fieldset>
  );
}
