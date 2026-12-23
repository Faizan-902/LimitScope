import { useState } from 'react';
import { api } from '../api/client.js';

export function DeleteAnalysisButton({ resource, recordId, label, onDeleted }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    if (!window.confirm(`Delete this saved ${label}?`)) return;
    setPending(true);
    setError('');
    try {
      await api.deleteRecord(resource, recordId);
      onDeleted(recordId);
    } catch (cause) {
      setError(cause.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <div>
      <button className="button button-danger" type="button" disabled={pending} onClick={remove}>
        {pending ? 'Deleting…' : `Delete ${label}`}
      </button>
      {error && <p className="notice notice-error" role="alert">{error}</p>}
    </div>
  );
}
