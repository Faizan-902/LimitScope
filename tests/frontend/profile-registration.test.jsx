import { act, render, screen, waitFor } from '@testing-library/react';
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

  it('invalidates edited previews and saves the exact validated import request', async () => {
    const user = userEvent.setup();
    const profile = { id: 'profile-1', name: 'Test API', base_url: null, created_at: new Date().toISOString() };
    const preview = {
      trace: { observations: [{ requestId: 'request-000001', timestampMs: 0, accepted: true }] },
      records: [{ requestId: 'request-000001', timestampMs: 0, status: 200, accepted: true, headers: {} }],
    };
    let previewBody;
    let savedBody;
    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (path === '/api/v1/api-profiles') return jsonResponse({ items: [profile] });
      if (path === `/api/v1/api-profiles/${profile.id}`) return jsonResponse({ ...profile, imports: [] });
      if (path.endsWith('/import-preview')) {
        previewBody = JSON.parse(options.body);
        return jsonResponse(preview);
      }
      if (path.endsWith('/imports')) {
        savedBody = JSON.parse(options.body);
        return jsonResponse({ id: 'import-1', profile_id: profile.id, source_format: 'csv', observation_count: 1, created_at: new Date().toISOString(), ...preview }, 201);
      }
      return jsonResponse({});
    });
    const onAnalyze = vi.fn();
    render(<ApiObservationsPage user={{ id: 'u1' }} onAnalyze={onAnalyze} />);
    await user.click(await screen.findByRole('button', { name: /Test API/ }));
    const file = new File(['timestamp,status\n0,200'], 'observations.csv', { type: 'text/csv' });
    file.text = async () => 'timestamp,status\n0,200';
    await user.upload(screen.getByLabelText(/CSV or JSON file/), file);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview and validate' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
    expect(await screen.findByRole('button', { name: 'Confirm import and analyze trace' })).toBeInTheDocument();
    await user.clear(screen.getByLabelText('Accepted status codes'));
    await user.type(screen.getByLabelText('Accepted status codes'), '200');
    expect(screen.queryByRole('button', { name: 'Confirm import and analyze trace' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
    await user.click(await screen.findByRole('button', { name: 'Confirm import and analyze trace' }));
    await waitFor(() => expect(onAnalyze).toHaveBeenCalledTimes(1));
    expect(savedBody).toEqual(previewBody);
    expect(savedBody.statusMapping.accepted).toEqual([200]);
    expect(screen.queryByRole('button', { name: 'Confirm import and analyze trace' })).not.toBeInTheDocument();
  });

  it('ignores a preview response after switching profiles', async () => {
    const user = userEvent.setup();
    const profiles = [
      { id: 'profile-1', name: 'First API', created_at: new Date().toISOString() },
      { id: 'profile-2', name: 'Second API', created_at: new Date().toISOString() },
    ];
    let releasePreview;
    const pendingPreview = new Promise((resolve) => { releasePreview = resolve; });
    const importCall = vi.fn();
    globalThis.fetch = vi.fn(async (url, options = {}) => {
      const path = String(url);
      if (path === '/api/v1/api-profiles') return jsonResponse({ items: profiles });
      if (path === '/api/v1/api-profiles/profile-1/import-preview') return pendingPreview;
      if (path.endsWith('/imports') && options.method === 'POST') return importCall();
      const profile = profiles.find((item) => path === `/api/v1/api-profiles/${item.id}`);
      if (profile) return jsonResponse({ ...profile, imports: [] });
      return jsonResponse({});
    });
    render(<ApiObservationsPage user={{ id: 'u1' }} onAnalyze={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /First API/ }));
    const file = new File(['timestamp,status\n0,200'], 'observations.csv', { type: 'text/csv' });
    file.text = async () => 'timestamp,status\n0,200';
    await user.upload(screen.getByLabelText(/CSV or JSON file/), file);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Preview and validate' })).toBeEnabled());
    await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
    await user.click(screen.getByRole('button', { name: /Second API/ }));
    await act(async () => {
      releasePreview(jsonResponse({ records: [{ requestId: 'request-000001', timestampMs: 0, accepted: true, headers: {} }], trace: { observations: [] } }));
      await pendingPreview;
    });
    expect(screen.queryByRole('button', { name: 'Confirm import and analyze trace' })).not.toBeInTheDocument();
    expect(importCall).not.toHaveBeenCalled();
  });

  it('ignores a profile list response from the previous account', async () => {
    const oldProfile = { id: 'old-profile', name: 'Old account API', created_at: new Date().toISOString() };
    const newProfile = { id: 'new-profile', name: 'New account API', created_at: new Date().toISOString() };
    let releaseOld;
    const oldList = new Promise((resolve) => { releaseOld = resolve; });
    let lists = 0;
    globalThis.fetch = vi.fn(async () => {
      lists += 1;
      return lists === 1 ? oldList : jsonResponse({ items: [newProfile] });
    });
    const view = render(<ApiObservationsPage user={{ id: 'old-user' }} onAnalyze={vi.fn()} />);
    view.rerender(<ApiObservationsPage user={{ id: 'new-user' }} onAnalyze={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /New account API/ })).toBeInTheDocument();
    await act(async () => { releaseOld(jsonResponse({ items: [oldProfile] })); await oldList; });
    expect(screen.queryByRole('button', { name: /Old account API/ })).not.toBeInTheDocument();
  });

  it('does not show a completed registration from a previous account', async () => {
    const user = userEvent.setup();
    const oldProfile = { id: 'old-profile', name: 'Old account API', created_at: new Date().toISOString() };
    let releaseRegistration;
    const pendingRegistration = new Promise((resolve) => { releaseRegistration = resolve; });
    const onProfileCreated = vi.fn();
    globalThis.fetch = vi.fn(async (url, options = {}) => {
      if (String(url) === '/api/v1/api-profiles' && options.method === 'POST') return pendingRegistration;
      if (String(url) === '/api/v1/api-profiles') return jsonResponse({ items: [] });
      return jsonResponse({});
    });
    const props = { onAnalyze: vi.fn(), onProfileCreated };
    const view = render(<ApiObservationsPage {...props} user={{ id: 'old-user' }} />);
    await user.type(screen.getByLabelText('API name'), oldProfile.name);
    await user.click(screen.getByRole('button', { name: 'Register API' }));
    view.rerender(<ApiObservationsPage {...props} user={{ id: 'new-user' }} />);
    await act(async () => {
      releaseRegistration(jsonResponse(oldProfile, 201));
      await pendingRegistration;
    });
    expect(screen.queryByRole('button', { name: /Old account API/ })).not.toBeInTheDocument();
    expect(screen.queryByText('API profile registered. Its URL is descriptive metadata only.')).not.toBeInTheDocument();
    expect(screen.getByLabelText('API name')).toHaveValue('');
    expect(onProfileCreated).not.toHaveBeenCalled();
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
        return jsonResponse(authenticated ? { authenticated: true, user: testUser, csrfToken: 'csrf-123' } : { authenticated: false, user: null });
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
