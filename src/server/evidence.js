const CREDENTIAL_LIKE_TEXT = /\b(?:(?:Bearer|Basic|Token)\s+\S+|(?:authorization|cookie|set-cookie|api[_-]?key|(?:access|refresh|id)[_-]?token|secret|password)\s*[:=]\s*\S+)/i;
const CONTROL_CHARACTER = /[\x00-\x1f\x7f]/;

// Notes may contain ordinary line breaks. Check credential patterns before
// allowing them, so a line break cannot split a key from its value.
export function safeEvidenceText(value, maxLength = 128, { multiline = false } = {}) {
  return typeof value === 'string' && value.length <= maxLength
    && !CREDENTIAL_LIKE_TEXT.test(value)
    && !CONTROL_CHARACTER.test(multiline ? value.replace(/[\r\n]/g, '') : value);
}

export function safeHeader(value) {
  if (value == null) return null;
  const text = Array.isArray(value) ? value.join(', ') : String(value);
  return safeEvidenceText(text) ? text : null;
}
