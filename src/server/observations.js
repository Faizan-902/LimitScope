import { safeEvidenceText } from './evidence.js';
import { MAX_IMPORT_BYTES } from '../shared/import-limits.js';
import { RequestValidationError } from './errors.js';
import { TRACE_LIMITS } from '../simulation/trace-generation.js';

export const IMPORT_LIMITS = Object.freeze({ maxBytes: MAX_IMPORT_BYTES, maxRecords: 2000, maxColumns: 128, maxExpandedCells: 64000 });
const HEADER_ALLOWLIST = new Set(['ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset', 'retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset']);
const MAX_ABSOLUTE_TIMESTAMP_MS = 8_640_000_000_000_000; // JavaScript Date range

function csvRows(text, mapping) {
  const rows = [];
  let line = 1, startLine = 1;
  let row = [], cell = '', quoted = false, closedQuote = false;
  const finishRow = () => {
    row.push(cell);
    if (row.some((value) => value.trim() !== '')) {
      // The first nonblank row holds column names. Charge omitted trailing cells too.
      if (rows.length > IMPORT_LIMITS.maxRecords) {
        throw new RequestValidationError(`Import must contain 1 through ${IMPORT_LIMITS.maxRecords} records`);
      }
      if (rows.length && rows.length * rows[0].values.length > IMPORT_LIMITS.maxExpandedCells) {
        throw new RequestValidationError(`CSV exceeds ${IMPORT_LIMITS.maxExpandedCells} expanded cells`);
      }
      rows.push({ values: row, line: startLine });
    }
    row = [];
    cell = '';
    closedQuote = false;
  };
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    const isNewline = char === '\n' || char === '\r';
    const isCrLf = char === '\r' && text[i + 1] === '\n';
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { cell += '"'; i += 1; }
      else if (char === '"') { quoted = false; closedQuote = true; }
      else {
        cell += isCrLf ? '\r\n' : char;
        if (isCrLf) i += 1;
        if (isNewline) line += 1;
      }
    } else if (char === '"') {
      if (cell || closedQuote) throw new RequestValidationError(`CSV row ${line} contains an invalid quotation`);
      quoted = true;
    } else if (char === ',') {
      if (row.length + 1 >= IMPORT_LIMITS.maxColumns) {
        throw new RequestValidationError(`CSV row ${startLine} exceeds ${IMPORT_LIMITS.maxColumns} columns`);
      }
      row.push(cell);
      cell = '';
      closedQuote = false;
    } else if (isNewline) {
      if (isCrLf) i += 1;
      finishRow();
      startLine = ++line;
    } else {
      if (closedQuote) throw new RequestValidationError(`CSV row ${line} contains an invalid quotation`);
      cell += char;
    }
  }
  if (quoted) throw new RequestValidationError(`CSV row ${startLine} contains an unterminated quoted field`);
  finishRow();
  if (!rows.length) throw new RequestValidationError('Import contains no records');
  const headers = rows.shift().values.map((header) => header.trim());
  if (new Set(headers.map((header) => header.toLowerCase())).size !== headers.length || headers.some((header) => !header)) {
    throw new RequestValidationError('CSV headers must be non-empty and unique (case-insensitive)');
  }
  const fields = new Set(['timestamp', 'status', 'accepted', 'requestId'].map(key => mapping[key] ?? key));
  const selected = headers.map((name, index) => ({ name, index }))
    .filter(({ name }) => fields.has(name) || HEADER_ALLOWLIST.has(name.toLowerCase()));
  return rows.map(({ values, line: rowLine }) => {
    const location = `CSV row ${rowLine}`;
    if (values.length > headers.length) {
      throw new RequestValidationError(`${location} has more fields than headers`);
    }
    return { location, record: Object.fromEntries(selected.map(({ name, index }) => [name, values[index] ?? ''])) };
  });
}

function timestamp(value, location) {
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_ABSOLUTE_TIMESTAMP_MS) return value;
  const text = typeof value === 'string' ? value.trim() : '';
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text)) {
    const numeric = Number(text);
    if (Number.isFinite(numeric) && Math.abs(numeric) <= MAX_ABSOLUTE_TIMESTAMP_MS) return numeric;
  }
  const match = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.exec(text);
  if (!match) throw new RequestValidationError(`${location}: Timestamps must be representable numeric milliseconds or ISO 8601 with an explicit timezone`);
  const [year, month, day, hour] = match.slice(1).map(Number);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const parsed = Date.parse(text);
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth[month - 1] || hour > 23 || !Number.isFinite(parsed)) {
    throw new RequestValidationError(`${location} has an invalid timestamp`);
  }
  return parsed;
}

export function normalizeImport(input, { format, mapping = {}, statusMapping = { accepted: [200, 201, 202, 204], rejected: [429] } } = {}) {
  if (typeof input !== 'string') throw new RequestValidationError('Import content is required and must be text');
  if (Buffer.byteLength(input) > IMPORT_LIMITS.maxBytes) throw new RequestValidationError(`Import exceeds ${IMPORT_LIMITS.maxBytes} bytes`);
  if (!input.trim()) throw new RequestValidationError('Import content is required and must be text');
  const text = input.replace(/^\uFEFF/, '');
  if (!['csv', 'json'].includes(format)) throw new RequestValidationError('format must be csv or json');
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)
    || Object.keys(mapping).some((key) => !['timestamp', 'status', 'accepted', 'requestId'].includes(key)
      || typeof mapping[key] !== 'string' || mapping[key].length > 100)) throw new RequestValidationError('mapping contains unsupported field names');
  let records;
  if (format === 'csv') {
    records = csvRows(text, mapping);
  } else {
    let parsed;
    try { parsed = JSON.parse(text); } catch { throw new RequestValidationError('JSON import is malformed'); }
    const observations = Array.isArray(parsed) ? parsed : parsed?.observations;
    records = Array.isArray(observations) ? observations.map((record, index) => ({ record, location: `Record ${index + 1}` })) : [];
  }
  if (!Array.isArray(records) || records.length < 1 || records.length > IMPORT_LIMITS.maxRecords) throw new RequestValidationError(`Import must contain 1 through ${IMPORT_LIMITS.maxRecords} records`);
  if (!statusMapping || !Array.isArray(statusMapping.accepted) || !Array.isArray(statusMapping.rejected)
    || statusMapping.accepted.length > 50 || statusMapping.rejected.length > 50
    || [...statusMapping.accepted, ...statusMapping.rejected].some((code) => !Number.isInteger(code) || code < 100 || code > 599)
    || statusMapping.accepted.some((code) => statusMapping.rejected.includes(code))) throw new RequestValidationError('Status mapping must contain non-overlapping HTTP status codes from 100 through 599');
  const normalized = records.map(({ record, location }, index) => {
    if (!record || typeof record !== 'object' || Array.isArray(record)) throw new RequestValidationError(`${location} must be an object`);
    const get = (key, fallback) => {
      const field = mapping[key] ?? key;
      return Object.hasOwn(record, field) ? record[field] ?? fallback : fallback;
    };
    const time = timestamp(get('timestamp', undefined), location);
    const outcome = get('accepted', undefined);
    const explicit = typeof outcome === 'string' ? outcome.trim() : outcome;
    const statusRaw = get('status', undefined);
    const statusText = typeof statusRaw === 'string' ? statusRaw.trim() : statusRaw;
    let status = null;
    if (statusText !== undefined && statusText !== '') {
      if (!(typeof statusText === 'number' && Number.isInteger(statusText) && statusText >= 100 && statusText <= 599)
        && !(typeof statusText === 'string' && /^[1-5]\d\d$/.test(statusText))) {
        throw new RequestValidationError(`${location} has an invalid HTTP status`);
      }
      status = Number(statusText);
    }
    let accepted;
    if (explicit === true || explicit === 'true' || explicit === 'accepted') accepted = true;
    else if (explicit === false || explicit === 'false' || explicit === 'rejected') accepted = false;
    else if (explicit !== undefined && explicit !== '') throw new RequestValidationError(`${location} has an invalid explicit outcome`);
    else if (Number.isInteger(status) && statusMapping.accepted.includes(status)) accepted = true;
    else if (Number.isInteger(status) && statusMapping.rejected.includes(status)) accepted = false;
    else throw new RequestValidationError(`${location} needs an explicit accepted outcome or a mapped HTTP status`);
    const rawId = get('requestId', `import-${index + 1}`);
    const requestId = Number.isFinite(rawId) ? String(rawId) : rawId;
    if (!safeEvidenceText(requestId, 100)) {
      throw new RequestValidationError(`${location} has an invalid or credential-like request identifier`);
    }
    const headers = {};
    for (const source of [record.headers, record]) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
      for (const [key, rawValue] of Object.entries(source)) {
        const name = key.toLowerCase();
        if (!HEADER_ALLOWLIST.has(name)) continue;
        const value = Number.isFinite(rawValue) ? String(rawValue) : rawValue;
        if (safeEvidenceText(value)) headers[name] = value;
      }
    }
    return { sourceIndex: index, time, status, accepted, requestId, headers };
  });
  normalized.sort((a, b) => a.time - b.time || a.sourceIndex - b.sourceIndex);
  const origin = normalized[0].time;
  const durationMs = normalized.at(-1).time - origin;
  if (!Number.isFinite(durationMs) || durationMs > TRACE_LIMITS.maxDurationMs) {
    throw new RequestValidationError(`Import duration cannot exceed ${TRACE_LIMITS.maxDurationMs} milliseconds`);
  }
  const observations = normalized.map((item, index) => ({ requestId: `request-${String(index + 1).padStart(6, '0')}`, timestampMs: item.time - origin, accepted: item.accepted }));
  return {
    trace: { schemaVersion: 1, metadata: { requestCount: observations.length, durationMs, seed: null, workload: { type: 'sequential', interArrivalMs: observations.slice(1).map((item, index) => item.timestampMs - observations[index].timestampMs) }, noise: { enabled: false, rate: 0, seed: null, alteredObservations: 0 } }, observations },
    records: normalized.map(({ time: _time, sourceIndex: _index, ...item }, index) => ({ ...item, timestampMs: observations[index].timestampMs })),
  };
}
