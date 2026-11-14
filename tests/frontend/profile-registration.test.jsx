import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ApiObservationsPage from '../../src/client/src/pages/ApiObservationsPage.jsx';
import App from '../../src/client/src/App.jsx';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

describe('Profile Registration & Authentication Isolation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('displays an authentication requirement banner when the user is a guest (unauthenticated)', async () => {
    const onShowAuth = vi.fn();
    render(
      <ApiObservationsPage
        user={null}
        onShowAuth={onShowAuth}
        onNavigate={vi.fn()}
        onAnalyze={vi.fn()}
      />
    );

    // Verifies the sign-in guidance is prominently rendered
    expect(screen.getByText('Sign In Required to Register APIs')).toBeInTheDocument();
    expect(
      screen.getByText(/API profiles and telemetry are privately isolated to your user account/)
    ).toBeInTheDocument();

    const signInButtons = screen.getAllByRole('button', { name: /Sign In \/ Sign Up/ });
    expect(signInButtons.length).toBeGreaterThan(0);
    await userEvent.click(signInButtons[0]);
    expect(onShowAuth).toHaveBeenCalled();
  });

  it('prevents unauthenticated profile submission and directs user to sign in without raw failure', async () => {
    const user = userEvent.setup();
    const onShowAuth = vi.fn();
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy;

    render(
      <ApiObservationsPage
        user={null}
        onShowAuth={onShowAuth}
        onNavigate={vi.fn()}
        onAnalyze={vi.fn()}
      />
    );

    await user.type(screen.getByLabelText('API name'), 'Payments Gateway');
    await user.click(screen.getByRole('button', { name: 'Register API' }));

    // Must not call backend without session
    expect(fetchSpy).not.toHaveBeenCalled();

    // Must show friendly, actionable error notice with sign-in action
    expect(await screen.findByText(/Authentication is required to register and isolate API profiles/)).toBeInTheDocument();
    expect(onShowAuth).toHaveBeenCalled();
  });

  it('allows authenticated users to register an API profile successfully', async () => {
    const user = userEvent.setup();
    const mockUser = { id: 'u1', email: 'architect@example.test' };
    const mockCreated = {
      id: 'p1',
      userId: 'u1',
      name: 'Cloudflare Ingress',
      base_url: 'https://api.cloudflare.test',
      notes: null,
      auth_ack: false,
      created_at: new Date().toISOString(),
    };

    let listCalled = false;
    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const urlStr = String(url);
      const method = options.method ?? 'GET';

      if (urlStr.endsWith('/api/v1/api-profiles') && method === 'POST') {
        listCalled = true;
        return jsonResponse(mockCreated, 201);
      }
      if (urlStr.endsWith('/api/v1/api-profiles') && method === 'GET') {
        return jsonResponse({ items: listCalled ? [mockCreated] : [] });
      }
      return jsonResponse({});
    });

    const onProfileCreated = vi.fn();

    render(
      <ApiObservationsPage
        user={mockUser}
        onShowAuth={vi.fn()}
        onNavigate={vi.fn()}
        onAnalyze={vi.fn()}
        onProfileCreated={onProfileCreated}
      />
    );

    // Guest banner must NOT be shown for authenticated user
    expect(screen.queryByText('Sign In Required to Register APIs')).not.toBeInTheDocument();

    await user.type(screen.getByLabelText('API name'), 'Cloudflare Ingress');
    await user.type(screen.getByLabelText(/Base URL/), 'https://api.cloudflare.test');
    await user.click(screen.getByRole('button', { name: 'Register API' }));

    expect(await screen.findByText('API profile registered. Its URL is descriptive metadata only.')).toBeInTheDocument();
    expect(onProfileCreated).toHaveBeenCalledWith(mockCreated);
  });

  it('handles session expiration (401 response from backend) with actionable sign-in guidance', async () => {
    const user = userEvent.setup();
    const mockUser = { id: 'u1', email: 'architect@example.test' };
    const onShowAuth = vi.fn();

    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const urlStr = String(url);
      const method = options.method ?? 'GET';

      if (urlStr.endsWith('/api/v1/api-profiles') && method === 'POST') {
        return jsonResponse({ error: { code: 'UNAUTHORIZED', message: 'Authentication required to access this resource' } }, 401);
      }
      return jsonResponse({ items: [] });
    });

    render(
      <ApiObservationsPage
        user={mockUser}
        onShowAuth={onShowAuth}
        onNavigate={vi.fn()}
        onAnalyze={vi.fn()}
      />
    );

    await user.type(screen.getByLabelText('API name'), 'Expired Session Test');
    await user.click(screen.getByRole('button', { name: 'Register API' }));

    expect(await screen.findByText(/Authentication session expired or required/)).toBeInTheDocument();
    expect(onShowAuth).toHaveBeenCalled();
  });

  it('App component: signing in from observations page restores the user to observations', async () => {
    const user = userEvent.setup();

    let authenticated = false;
    const testUser = { id: 'user-77', email: 'dev@example.test' };

    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const urlStr = String(url);
      const method = options.method ?? 'GET';

      if (urlStr.endsWith('/api/v1/health')) return jsonResponse({ status: 'ok' });
      if (urlStr.endsWith('/api/v1/ready')) return jsonResponse({ status: 'ready' });
      if (urlStr.endsWith('/api/v1/auth/me')) {
        return jsonResponse(authenticated ? { authenticated: true, user: testUser } : { authenticated: false, user: null });
      }
      if (urlStr.endsWith('/api/v1/auth/signin') && method === 'POST') {
        authenticated = true;
        return jsonResponse({ user: testUser, csrfToken: 'csrf-123' });
      }
      if (urlStr.endsWith('/api/v1/api-profiles')) {
        return jsonResponse({ items: [] });
      }
      return jsonResponse({});
    });

    render(<App initialPage="observations" />);

    // Initially on observations as guest
    expect(await screen.findByText('Sign In Required to Register APIs')).toBeInTheDocument();

    // Click "Sign In / Sign Up →" in the observations notice
    const signInBtn = screen.getAllByRole('button', { name: /Sign In \/ Sign Up/ })[0];
    await user.click(signInBtn);

    // Verify it took us to auth
    expect(await screen.findByRole('heading', { name: 'Welcome back' })).toBeInTheDocument();

    // Fill in sign in credentials and submit
    await user.type(screen.getByLabelText(/Email/), 'dev@example.test');
    await user.type(screen.getByLabelText(/Password/), 'SecretPass123!');
    await user.click(screen.getByRole('button', { name: /^Sign In$/ }));

    // User is returned directly to observations, now authenticated!
    expect(await screen.findByRole('heading', { name: 'Register a profile' })).toBeInTheDocument();
    expect(screen.queryByText('Sign In Required to Register APIs')).not.toBeInTheDocument();
  });
});
