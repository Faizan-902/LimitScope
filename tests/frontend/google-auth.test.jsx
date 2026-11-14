import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AuthPage from '../../src/client/src/pages/AuthPage.jsx';

const originalLocation = window.location;
const originalFetch = globalThis.fetch;

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

describe('Google OAuth Frontend Isolation & Error Handling', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    // These tests replace the jsdom location/fetch globals; restore them so a
    // later test never inherits a stub that silently drops returnTo handling.
    delete window.location;
    window.location = originalLocation;
    globalThis.fetch = originalFetch;
  });

  it('renders Google Sign-In button strictly on Sign In mode and NOT on other auth modes', async () => {
    // 1. Sign In mode: Google button MUST be present
    globalThis.fetch = vi.fn(async (url) => {
      if (String(url).endsWith('/api/v1/auth/google/status')) {
        return jsonResponse({ configured: true });
      }
      return jsonResponse({});
    });

    const { rerender } = render(<AuthPage initialMode="signin" />);
    expect(screen.getByRole('button', { name: /Continue with Google/ })).toBeInTheDocument();
    expect(screen.getByText('OR CONTINUE WITH EMAIL')).toBeInTheDocument();

    // 2. Sign Up mode: Google button MUST NOT be present
    rerender(<AuthPage initialMode="signup" />);
    expect(screen.queryByRole('button', { name: /Continue with Google/ })).not.toBeInTheDocument();
    expect(screen.queryByText('OR CONTINUE WITH EMAIL')).not.toBeInTheDocument();

    // 3. Forgot Password mode: Google button MUST NOT be present
    rerender(<AuthPage initialMode="forgot" />);
    expect(screen.queryByRole('button', { name: /Continue with Google/ })).not.toBeInTheDocument();
    expect(screen.queryByText('OR CONTINUE WITH EMAIL')).not.toBeInTheDocument();

    // 4. Reset Password mode: Google button MUST NOT be present
    rerender(<AuthPage initialMode="reset" />);
    expect(screen.queryByRole('button', { name: /Continue with Google/ })).not.toBeInTheDocument();

    // 5. Verify Email mode: Google button MUST NOT be present
    rerender(<AuthPage initialMode="verify" />);
    expect(screen.queryByRole('button', { name: /Continue with Google/ })).not.toBeInTheDocument();
  });

  it('displays an actionable warning when credentials are not configured in local .env', async () => {
    const user = userEvent.setup();

    globalThis.fetch = vi.fn(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/auth/google/status')) {
        return jsonResponse({ configured: false });
      }
      if (urlStr.includes('/api/v1/auth/google/url')) {
        return jsonResponse({
          error: {
            code: 'GOOGLE_AUTH_NOT_CONFIGURED',
            message: 'Google OAuth is not configured in this environment',
          },
        }, 400);
      }
      return jsonResponse({});
    });

    render(<AuthPage initialMode="signin" />);

    // Unconfigured hint is displayed without exposing deployment variables.
    expect(await screen.findByText(/Google sign-in is unavailable right now/)).toBeInTheDocument();

    // Clicking Google button shows the same user-facing notice.
    const googleBtn = screen.getByRole('button', { name: /Continue with Google/ });
    await user.click(googleBtn);

    expect(await screen.findAllByText(/Google sign-in is unavailable right now/)).toHaveLength(2);
    expect(screen.queryByText(/GOOGLE_CLIENT_ID|Google Cloud Console|restart the API/)).not.toBeInTheDocument();
  });

  it('sends the current browser origin so the callback returns to the right frontend', async () => {
    const user = userEvent.setup();
    const requestedUrls = [];

    delete window.location;
    window.location = {
      href: 'http://127.0.0.1:5173/?page=auth',
      origin: 'http://127.0.0.1:5173',
      search: '?page=auth',
    };

    globalThis.fetch = vi.fn(async (url) => {
      const urlStr = String(url);
      requestedUrls.push(urlStr);
      if (urlStr.includes('/api/v1/auth/google/status')) {
        return jsonResponse({ configured: true });
      }
      if (urlStr.includes('/api/v1/auth/google/url')) {
        return jsonResponse({ url: 'https://accounts.google.com/o/oauth2/v2/auth?state=abc' });
      }
      return jsonResponse({});
    });

    render(<AuthPage initialMode="signin" />);
    const googleBtn = await screen.findByRole('button', { name: /Continue with Google/ });
    await user.click(googleBtn);

    const authUrlRequest = requestedUrls.find((value) => value.includes('/api/v1/auth/google/url'));
    expect(authUrlRequest).toContain('returnTo=http%3A%2F%2F127.0.0.1%3A5173');
    expect(window.location.href).toBe('https://accounts.google.com/o/oauth2/v2/auth?state=abc');
  });

  it('navigates to Google consent screen when OAuth is configured', async () => {
    const user = userEvent.setup();
    const mockAuthUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=123&state=abc';

    globalThis.fetch = vi.fn(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/auth/google/status')) {
        return jsonResponse({ configured: true });
      }
      if (urlStr.includes('/api/v1/auth/google/url')) {
        return jsonResponse({ url: mockAuthUrl, state: 'abc', nonce: 'xyz' });
      }
      return jsonResponse({});
    });

    // Mock window.location.href assignment
    delete window.location;
    window.location = { href: 'http://localhost:5173/?page=auth', search: '' };

    render(<AuthPage initialMode="signin" />);

    const googleBtn = await screen.findByRole('button', { name: /Continue with Google/ });
    await user.click(googleBtn);

    expect(window.location.href).toBe(mockAuthUrl);
  });

  it('recovers when the server omits the authorization URL', async () => {
    const user = userEvent.setup();

    globalThis.fetch = vi.fn(async (url) => {
      const urlStr = String(url);
      if (urlStr.endsWith('/api/v1/auth/google/status')) {
        return jsonResponse({ configured: true });
      }
      if (urlStr.includes('/api/v1/auth/google/url')) {
        return jsonResponse({});
      }
      return jsonResponse({});
    });

    render(<AuthPage initialMode="signin" />);
    const googleBtn = await screen.findByRole('button', { name: /Continue with Google/ });
    await user.click(googleBtn);

    expect(await screen.findByText(/could not be started/)).toBeInTheDocument();
    expect(googleBtn).not.toBeDisabled();
  });

  it('displays authError from the URL once and removes only that parameter', async () => {
    window.history.replaceState({}, '', '/?page=auth&authError=User%20denied%20access');

    globalThis.fetch = vi.fn(async () => jsonResponse({ configured: true }));

    render(<AuthPage initialMode="signin" />);

    expect(await screen.findByText('User denied access')).toBeInTheDocument();
    expect(window.location.search).toContain('page=auth');
    expect(window.location.search).not.toContain('authError');
    // Removing the parameter must not remove the visible message.
    expect(screen.getByText('User denied access')).toBeInTheDocument();
  });
});
