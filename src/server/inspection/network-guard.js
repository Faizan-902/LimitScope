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

// IPv6 private/reserved ranges
function isPrivateOrReservedIPv6(ip) {
  const normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  // Loopback ::1
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return true;
  // Unspecified ::
  if (normalized === '::' || normalized === '0:0:0:0:0:0:0:0') return true;
  // IPv4-mapped IPv6 ::ffff:x.x.x.x
  if (normalized.startsWith('::ffff:')) {
    const ipv4Part = normalized.slice(7);
    if (isIP(ipv4Part) === 4) {
      return isPrivateOrReservedIPv4(ipv4Part);
    }
    const mapped = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ipv4Part);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      return isPrivateOrReservedIPv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    return true;
  }
  const [first, second = '0'] = normalized.split(':');
  const firstGroup = Number.parseInt(first, 16);
  const secondGroup = Number.parseInt(second || '0', 16);
  // Restrict active inspection to the IPv6 global-unicast allocation.
  if (firstGroup < 0x2000 || firstGroup > 0x3fff) return true;
  // Documentation and transition prefixes are unsafe as direct targets.
  if (firstGroup === 0x2001 && (secondGroup === 0xdb8 || secondGroup === 0)) return true;
  if (firstGroup === 0x2002) return true;
  if (firstGroup === 0x3fff && secondGroup <= 0x0fff) return true;
  return false;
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
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(hostname) && isDisallowedIp(hostname)) {
    throw new ApiError(403, 'SSRF_BLOCKED_IP', 'Requests to local or reserved IP addresses are prohibited');
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) {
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
      throw new ApiError(403, 'SSRF_BLOCKED_IP', `Direct connection to IP ${hostname} is blocked for security`);
    }
    return [hostname];
  }

  let records;
  try {
    records = await dns.lookup(hostname, { all: true });
  } catch (error) {
    throw new ApiError(502, 'DNS_RESOLUTION_FAILED', `Failed to resolve host ${hostname}: ${error.message}`);
  }

  if (!records || records.length === 0) {
    throw new ApiError(502, 'DNS_NO_RECORDS', `No DNS records found for host ${hostname}`);
  }

  const validIps = [];
  for (const record of records) {
    if (isDisallowedIp(record.address)) {
      throw new ApiError(403, 'SSRF_BLOCKED_IP', `Resolved IP address ${record.address} for ${hostname} is blocked`);
    }
    validIps.push(record.address);
  }

  return validIps;
}

/**
 * Make a secured HTTP request preventing SSRF and DNS rebinding.
 * The request pins the pre-validated IP address while preserving TLS SNI and cert checks.
 */
export async function secureFetch(targetUrl, { method = 'GET', timeoutMs = 5000, maxBytes = 128 * 1024 } = {}, { resolveHost = resolveAndValidateHost, requestImpl = https.request } = {}) {
  const { hostname, port, pathname, search, origin } = validateTargetUrl(targetUrl);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new ApiError(400, 'INVALID_TIMEOUT', 'timeoutMs must be between 1 and 30000');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) throw new ApiError(400, 'INVALID_MAX_BYTES', 'maxBytes must be between 1 and 1048576');
  const startTime = Date.now();
  const timeoutError = () => new ApiError(504, 'GATEWAY_TIMEOUT', `Inspection request timed out after ${timeoutMs}ms`);
  let dnsTimer;
  let validIps;
  try {
    validIps = await Promise.race([
      Promise.resolve().then(() => resolveHost(hostname)),
      new Promise((_, reject) => { dnsTimer = setTimeout(() => reject(timeoutError()), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(dnsTimer);
  }
  const remainingMs = timeoutMs - (Date.now() - startTime);
  if (remainingMs <= 0) throw timeoutError();
  const pinnedIp = validIps[0];
  const authorityHost = isIP(hostname) === 6 ? `[${hostname}]` : hostname;

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };

    const reqOptions = {
      host: pinnedIp, // connect directly to validated IP
      port,
      path: `${pathname}${search}`,
      method: method.toUpperCase(),
      servername: hostname, // preserve TLS SNI and certificate verification
      headers: {
        Host: port === 443 ? authorityHost : `${authorityHost}:${port}`,
        'User-Agent': 'LimitScope-Inspector/1.0 (Authorized Rate-Limit Investigation)',
        Accept: '*/*',
      },
      rejectUnauthorized: true,
    };

    const req = requestImpl(reqOptions, (res) => {
      let bytesRead = 0;
      const chunks = [];

      res.on('error', (error) => fail(new ApiError(502, 'RESPONSE_FAILED', `Outbound inspection response failed: ${error.message}`)));
      res.on('aborted', () => fail(new ApiError(502, 'RESPONSE_ABORTED', 'Outbound inspection response was interrupted')));
      res.on('close', () => fail(new ApiError(502, 'RESPONSE_CLOSED', 'Outbound inspection response closed before completion')));

      res.on('data', (chunk) => {
        if (settled) return;
        bytesRead += chunk.length;
        if (bytesRead > maxBytes) {
          const error = new ApiError(413, 'RESPONSE_TOO_LARGE', `Response exceeded maximum size of ${maxBytes} bytes`);
          fail(error);
          req.destroy(error);
        } else {
          chunks.push(chunk);
        }
      });

      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const durationMs = Date.now() - startTime;
        resolve({
          statusCode: res.statusCode ?? 0,
          headers: res.headers,
          durationMs,
          origin,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });

    req.on('error', (err) => {
      fail(err instanceof ApiError ? err : new ApiError(502, 'REQUEST_FAILED', `Outbound inspection request failed: ${err.message}`));
    });
    req.on('close', () => fail(new ApiError(502, 'REQUEST_CLOSED', 'Outbound inspection request closed before completion')));

    timer = setTimeout(() => {
      const error = timeoutError();
      fail(error);
      req.destroy(error);
    }, remainingMs);

    req.end();
  });
}
