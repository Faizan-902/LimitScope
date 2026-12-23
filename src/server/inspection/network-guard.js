import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import https from 'node:https';
import { ApiError } from '../errors.js';

// IPv4 private/reserved ranges
function isPrivateOrReservedIPv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) {
    return true;
  }
  const [b0, b1] = parts;
  // 0.0.0.0/8 (broadcast/local)
  if (b0 === 0) return true;
  // 10.0.0.0/8 (private)
  if (b0 === 10) return true;
  // 127.0.0.0/8 (loopback)
  if (b0 === 127) return true;
  // 169.254.0.0/16 (link-local & cloud metadata 169.254.169.254)
  if (b0 === 169 && b1 === 254) return true;
  // 172.16.0.0/12 (private)
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  // 192.168.0.0/16 (private)
  if (b0 === 192 && b1 === 168) return true;
  // IANA special-purpose protocol, documentation, and deprecated relay space.
  if (b0 === 192 && b1 === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (b0 === 192 && b1 === 88 && parts[2] === 99) return true;
  if (b0 === 198 && ((b1 === 18 || b1 === 19) || (b1 === 51 && parts[2] === 100))) return true;
  if (b0 === 203 && b1 === 0 && parts[2] === 113) return true;
  // 100.64.0.0/10 (carrier-grade NAT)
  if (b0 === 100 && b1 >= 64 && b1 <= 127) return true;
  // 224.0.0.0/4 (multicast)
  if (b0 >= 224 && b0 <= 239) return true;
  // 240.0.0.0/4 (reserved)
  if (b0 >= 240) return true;
  return false;
}

// Normalize dotted tails and expand the compressed run before comparing prefixes.
function ipv6Groups(ip) {
  if (ip.includes('%')) return null;
  let normalized;
  try {
    normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const [left, right] = normalized.split('::');
  const leading = left ? left.split(':') : [];
  const trailing = right ? right.split(':') : [];
  const omitted = 8 - leading.length - trailing.length;
  if (right !== undefined && omitted < 1) return null;
  const groups = right === undefined ? leading : [...leading, ...Array(omitted).fill('0'), ...trailing];
  if (groups.length !== 8 || groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => Number.parseInt(group, 16));
}

function isPrivateOrReservedIPv6(ip) {
  const groups = ipv6Groups(ip);
  if (!groups) return true;
  const [first, second, , , , mapping, high, low] = groups;

  // IPv4-compatible addresses are deprecated. IPv4-mapped addresses inherit
  // the classification of their IPv4 destination.
  if (groups.slice(0, 5).every((group) => group === 0)) {
    if (mapping === 0) return true;
    if (mapping === 0xffff) {
      return isPrivateOrReservedIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
  }
  if (first < 0x2000 || first > 0x3fff) return true;
  if (first === 0x2001 && (second <= 0x1ff || second === 0xdb8)) return true;
  if (first === 0x2002) return true;
  return first === 0x3fff && second <= 0x0fff;
}

export function isDisallowedIp(ip) {
  const version = isIP(ip);
  if (version === 4) return isPrivateOrReservedIPv4(ip);
  if (version === 6) return isPrivateOrReservedIPv6(ip);
  return true;
}

export function validateTargetUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ApiError(400, 'INVALID_URL', 'Target URL is required');
  }

  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiError(400, 'MALFORMED_URL', 'Target URL is not a valid URL');
  }

  // Strictly HTTPS only
  if (parsed.protocol !== 'https:') {
    throw new ApiError(400, 'INSECURE_PROTOCOL', 'Target URL must use https:// protocol');
  }

  // Reject userinfo (e.g. user:pass@host)
  if (parsed.username || parsed.password) {
    throw new ApiError(400, 'CREDENTIALS_IN_URL', 'Target URL must not contain embedded username or password');
  }

  // Approved destination ports only (443, 8443)
  const port = parsed.port ? Number(parsed.port) : 443;
  if (port !== 443 && port !== 8443) {
    throw new ApiError(400, 'DISALLOWED_PORT', 'Target URL port must be 443 or 8443');
  }

  // Reject localhost hostname strings directly
  parsed.hostname = parsed.hostname.replace(/\.+$/, '');
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname) && isDisallowedIp(hostname)) {
    throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Requests to local or reserved IP addresses are prohibited');
  }
  if (!hostname || /^\.+$/.test(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
    throw new ApiError(403, 'SSRF_BLOCKED_HOST', 'Requests to local or internal hostnames are prohibited');
  }

  return {
    url: parsed.href,
    protocol: parsed.protocol,
    hostname,
    port,
    pathname: parsed.pathname,
    search: parsed.search,
    origin: parsed.origin,
  };
}

export async function resolveAndValidateHost(hostname) {
  // If hostname is directly an IP
  if (isIP(hostname)) {
    if (isDisallowedIp(hostname)) {
      throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Requests to local or reserved IP addresses are prohibited');
    }
    return [hostname];
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch {
    throw new ApiError(502, 'DNS_RESOLUTION_FAILED', 'Target hostname could not be resolved');
  }

  if (!records || records.length === 0) {
    throw new ApiError(502, 'DNS_NO_RECORDS', 'No DNS records found for target hostname');
  }

  const validIps = [];
  for (const record of records) {
    if (isDisallowedIp(record.address)) {
      throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Target hostname resolves to a local or reserved IP address');
    }
    validIps.push(record.address);
  }

  return validIps;
}

/**
 * Make a secured HTTP request preventing SSRF and DNS rebinding.
 * The request pins the pre-validated IP address while preserving TLS SNI and cert checks.
 */
export async function secureFetch(targetUrl, { method = 'GET', timeoutMs = 5000, maxBytes = 128 * 1024, signal } = {}, { resolveHost = resolveAndValidateHost, requestImpl = https.request } = {}) {
  signal?.throwIfAborted();
  const { hostname, port, pathname, search, origin } = validateTargetUrl(targetUrl);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new ApiError(400, 'INVALID_TIMEOUT', 'timeoutMs must be between 1 and 30000');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) throw new ApiError(400, 'INVALID_MAX_BYTES', 'maxBytes must be between 1 and 1048576');
  const startTime = Date.now();
  const timeoutError = () => new ApiError(504, 'GATEWAY_TIMEOUT', `Inspection request timed out after ${timeoutMs}ms`);
  let dnsTimer;
  let abortDns;
  let validIps;
  try {
    validIps = await Promise.race([
      Promise.resolve().then(() => resolveHost(hostname)),
      new Promise((_, reject) => {
        dnsTimer = setTimeout(() => reject(timeoutError()), timeoutMs);
        abortDns = () => reject(signal.reason);
        signal?.addEventListener('abort', abortDns, { once: true });
      }),
    ]);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ApiError) throw error;
    throw new ApiError(502, 'DNS_RESOLUTION_FAILED', 'Target hostname could not be resolved');
  } finally {
    clearTimeout(dnsTimer);
    if (abortDns) signal?.removeEventListener('abort', abortDns);
  }
  if (!Array.isArray(validIps) || validIps.length === 0) {
    throw new ApiError(502, 'DNS_NO_RECORDS', 'No DNS records found for target hostname');
  }
  if (validIps.some(isDisallowedIp)) {
    throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Target hostname resolves to a local or reserved IP address');
  }

  const authorityHost = isIP(hostname) === 6 ? `[${hostname}]` : hostname;
  const requestMethod = method.toUpperCase();
  const addresses = [...new Set(validIps)];
  for (const [index, pinnedIp] of addresses.entries()) {
    signal?.throwIfAborted();
    const remainingMs = timeoutMs - (Date.now() - startTime);
    if (remainingMs <= 0) throw timeoutError();
    try {
      return await requestPinned({
        host: pinnedIp,
        port,
        path: `${pathname}${search}`,
        method: requestMethod,
        ...(!isIP(hostname) ? { servername: hostname } : {}),
        agent: inspectionAgent,
        headers: {
          Host: port === 443 ? authorityHost : `${authorityHost}:${port}`,
          Connection: 'close',
          'User-Agent': 'LimitScope-Inspector/1.0 (Authorized Rate-Limit Investigation)',
          Accept: '*/*',
        },
        rejectUnauthorized: true,
      }, { requestImpl, remainingMs, timeoutError, maxBytes, startTime, origin, signal });
    } catch (error) {
      signal?.throwIfAborted();
      if (!error.retryableConnectionFailure || index === addresses.length - 1
        || !['GET', 'HEAD'].includes(requestMethod)) throw error;
    }
  }
}

const inspectionAgent = new https.Agent({ keepAlive: false, maxCachedSessions: 0, proxyEnv: undefined });
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'EADDRNOTAVAIL']);

function requestPinned(options, { requestImpl, remainingMs, timeoutError, maxBytes, startTime, origin, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connectionOpened = false;
    let timer;
    let req;
    const onAbort = () => fail(signal.reason, { destroy: true });
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    function fail(error, { destroy = false } = {}) {
      if (settled) return;
      settled = true;
      cleanup();
      if (destroy) req?.destroy();
      reject(error);
    }

    function requestFailure(error) {
      const failure = new ApiError(502, 'REQUEST_FAILED', 'Outbound inspection request failed');
      failure.retryableConnectionFailure = !connectionOpened && UNREACHABLE_CODES.has(error?.code);
      fail(failure, { destroy: true });
    }

    try {
      req = requestImpl(options, (res) => {
        connectionOpened = true;
        let bytesRead = 0;
        const chunks = [];

        res.on('error', () => fail(new ApiError(502, 'RESPONSE_FAILED', 'Outbound inspection response failed'), { destroy: true }));
        res.on('aborted', () => fail(new ApiError(502, 'RESPONSE_ABORTED', 'Outbound inspection response was interrupted'), { destroy: true }));
        res.on('close', () => fail(new ApiError(502, 'RESPONSE_CLOSED', 'Outbound inspection response closed before completion'), { destroy: true }));

        res.on('data', (chunk) => {
          if (settled) return;
          bytesRead += chunk.length;
          if (bytesRead > maxBytes) {
            fail(new ApiError(413, 'RESPONSE_TOO_LARGE', `Response exceeded maximum size of ${maxBytes} bytes`), { destroy: true });
          } else {
            chunks.push(chunk);
          }
        });

        res.on('end', () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            durationMs: Date.now() - startTime,
            origin,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      });
      req.on('socket', (socket) => socket.once('connect', () => { connectionOpened = true; }));
      req.on('error', requestFailure);
      req.on('close', () => fail(new ApiError(502, 'REQUEST_CLOSED', 'Outbound inspection request closed before completion')));
      timer = setTimeout(() => fail(timeoutError(), { destroy: true }), remainingMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      req.end();
    } catch (error) {
      requestFailure(error);
    }
  });
}
