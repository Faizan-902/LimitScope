import { useState } from 'react';
import { api } from '../api/client.js';
import { Notice } from './Notice.jsx';

const RECORD_TYPES = [
  ['simulations', 'Simulation'],
  ['inference', 'Inference'],
  ['experiments', 'Experiment'],
  ['benchmarks', 'Benchmark'],
];

export function RecordLookup() {
  const [kind, setKind] = useState('simulations');
  const [id, setId] = useState('');
  const [record, setRecord] = useState(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function retrieve(event) {
    event.preventDefault();
    if (!id.trim()) {
      setError('Enter a record ID returned by LimitScope.');
      return;
    }
    setLoading(true);
    setError('');
    setRecord(null);
    try {
      setRecord(await api.getRecord(kind, id.trim()));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="panel">
      <div className="section-heading"><div><h2>Open a saved result</h2><p>Retrieve a record when you have its ID.</p></div></div>
      <form className="record-lookup-form" onSubmit={retrieve}>
        <div className="field-group"><label htmlFor="record-kind">Record type</label>
          <select id="record-kind" value={kind} onChange={(event) => setKind(event.target.value)}>
            {RECORD_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className="field-group record-id-field"><label htmlFor="record-id">Record ID</label>
          <input id="record-id" value={id} onChange={(event) => setId(event.target.value)} placeholder="UUID from a previous result" autoComplete="off" />
        </div>
        <button className="button button-secondary" type="submit" disabled={loading}>{loading ? 'Loading…' : 'Retrieve result'}</button>
      </form>
      {error && <Notice tone="error" title="Record unavailable">{error}</Notice>}
      {loading && <p className="loading-line" role="status">Retrieving saved record…</p>}
      {record && <div className="record-preview"><p className="success-line"><span aria-hidden="true">✓</span> Saved record loaded</p><pre>{JSON.stringify(record, null, 2)}</pre></div>}
    </section>
  );
}
