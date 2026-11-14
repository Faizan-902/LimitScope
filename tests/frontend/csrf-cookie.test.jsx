import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../../src/client/src/api/client.js';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function sentCsrfToken(callIndex = 0) {
  return globalThis.fetch.mock.calls[callIndex][1].headers['x-csrf-token'];
}

describe('CSRF cookie handling', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn().mockResolvedValue(jsonResponse({ success: true }));
  });

  it('reads the __Host- cookie before the legacy cookie', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('limitscope_csrf=legacy-token; __Host-limitscope_csrf=host-token');

    await api.signout();

    expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/auth/signout', expect.objectContaining({ method: 'POST' }));
    expect(sentCsrfToken()).toBe('host-token');
  });

  it('falls back to the legacy cookie when no __Host- cookie is present', async () => {
    vi.spyOn(document, 'cookie', 'get').mockReturnValue('limitscope_csrf=legacy-token');

    await api.signout();

    expect(sentCsrfToken()).toBe('legacy-token');
  });

  it('always reads the current cookie instead of caching a token from a response', async () => {
    const cookieSpy = vi.spyOn(document, 'cookie', 'get').mockReturnValue('__Host-limitscope_csrf=first-token');
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ success: true, csrfToken: 'stale-token' }));

    await api.signout();
    expect(sentCsrfToken(0)).toBe('first-token');

    // Another tab signed out and signed in, rotating the cookie. A cached value
    // would keep sending `stale-token` and every write would fail with 403.
    cookieSpy.mockReturnValue('__Host-limitscope_csrf=second-token');
    globalThis.fetch.mockResolvedValueOnce(jsonResponse({ success: true }));

    await api.signout();
    expect(sentCsrfToken(1)).toBe('second-token');
  });
});
