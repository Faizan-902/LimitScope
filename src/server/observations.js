import { RequestValidationError } from './errors.js';

export const IMPORT_LIMITS = Object.freeze({ maxBytes: 256 * 1024, maxRecords: 2000 });
const HEADER_ALLOWLIST = new Set(['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset']);
const CREDENTIAL_LIKE_TEXT = /\b(?:Bearer\s+[A-Za-z0-9._~+/-]+=*|(?:authorization|cookie|set-cookie|api[_-]?key|access[_-]?token)\s*[:=]\s*\S+)/i;

function csvRows(text) {
  const rows = [];
  let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"' && quoted && text[i + 1] === '"') { cell += '"'; i += 1; }
    else if (char === '"') quoted = !quoted;
    else if (char === ',' && !quoted) { row.push(cell); cell = ''; }
    else if ((char === '\n' || char === '\r') && !quoted) {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(cell); if (row.some((value) => value !== '')) rows.push(row); row = []; cell = '';
    } else cell += char;
  }
  if (quoted) throw new RequestValidationError('CSV contains an unterminated quoted field');
  row.push(cell); if (row.some((value) => value !== '')) rows.push(row);
  if (!rows.length) throw new RequestValidationError('Import contains no records');
  const headers = rows.shift().map((header) => header.trim());
  if (new Set(headers).size !== headers.length || headers.some((header) => !header)) throw new RequestValidationError('CSV headers must be non-empty and unique');
  return rows.map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
}

function timestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw new RequestValidationError('Timestamps must be numeric milliseconds or ISO 8601 with an explicit timezone');
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new RequestValidationError('Timestamp is invalid');
  return parsed;
}

export function normalizeImport(input, { format, mapping = {}, statusMapping = { accepted: [200, 201, 202, 204], rejected: [429] } } = {}) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > IMPORT_LIMITS.maxBytes) throw new RequestValidationError(`Import exceeds ${IMPORT_LIMITS.maxBytes} bytes`);
  if (!['csv', 'json'].includes(format)) throw new RequestValidationError('format must be csv or json');
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.keys(mapping).some((key) => !['timestamp', 'status', 'accepted', 'requestId'].includes(key)
      || typeof mapping[key] !== 'string' || mapping[key].length > 100)) throw new RequestValidationError('mapping contains unsupported field names');
  let records;
  try { records = format === 'csv' ? csvRows(input) : JSON.parse(input); } catch (error) {
    if (error instanceof RequestValidationError) throw error;
    throw new RequestValidationError('JSON import is malformed');
  }
  if (records && !Array.isArray(records) && Array.isArray(records.observations)) records = records.observations;
  if (!Array.isArray(records) || records.length < 1 || records.length > IMPORT_LIMITS.maxRecords) throw new RequestValidationError(`Import must contain 1 through ${IMPORT_LIMITS.maxRecords} records`);
  if (!statusMapping || !Array.isArray(statusMapping.accepted) || !Array.isArray(statusMapping.rejected)
    || [...statusMapping.accepted, ...statusMapping.rejected].some((code) => !Number.isInteger(code) || code < 100 || code > 599)
    || statusMapping.accepted.length > 50 || statusMapping.rejected.length > 50
    || statusMapping.accepted.some((code) => statusMapping.rejected.includes(code))) throw new RequestValidationError('Status mapping must contain non-overlapping HTTP status codes from 100 through 599');
  const normalized = records.map((record, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new RequestValidationError(`Record ${index + 1} must be an object`);
    const get = (key, fallback) => record[mapping[key] ?? key] ?? fallback;
    const time = timestamp(get('timestamp', undefined));
    const explicit = get('accepted', undefined);
    const statusRaw = get('status', undefined);
    const status = statusRaw === undefined || statusRaw === '' ? null : Number(statusRaw);
    let accepted;
    if (explicit === true || explicit === 'true' || explicit === 'accepted') accepted = true;
    else if (explicit === false || explicit === 'false' || explicit === 'rejected') accepted = false;
    else if (explicit !== undefined && explicit !== '') throw new RequestValidationError(`Record ${index + 1} has an invalid explicit outcome`);
    else if (Number.isInteger(status) && statusMapping.accepted.includes(status)) accepted = true;
    else if (Number.isInteger(status) && statusMapping.rejected.includes(status)) accepted = false;
    else throw new RequestValidationError(`Record ${index + 1} needs an explicit accepted outcome or a mapped HTTP status`);
    const requestId = String(get('requestId', `import-${index + 1}`));
    if (requestId.length > 100 || CREDENTIAL_LIKE_TEXT.test(requestId)) throw new RequestValidationError(`Record ${index + 1} has an invalid or credential-like request identifier`);
    const headers = {};
    for (const [key, value] of Object.entries(record.headers ?? {})) if (HEADER_ALLOWLIST.has(key.toLowerCase()) && typeof value === 'string' && value.length <= 128 && !CREDENTIAL_LIKE_TEXT.test(value)) headers[key.toLowerCase()] = value;
    for (const [key, value] of Object.entries(record)) if (HEADER_ALLOWLIST.has(key.toLowerCase()) && typeof value === 'string' && value.length <= 128 && !CREDENTIAL_LIKE_TEXT.test(value)) headers[key.toLowerCase()] = value;
    return { sourceIndex: index, time, status, accepted, requestId, headers };
  });
  normalized.sort((a, b) => a.time - b.time || a.sourceIndex - b.sourceIndex);
  const origin = normalized[0].time;
  const observations = normalized.map((item, index) => ({ requestId: `request-${String(index + 1).padStart(6, '0')}`, timestampMs: item.time - origin, accepted: item.accepted }));
  const durationMs = observations.at(-1).timestampMs;
  return {
    trace: { schemaVersion: 1, metadata: { requestCount: observations.length, durationMs, seed: null, workload: { type: 'sequential', interArrivalMs: observations.slice(1).map((item, index) => item.timestampMs - observations[index].timestampMs) }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } }, observations },
    records: normalized.map(({ time: _time, sourceIndex: _index, ...item }, index) => ({ ...item, timestampMs: observations[index].timestampMs })),
  };
}
