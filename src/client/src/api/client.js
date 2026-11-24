const API_BASE = '/api/v1';

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'NETWORK_ERROR' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

function readCsrfCookie() {
  if (typeof document === 'undefined') return null;
  // Hosted deployments use the `__Host-` cookie; local development and
  // existing sessions keep the legacy name. The cookie is authoritative:
  // caching the token in memory lets a second tab keep sending a stale value
  // after another tab signs out and signs in again.
  for (const name of ['__Host-limitscope_csrf', 'limitscope_csrf']) {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
    if (match) {
      try { return decodeURIComponent(match[1]); } catch { return null; }
    }
  }
  return null;
}

async function request(path, { method = 'GET', body, signal, headers = {} } = {}) {
  let response;
  const csrfToken = readCsrfCookie();
  const requestHeaders = {
    ...headers,
    ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    ...(csrfToken ? { 'x-csrf-token': csrfToken } : {}),
  };

  try {
    response = await fetch(`${API_BASE}${path}`, {
      method,
      credentials: 'include', // send and receive session cookies
      headers: requestHeaders,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw new ApiError('Cannot reach the LimitScope service. Check your connection and try again.', { code: 'SERVICE_UNAVAILABLE' });
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      throw new ApiError('The LimitScope service is temporarily unavailable. Please try again shortly.', {
        status: response.status,
        code: 'SERVICE_UNAVAILABLE',
      });
    }
    throw new ApiError('The API returned a response that was not valid JSON.', {
      status: response.status,
      code: 'INVALID_RESPONSE',
    });
  }

  if (!response.ok) {
    throw new ApiError(payload?.error?.message ?? `The API request failed (${response.status}).`, {
      status: response.status,
      code: payload?.error?.code ?? 'REQUEST_FAILED',
    });
  }

  return payload;
}

export const api = Object.freeze({
  // Health & Core
  health: (options) => request('/health', options),
  ready: (options) => request('/ready', options),

  // Authentication
  signup: (body, options) => request('/auth/signup', { method: 'POST', body, ...options }),
  signin: (body, options) => request('/auth/signin', { method: 'POST', body, ...options }),
  signout: (options) => request('/auth/signout', { method: 'POST', ...options }),
  me: (options) => request('/auth/me', options),
  verifyEmail: (body, options) => request('/auth/verify-email', { method: 'POST', body, ...options }),
  resendVerification: (body, options) => request('/auth/resend-verification', { method: 'POST', body, ...options }),
  forgotPassword: (body, options) => request('/auth/forgot-password', { method: 'POST', body, ...options }),
  resetPassword: (body, options) => request('/auth/reset-password', { method: 'POST', body, ...options }),
  getGoogleAuthStatus: (options) => request('/auth/google/status', options),
  getGoogleAuthUrl: ({ returnTo, ...options } = {}) => {
    const query = typeof returnTo === 'string' && returnTo.length > 0
      ? `?returnTo=${encodeURIComponent(returnTo)}`
      : '';
    return request(`/auth/google/url${query}`, options);
  },

  // Simulations, Inference & Experiments
  createSimulation: (body, options) => request('/simulations', { method: 'POST', body, ...options }),
  infer: (body, options) => request('/inference', { method: 'POST', body, ...options }),
  selectExperiment: (body, options) => request('/experiments', { method: 'POST', body, ...options }),
  runBenchmark: (options) => request('/benchmarks', { method: 'POST', body: {}, ...options }),
  listBenchmarks: (limit = 20, options) => request(`/benchmarks?limit=${encodeURIComponent(limit)}`, options),
  getRecord: (kind, id, options) => request(`/${kind}/${encodeURIComponent(id)}`, options),

  // API Profiles, Inspection & Observations
  listApiProfiles: (options) => request('/api-profiles', options),
  createApiProfile: (body, options) => request('/api-profiles', { method: 'POST', body, ...options }),
  getApiProfile: (id, options) => request(`/api-profiles/${encodeURIComponent(id)}`, options),
  deleteApiProfile: (id, options) => request(`/api-profiles/${encodeURIComponent(id)}`, { method: 'DELETE', ...options }),
  inspectProfile: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/inspect`, { method: 'POST', body, ...options }),
  observeProfile: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/observe`, { method: 'POST', body, ...options }),
  listInspections: (id, options) => request(`/api-profiles/${encodeURIComponent(id)}/inspections`, options),
  previewObservations: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/import-preview`, { method: 'POST', body, ...options }),
  importObservations: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/imports`, { method: 'POST', body, ...options }),
  getObservationImport: (id, options) => request(`/observation-imports/${encodeURIComponent(id)}`, options),

  // Client Policy Advisor, Simulation & Comparison
  generatePolicy: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/policy`, { method: 'POST', body, ...options }),
  getPolicy: (id, options) => request(`/api-profiles/${encodeURIComponent(id)}/policy`, options),
  simulatePolicy: (id, body, options) => request(`/api-profiles/${encodeURIComponent(id)}/simulate-policy`, { method: 'POST', body, ...options }),
  compareProfiles: (body, options) => request('/api-profiles/compare', { method: 'POST', body, ...options }),
});
