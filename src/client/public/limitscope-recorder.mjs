// One recorder per authorized quota group. No network calls or global hooks.
export function createRecorder() {
  const rows = [];
  let first = Infinity;
  let last = -Infinity;
  let bytes = 2; // JSON array brackets. All recorded fields are ASCII.
  return {
    record(startMs, response, accepted) {
      if (!Number.isSafeInteger(startMs) || startMs < 0) return 'invalid-time';
      const status = response?.status;
      if (!Number.isInteger(status) || status < 100 || status > 599) return 'invalid-status';
      if (accepted === undefined) {
        if (status >= 200 && status < 300) accepted = true;
        else if (status === 429) accepted = false;
        else return 'unclassified';
      }
      if (typeof accepted !== 'boolean') return 'invalid-outcome';
      const min = Math.min(first, startMs);
      const max = Math.max(last, startMs);
      if (rows.length >= 1000 || max - min > 86400000) return 'full';
      const headers = {};
      for (const name of ['retry-after', 'ratelimit-limit', 'ratelimit-remaining', 'ratelimit-reset',
        'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset']) {
        const value = response.headers?.get?.(name);
        if (typeof value === 'string' && /^[0-9]{1,12}$/.test(value)) headers[name] = value;
      }
      const row = { timestamp: startMs, status, accepted, headers };
      // Reserve the largest possible relative timestamp even for out-of-order responses.
      const size = JSON.stringify({ ...row, timestamp: 86400000 }).length + 1;
      if (bytes + size > 256 * 1024) return 'full';
      bytes += size;
      first = min;
      last = max;
      rows.push(row);
      return 'recorded';
    },
    exportJSON() {
      return JSON.stringify(rows.slice().sort((a, b) => a.timestamp - b.timestamp)
        .map(row => ({ ...row, timestamp: row.timestamp - first })));
    },
  };
}
