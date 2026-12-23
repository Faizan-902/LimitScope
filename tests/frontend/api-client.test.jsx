import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../src/client/src/api/client.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = 'limitscope_csrf=; Max-Age=0; Path=/';
});

it('accepts 204 responses and retains rate-limit retry headers', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json({ error: { code: 'RATE_LIMITED' } }, { status: 429, headers: { 'Retry-After': '60' } })));
  await expect(api.deleteApiProfile('profile')).resolves.toBeNull();
  await expect(api.listApiProfiles()).rejects.toMatchObject({ status: 429, code: 'RATE_LIMITED', retryAfter: '60' });
});

it('refreshes a stale CSRF token and replays a rejected write once', async () => {
  document.cookie = 'limitscope_csrf=stale; Path=/';
  const denied = () => Response.json({ error: { code: 'CSRF_TOKEN_INVALID' } }, { status: 403 });
  const refresh = () => Response.json({ authenticated: true, user: { id: 'account' }, csrfToken: 'updated' });
  const fetch = vi.fn()
    .mockResolvedValueOnce(denied()).mockResolvedValueOnce(refresh()).mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(denied()).mockResolvedValueOnce(refresh()).mockResolvedValueOnce(denied());
  vi.stubGlobal('fetch', fetch);
  await expect(api.deleteApiProfile('profile')).resolves.toBeNull();
  expect(fetch.mock.calls.map(([url, options]) => [url, options.method, options.headers['x-csrf-token']])).toEqual([
    ['/api/v1/api-profiles/profile', 'DELETE', 'stale'],
    ['/api/v1/auth/me', 'GET', 'stale'],
    ['/api/v1/api-profiles/profile', 'DELETE', 'updated'],
  ]);
  await expect(api.deleteApiProfile('profile')).rejects.toMatchObject({ status: 403, code: 'CSRF_TOKEN_INVALID' });
  expect(fetch).toHaveBeenCalledTimes(6);
});

it('does not replay a write when the browser session cookie changes', async () => {
  document.cookie = 'limitscope_csrf=old-session; Path=/';
  const fetch = vi.fn(async () => {
    document.cookie = 'limitscope_csrf=new-session; Path=/';
    return Response.json({ error: { code: 'CSRF_TOKEN_INVALID' } }, { status: 403 });
  });
  vi.stubGlobal('fetch', fetch);
  await expect(api.deleteApiProfile('profile')).rejects.toMatchObject({ status: 403, code: 'CSRF_TOKEN_INVALID' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('preserves cancellation while reading the response body', async () => {
  const aborted = new DOMException('Request cancelled', 'AbortError');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
    status: 200, ok: true, json: async () => { throw aborted; },
  }));
  await expect(api.listApiProfiles()).rejects.toBe(aborted);
});
