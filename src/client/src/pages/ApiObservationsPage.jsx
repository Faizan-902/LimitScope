import { DeleteProfileButton } from '../components/DeleteProfileButton.jsx';
import { TrafficReport } from '../components/Reports.jsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';
import { EmptyState, Notice, PageHeader, SectionHeading } from '../components/Notice.jsx';
import { MAX_IMPORT_BYTES, MAX_IMPORT_BODY_BYTES } from '../../../shared/import-limits.js';

function parseStatusCodes(value, label) {
  const parts = value.split(',').map((part) => part.trim());
  if (parts.at(-1) === '') parts.pop();
  if (parts.length > 50 || parts.some((part) => !/^[1-5]\d{2}$/.test(part))) {
    throw new Error(`${label} status codes must be comma-separated numbers from 100 through 599 (up to 50 codes).`);
  }
  return parts.map(Number);
}

export default function ApiObservationsPage({
  user,
  onShowAuth,
  onNavigate,
  onAnalyze,
  onProfileCreated,
  onProfileDeleted,
  onImportDeleted,
}) {
  const [profiles, setProfiles] = useState([]);
  const [profile, setProfile] = useState(null);
  const [profileImports, setProfileImports] = useState([]);
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [fileText, setFileText] = useState('');
  const [format, setFormat] = useState('csv');
  const [timeField, setTimeField] = useState('timestamp');
  const [statusField, setStatusField] = useState('status');
  const [outcomeField, setOutcomeField] = useState('accepted');
  const [acceptedCodes, setAcceptedCodes] = useState('200, 201, 202, 204');
  const [rejectedCodes, setRejectedCodes] = useState('429');
  const [preview, setPreview] = useState(null);
  const [pendingImport, setPendingImport] = useState(null);
  const previewVersion = useRef(0);
  const listVersion = useRef(0);
  const accountVersion = useRef(0);
  const [registerError, setRegisterError] = useState('');
  const [importError, setImportError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const userId = user?.id ?? null;

  function invalidatePreview() {
    previewVersion.current += 1;
    setPreview(null);
    setPendingImport(null);
    setMessage('');
    return previewVersion.current;
  }

  function importRequest() {
    const accepted = parseStatusCodes(acceptedCodes, 'Accepted');
    const rejected = parseStatusCodes(rejectedCodes, 'Rejected');
    if (accepted.some((code) => rejected.includes(code))) {
      throw new Error('A status code cannot be both accepted and rejected.');
    }
    return { format, content: fileText, mapping: { timestamp: timeField, status: statusField, accepted: outcomeField }, statusMapping: { accepted, rejected } };
  }

  async function readImportFile(event) {
    const input = event.currentTarget;
    const file = input.files?.[0];
    if (!file) return;
    const version = invalidatePreview();
    setFileText('');
    setImportError('');
    if (file.size > MAX_IMPORT_BYTES) {
      input.value = '';
      setImportError('Import files are limited to 256 KiB. Choose a smaller CSV or JSON file.');
      return;
    }
    setFormat(file.name.toLowerCase().endsWith('.json') ? 'json' : 'csv');
    try {
      const text = await file.text();
      if (previewVersion.current === version) setFileText(text);
    } catch {
      if (previewVersion.current !== version) return;
      input.value = '';
      setImportError('Could not read the selected file.');
    }
  }

  const loadProfiles = useCallback(async () => {
    const version = ++listVersion.current;
    if (userId === null) {
      setProfiles([]);
      setRegisterError('');
      return;
    }
    try {
      const result = await api.listApiProfiles();
      if (listVersion.current !== version) return;
      setProfiles(result.items ?? []);
      setRegisterError('');
    } catch (cause) {
      if (listVersion.current !== version) return;
      if (cause?.status === 401 || cause?.code === 'UNAUTHORIZED') {
        setProfiles([]);
      } else {
        setRegisterError(cause.message);
      }
    }
  }, [userId]);

  async function openProfile(item) {
    const version = invalidatePreview();
    setFileText(''); setProfile(item); setProfileImports([]); setImportError('');
    try {
      const detail = await api.getApiProfile(item.id);
      if (previewVersion.current === version) { setProfile(detail); setProfileImports(detail.imports ?? []); }
    } catch (cause) { if (previewVersion.current === version) setImportError(cause.message); }
  }

  useEffect(() => { loadProfiles(); }, [loadProfiles]);
  useEffect(() => {
    setProfiles([]); setProfile(null); setProfileImports([]);
    setPreview(null); setPendingImport(null); setFileText('');
    setName(''); setBaseUrl(''); setNotes('');
    setRegisterError(''); setImportError(''); setMessage(''); setBusy(false); setDeleting(false);
    return () => {
      accountVersion.current += 1;
      previewVersion.current += 1;
      listVersion.current += 1;
    };
  }, [userId]);

  async function register(event) {
    event.preventDefault(); setBusy(true); setRegisterError('');
    const version = accountVersion.current;

    if (user === null) {
      setRegisterError('Authentication is required to register and isolate API profiles. Please sign in or create an account.');
      setBusy(false);
      if (onShowAuth) onShowAuth();
      else if (onNavigate) onNavigate('auth');
      return;
    }

    try {
      const saved = await api.createApiProfile({ name, baseUrl: baseUrl || null, notes: notes || null });
      if (accountVersion.current !== version) return;
      onProfileCreated?.(saved);
      invalidatePreview(); setFileText(''); setProfile(saved); setName(''); setBaseUrl(''); setNotes(''); setMessage('API profile registered. Its URL is descriptive metadata only.'); await loadProfiles();
    } catch (cause) {
      if (accountVersion.current !== version) return;
      if (cause?.status === 401 || cause?.code === 'UNAUTHORIZED') {
        setRegisterError('Authentication session expired or required. Please sign in to register API profiles.');
        if (onShowAuth) onShowAuth();
        else if (onNavigate) onNavigate('auth');
      } else {
        setRegisterError(cause.message);
      }
    } finally { if (accountVersion.current === version) setBusy(false); }
  }

  async function handleDeleteProfile(id) {
    setBusy(true); setRegisterError('');
    setDeleting(true);
    const version = accountVersion.current;
    try {
      await api.deleteApiProfile(id);
      onProfileDeleted?.(id);
      if (accountVersion.current !== version) return;
      listVersion.current += 1;
      setProfiles(current => current.filter(item => item.id !== id));
      if (profile?.id === id) {
        setProfile(null);
        invalidatePreview();
        setProfileImports([]);
        setFileText('');
        setImportError('');
      }
      setMessage('API profile deleted successfully.');
    } catch (cause) {
      if (accountVersion.current !== version) return;
      if (cause?.status === 401 || cause?.code === 'UNAUTHORIZED') {
        setRegisterError('Authentication is required. Please sign in to delete API profiles.');
        if (onShowAuth) onShowAuth();
      } else {
        setRegisterError(cause.message);
      }
    } finally {
      if (accountVersion.current === version) {
        setBusy(false);
        setDeleting(false);
      }
    }
  }

  async function prepareImport(event) {
    event.preventDefault(); setBusy(true); setImportError('');
    const version = invalidatePreview();
    const account = accountVersion.current;
    try {
      if (!profile) throw new Error('Select a registered API first.');
      if (new TextEncoder().encode(fileText).length > MAX_IMPORT_BYTES) throw new Error('Import files are limited to 256 KiB.');
      const request = importRequest();
      if (new TextEncoder().encode(JSON.stringify(request)).length > MAX_IMPORT_BODY_BYTES) {
        throw new Error('Encoded import exceeds 1,544 KiB. Shorten the field mappings or split the file.');
      }
      const result = await api.previewObservations(profile.id, request);
      if (previewVersion.current === version) {
        setPreview(result);
        setPendingImport({ profileId: profile.id, request });
      }
    } catch (cause) {
      if (previewVersion.current !== version) return;
      if (cause?.status === 401 || cause?.code === 'UNAUTHORIZED') {
        setImportError('Authentication is required. Please sign in to import observations.');
        if (onShowAuth) onShowAuth();
      } else {
        setImportError(cause.message);
      }
    } finally { if (accountVersion.current === account) setBusy(false); }
  }

  async function saveImport() {
    if (!pendingImport || profile?.id !== pendingImport.profileId) return;
    const version = previewVersion.current;
    const account = accountVersion.current;
    const { profileId, request } = pendingImport;
    setBusy(true); setImportError('');
    try {
      const saved = await api.importObservations(profileId, request);
      if (previewVersion.current !== version) return;
      setMessage(`Imported ${saved.observation_count} observations. Registered URL was not contacted.`);
      setPreview(saved); setPendingImport(null); setProfileImports((current) => [{ id: saved.id, source_format: saved.source_format ?? request.format, observation_count: saved.observation_count, created_at: saved.created_at }, ...current]); onAnalyze(saved.trace, { importId: saved.id, profileId });
    } catch (cause) {
      if (previewVersion.current !== version) return;
      if (cause?.status === 401 || cause?.code === 'UNAUTHORIZED') {
        setImportError('Authentication is required. Please sign in to import observations.');
        if (onShowAuth) onShowAuth();
      } else {
        setImportError(cause.message);
      }
    } finally { if (accountVersion.current === account) setBusy(false); }
  }

  async function openSavedImport(id) {
    const version = invalidatePreview();
    setImportError('');
    try {
      const loaded = await api.getObservationImport(id);
      if (previewVersion.current !== version) return;
      onAnalyze(loaded.trace, { importId: loaded.id, profileId: loaded.profile_id });
    } catch (cause) {
      if (previewVersion.current === version) setImportError(cause.message);
    }
  }

  async function deleteSavedImport(id) {
    if (!window.confirm('Delete this saved observation import?')) return;
    const account = accountVersion.current;
    invalidatePreview();
    setBusy(true);
    setDeleting(true);
    setImportError('');
    try {
      await api.deleteObservationImport(id);
      onImportDeleted?.(id);
      if (accountVersion.current !== account) return;
      setProfileImports((current) => current.filter((item) => item.id !== id));
      setMessage('Observation import deleted.');
    } catch (cause) {
      if (accountVersion.current === account) setImportError(cause.message);
    } finally {
      if (accountVersion.current === account) {
        setBusy(false);
        setDeleting(false);
      }
    }
  }

  return <div className="page-stack">
    <PageHeader eyebrow="Workspace / API observations" title="Bring evidence. Not traffic." aside={<span className="limit-chip">No endpoint requests</span>}>
      Register API metadata, then import request observations you are authorized to inspect. Passive imports never contact registered URLs.
    </PageHeader>
    <Notice tone="info" title="Metadata and Active Inspection Separation">A base URL is stored as descriptive metadata for passive observation imports and client-policy design. For active header inspection, use the Inspect API workspace where authorized one-shot probing is performed under strict outbound request limits.</Notice>
    <div className="api-registry-layout">
      <section className="panel form-panel">
        <SectionHeading title="Registered APIs" detail="Saved profiles on this local instance." />
        {user === null && (
          <div style={{ marginBottom: '16px' }}>
            <Notice tone="info" title="Sign In Required to Register APIs">
              <div>API profiles and telemetry are privately isolated to your user account. Please sign in or create an account to register APIs and import request observations.</div>
              {(onShowAuth || onNavigate) && (
                <div style={{ marginTop: '10px' }}>
                  <button
                    type="button"
                    className="button button-primary button-sm"
                    onClick={onShowAuth || (() => onNavigate && onNavigate('auth'))}
                  >
                    Sign In / Sign Up →
                  </button>
                </div>
              )}
            </Notice>
          </div>
        )}
        {message && <Notice tone="success">{message}</Notice>}
        {!profiles.length ? <EmptyState title="No API profiles yet">Add a profile to organize an authorized observation import.</EmptyState> : (
          <div className="profile-list">
            {profiles.map(item => (
              <div className="profile-entry" key={item.id}>
                <button className={`profile-row ${profile?.id === item.id ? 'profile-row-active' : ''}`}
                  disabled={deleting} onClick={() => openProfile(item)} type="button">
                  <strong>{item.name}</strong>
                  <span>{item.base_url || 'No base URL'}</span>
                  <small>{new Date(item.created_at).toLocaleString()}</small>
                </button>
                <DeleteProfileButton profile={item} selected={profile?.id === item.id} disabled={busy} onConfirm={handleDeleteProfile} />
              </div>
            ))}
          </div>
        )}
        {profileImports.length > 0 && <div className="profile-imports">
          <h3>Saved imports</h3>
          {profileImports.map((saved) => (
            <div key={saved.id} className="profile-import-row">
              <button type="button" className="button button-secondary" disabled={busy} onClick={() => openSavedImport(saved.id)}>
                {saved.observation_count} observations · {saved.source_format.toUpperCase()} · {new Date(saved.created_at).toLocaleDateString()}
              </button>
              <button type="button" className="button button-danger" disabled={busy} onClick={() => deleteSavedImport(saved.id)}>
                Delete import <span className="sr-only">{saved.id}</span>
              </button>
            </div>
          ))}
        </div>}
        <form className="form-panel" onSubmit={register}>
          <h3>Register a profile</h3>
          {registerError && (
            <Notice tone="error" title="Profile request failed">
              <div>{registerError}</div>
              {(user === null || registerError.toLowerCase().includes('authentication') || registerError.toLowerCase().includes('sign in')) && (onShowAuth || onNavigate) && (
                <div style={{ marginTop: '10px' }}>
                  <button
                    type="button"
                    className="button button-secondary button-sm"
                    onClick={onShowAuth || (() => onNavigate && onNavigate('auth'))}
                  >
                    Sign In / Sign Up →
                  </button>
                </div>
              )}
            </Notice>
          )}
          <div className="field-group"><label htmlFor="api-name">API name</label><input id="api-name" maxLength="120" required value={name} onChange={(event) => setName(event.target.value)} placeholder="Payments API" /></div>
          <div className="field-group"><label htmlFor="api-url">Base URL <span className="field-hint">Optional metadata, never requested</span></label><input id="api-url" maxLength="2048" value={baseUrl} onChange={(event) => setBaseUrl(event.target.value)} placeholder="https://api.example.test" /></div>
          <div className="field-group"><label htmlFor="api-notes">Notes</label><textarea id="api-notes" maxLength="2000" value={notes} onChange={(event) => setNotes(event.target.value)} /><p className="field-hint">Keep credentials and secret values out of profile notes.</p></div>
          <button className="button button-primary" disabled={busy}>Register API</button>
        </form>
      </section>
      <section className="panel form-panel">
        <SectionHeading
          title="Import observations"
          detail={profile ? `For ${profile.name}` : 'Choose or register an API profile first.'}
        />
        {importError && <Notice tone="error" title="Observation request failed">{importError}</Notice>}
        {profile ? <form className="form-panel" onSubmit={prepareImport}>
          <details>
            <summary>Record normal traffic in your JavaScript app</summary>
            <p><a href="/limitscope-recorder.mjs" download>Download the recorder</a> and import it locally. Create one recorder per quota group. Capture the start time before an existing request and record its response afterwards.</p>
            <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{`import { createRecorder } from './limitscope-recorder.mjs';
const log = createRecorder();

// Inside your existing request handler
const start = Date.now();
const response = await fetch(request);
log.record(start, response);

// After the batch, paste this as JSON
const data = log.exportJSON();`}</pre>
            <p>2xx counts as accepted and 429 as rejected. Other statuses require a boolean third argument. Check for “full” and start a new batch after exporting. The recorder never uploads data.</p>
          </details>
          <p className="field-hint">Use only authorized traffic. Remove credentials, personal data and payloads before preview. The entire input is sent to LimitScope for validation.</p>
          <div className="field-group"><label htmlFor="observation-file">CSV or JSON file · 256 KiB max · 1,544 KiB encoded request max</label><input id="observation-file" key={profile.id} type="file" accept=".csv,.json,text/csv,application/json" onChange={readImportFile} /></div>
          <div className="field-group"><label htmlFor="log-text">Paste or edit CSV or JSON observations</label>
            <textarea id="log-text" rows={5} spellCheck={false} value={fileText} onChange={event => {
              invalidatePreview();
              setImportError('');
              const value = event.target.value;
              setFileText(value);
              if (value.trim()) setFormat(/^[\[{]/.test(value.trimStart()) ? 'json' : 'csv');
            }} />
          </div>
          <div className="field-group"><label htmlFor="import-format">Format</label><select id="import-format" value={format} onChange={(event) => { invalidatePreview(); setFormat(event.target.value); }}><option value="csv">CSV</option><option value="json">JSON</option></select></div>
          <fieldset className="parameter-fieldset"><legend>Field and outcome mapping</legend><div className="form-grid">
            <div className="field-group"><label htmlFor="map-time">Timestamp field</label><input id="map-time" value={timeField} onChange={(event) => { invalidatePreview(); setTimeField(event.target.value); }} /></div>
            <div className="field-group"><label htmlFor="map-status">HTTP status field</label><input id="map-status" value={statusField} onChange={(event) => { invalidatePreview(); setStatusField(event.target.value); }} /></div>
            <div className="field-group"><label htmlFor="map-outcome">Explicit outcome field</label><input id="map-outcome" value={outcomeField} onChange={(event) => { invalidatePreview(); setOutcomeField(event.target.value); }} /></div>
            <div className="field-group"><label htmlFor="map-accepted">Accepted status codes</label><input id="map-accepted" value={acceptedCodes} onChange={(event) => { invalidatePreview(); setAcceptedCodes(event.target.value); }} /></div>
            <div className="field-group"><label htmlFor="map-rejected">Rejected status codes</label><input id="map-rejected" value={rejectedCodes} onChange={(event) => { invalidatePreview(); setRejectedCodes(event.target.value); }} /></div>
          </div></fieldset>
          <p className="field-hint">Required columns: timestamp and either accepted (true/false) or status (default accepted: 200, 201, 202, 204; rejected: 429). ISO 8601 must include a timezone. Numeric timestamps are milliseconds.</p>
          <button className="button button-primary" disabled={busy || !fileText}>{busy ? 'Validating…' : 'Preview and validate'}</button>
        </form> : <EmptyState title="Select a profile">Register an API or choose one from the list.</EmptyState>}
        {preview && <div className="page-stack import-preview"><SectionHeading title="Validated preview" detail={`${preview.records.length} observations · elapsed timestamps · approved rate-limit headers only`} />
          <TrafficReport records={preview.records} />
          <div className="table-scroll"><table className="data-table"><caption className="sr-only">Validated observation records</caption><thead><tr><th scope="col">Request</th><th scope="col">Elapsed</th><th scope="col">HTTP status</th><th scope="col">Outcome</th><th scope="col">Rate-limit headers</th></tr></thead><tbody>{preview.records.slice(0, 100).map((row, index) => <tr key={`${row.requestId}-${index}`}><td><code>{row.requestId}</code></td><td>{row.timestampMs} ms</td><td>{row.status ?? '—'}</td><td>{row.accepted ? 'Accepted' : 'Rejected'}</td><td><code>{Object.entries(row.headers).map(([key, value]) => `${key}: ${value}`).join(' · ') || '—'}</code></td></tr>)}</tbody></table></div>
          <p className="field-hint">Showing up to 100 rows. Other headers and request/response payloads are discarded. HTTP status does not prove the rejection was caused by rate limiting.</p>
          {pendingImport && <button className="button button-primary" type="button" disabled={busy || profile?.id !== pendingImport.profileId} onClick={saveImport}>Confirm import and analyze trace</button>}
        </div>}
      </section>
    </div>
  </div>;
}
