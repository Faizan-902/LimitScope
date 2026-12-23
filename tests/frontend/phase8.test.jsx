import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/src/App.jsx';
import InspectPage from '../../src/client/src/pages/InspectPage.jsx';
import PolicyAdvisorPage from '../../src/client/src/pages/PolicyAdvisorPage.jsx';
import ComparisonPage from '../../src/client/src/pages/ComparisonPage.jsx';
import HistoryPage from '../../src/client/src/pages/HistoryPage.jsx';
import AuthPage from '../../src/client/src/pages/AuthPage.jsx';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

const mockProfiles = [
  {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Stripe Payments API',
    base_url: 'https://api.stripe.test/v1',
    notes: 'Primary payment provider',
    auth_ack: true,
    created_at: new Date('2026-01-01').toISOString(),
  },
  {
    id: '22222222-2222-4222-8222-222222222222',
    name: 'GitHub GraphQL API',
    base_url: 'https://api.github.test/graphql',
    notes: 'Secondary code repository API',
    auth_ack: true,
    created_at: new Date('2026-01-02').toISOString(),
  },
];
const verifiedOperator = { id: 'operator', emailVerified: true };

const mockSnapshot = {
  id: 'snap-1',
  profileId: mockProfiles[0].id,
  targetUrl: mockProfiles[0].base_url,
  httpStatus: 200,
  durationMs: 45,
  rateLimitHeaders: {
    'ratelimit-limit': '100',
    'ratelimit-remaining': '95',
    'ratelimit-reset': '3600',
  },
  extractedLimits: {
    limit: 100,
    remaining: 95,
    resetSeconds: 3600,
    retryAfterSeconds: null,
  },
  createdAt: new Date().toISOString(),
};

const mockPolicy = {
  profileId: mockProfiles[0].id,
  leadingModel: 'token-bucket',
  isAmbiguous: false,
  recommendations: {
    safeRequestBudget: { value: 80, unit: 'req / window', tag: 'Evidence-supported', explanation: '80% of capacity' },
    suggestedIntervalMs: { value: 1200, unit: 'ms between requests', tag: 'Hypothesis-dependent', explanation: 'Even pacing' },
    cooldownMs: { value: 2000, unit: 'ms cooldown', tag: 'Conservative default', explanation: 'Base cooldown' },
    maxInFlightRequests: { value: 2, unit: 'concurrent requests', tag: 'Conservative default', explanation: 'Concurrency guard' },
  },
  modelGuidance: [
    { title: 'Token Bucket Handling', text: 'Space out bursts smoothly.' },
  ],
  clientCodeSnippet: '// LimitScope auto-generated client\nconst rateLimiter = { intervalMs: 1200 };',
  exportJson: { leadingModel: 'token-bucket', recommendations: {} },
  markdownReport: '# Client Policy Report',
};

const mockSim = {
  naive: { accepted: 10, rejected: 10, rejectionRate: 0.5 },
  paced: { accepted: 20, rejected: 0, rejectionRate: 0.0 },
  improvement: { rejectionsAvoided: 10, rejectionRateReduction: 0.5 },
  note: 'Simulated over 30 virtual requests.',
};

function fetchFor(routes = {}) {
  return vi.fn(async (url, options = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const method = options.method ?? 'GET';
    const key = `${method} ${path}`;
    if (routes[key]) return routes[key](options, url);
    if (routes[path]) return routes[path](options, url);
    if (path === '/api/v1/health') return jsonResponse({ status: 'ok' });
    if (path === '/api/v1/ready') return jsonResponse({ status: 'ready' });
    if (path === '/api/v1/benchmarks') return jsonResponse({ items: [], limit: 5 });
    if (path === '/api/v1/api-profiles') return jsonResponse({ items: mockProfiles });
    if (path === `/api/v1/api-profiles/${mockProfiles[0].id}`) {
      return jsonResponse({
        ...mockProfiles[0],
        inspections: [mockSnapshot],
        imports: [],
      });
    }
    if (path === `/api/v1/api-profiles/${mockProfiles[0].id}/policy`) {
      return jsonResponse(mockPolicy);
    }
    if (path === '/api/v1/auth/me') return jsonResponse({ authenticated: false, user: null });
    return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404);
  });
}

beforeEach(() => {
  globalThis.fetch = fetchFor();
});

describe('LimitScope Phase 8 Features', () => {
  it('renders overview with 8 workflow steps and live status strip', async () => {
    render(<App />);
    expect(await screen.findByText('API connected')).toBeInTheDocument();
    expect(screen.getByText(/API rate-limit intelligence, algorithm analysis & client policy advisor/i)).toBeInTheDocument();
    expect(screen.getByText(/Primary Investigation Workflow/i)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Account & Security' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Register API Profile' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Inspect Reported Limits' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Client Policy Advisor' })).toBeInTheDocument();
  });

  it('renders auth page with email forms and Google button', async () => {
    const user = userEvent.setup();
    const handleSuccess = vi.fn();
    render(<AuthPage onAuthSuccess={handleSuccess} />);

    // Sign In page
    expect(screen.getByRole('heading', { name: 'Welcome back' })).toBeInTheDocument();
    expect(screen.getByText(/Sign in to LimitScope/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Continue with Google/i })).toBeInTheDocument();
    expect(screen.getByText(/OR CONTINUE WITH EMAIL/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Email address/i)).toBeInTheDocument();

    const pwInput = screen.getByLabelText(/^Password$/i);
    expect(pwInput).toHaveAttribute('type', 'password');
    expect(pwInput).toHaveAttribute('placeholder', 'At least 8 characters');

    // Password visibility toggle
    const toggleBtn = screen.getByRole('button', { name: 'Show password' });
    await user.click(toggleBtn);
    expect(pwInput).toHaveAttribute('type', 'text');
    await user.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(pwInput).toHaveAttribute('type', 'password');

    // Switch to Sign Up page
    await user.click(screen.getByRole('button', { name: 'Sign up' }));
    expect(screen.getByRole('heading', { name: 'Create your account' })).toBeInTheDocument();
    expect(screen.getByText(/Create your LimitScope account/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue with Google/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/OR CONTINUE WITH EMAIL/i)).not.toBeInTheDocument();
    expect(screen.getByText(/verification link will be sent/i)).toBeInTheDocument();

    // Switch to Forgot Password page: Google button must NOT be present
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    await user.click(screen.getByRole('button', { name: 'Forgot password?' }));
    expect(screen.getByRole('heading', { name: 'Reset your password' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue with Google/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/OR CONTINUE WITH EMAIL/i)).not.toBeInTheDocument();
  });

  it('handles missing Google OAuth configuration honestly with explanatory error message', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      '/api/v1/auth/google/url': () => jsonResponse({ error: { code: 'GOOGLE_AUTH_NOT_CONFIGURED', message: 'Google OAuth not configured' } }, 503),
    });

    render(<AuthPage onAuthSuccess={vi.fn()} />);
    const googleBtn = screen.getByRole('button', { name: /Continue with Google/i });
    await user.click(googleBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Google sign-in is unavailable/i);
    expect(screen.queryByText(/GOOGLE_CLIENT_ID|Google Cloud Console|restart the API/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/simulated/i)).not.toBeInTheDocument();
  });

  it('inspect page displays extracted headers and handles one-shot inspection', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/inspect`]: () => jsonResponse(mockSnapshot),
    });

    render(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByText(/Latest Inspection Snapshot/i)).toBeInTheDocument();
    expect(screen.getByText('HTTP 200')).toBeInTheDocument();
    expect(screen.getByText('3600s')).toBeInTheDocument();

    const inspectBtn = screen.getByRole('button', { name: /Run One-Shot Inspection/i });
    expect(inspectBtn).toBeDisabled();
    const authorization = screen.getByRole('checkbox', { name: /I confirm I am authorized/i });
    expect(authorization).toBeEnabled();
    await user.click(authorization);
    expect(inspectBtn).not.toBeDisabled();
    await user.click(inspectBtn);
  });

  it('keeps draft observation numbers editable and validates them before submission', async () => {
    const observe = vi.fn(() => jsonResponse({ observationCount: 2 }));
    globalThis.fetch = fetchFor({ [`POST /api/v1/api-profiles/${mockProfiles[0].id}/observe`]: observe });
    const user = userEvent.setup();
    render(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    await user.click(await screen.findByRole('checkbox', { name: /I confirm I am authorized/i }));
    const count = screen.getByLabelText(/Request Count/);
    const interval = screen.getByLabelText(/Interval \(ms/);
    await user.clear(count);
    expect(count).toHaveValue(null);
    await user.click(screen.getByRole('button', { name: /Run Observation/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Request count must be a whole number');
    expect(observe).not.toHaveBeenCalled();
    await user.type(count, '2');
    await user.clear(interval);
    await user.type(interval, '2251');
    await user.click(screen.getByRole('button', { name: /Run Observation/ }));
    const [, options] = globalThis.fetch.mock.calls.find(([url]) => url.endsWith('/observe'));
    expect(JSON.parse(options.body)).toEqual({ authAck: true, requestCount: 2, interArrivalMs: 2251 });
    expect(await screen.findByText('Observation Run Complete')).toBeInTheDocument();
  });

  it('offers email-verification guidance instead of running inspection for unverified users', async () => {
    const user = userEvent.setup();
    render(<InspectPage user={{ id: 'operator', emailVerified: false }} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    await user.click(await screen.findByRole('checkbox', { name: /I confirm I am authorized/i }));
    expect(screen.getByText('Verify your email before starting active inspection.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Run One-Shot Inspection/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Run Observation/ })).toBeDisabled();
  });

  it('loads the selected inspection profile when profiles arrive after page mount', async () => {
    const { rerender } = render(<InspectPage profiles={[]} activeProfileId="" />);
    rerender(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByRole('checkbox', { name: /I confirm I am authorized/i })).toBeEnabled();
    expect(screen.getByLabelText('Select Registered API Profile')).toHaveValue(mockProfiles[0].id);
  });

  it('policy advisor renders recommendations, copy snippet, and simulates policy', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}/policy`]: () => jsonResponse(mockPolicy),
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/simulate-policy`]: () => jsonResponse(mockSim),
    });

    render(<PolicyAdvisorPage profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByText(/Recommended Client Parameters/i)).toBeInTheDocument();
    expect(screen.getByText('80')).toBeInTheDocument();
    expect(screen.getByText('1200 ms')).toBeInTheDocument();
    expect(screen.getByText('Evidence-supported')).toHaveClass('tag-evidence-supported');
    expect(screen.getByText('Hypothesis-dependent')).toHaveClass('tag-hypothesis-dependent');
    expect(screen.getAllByText('Conservative default')[0]).toHaveClass('tag-conservative-default');

    const simBtn = screen.getByRole('button', { name: /Simulate Policy vs Naive Workload/i });
    await user.click(simBtn);
    expect(await screen.findByText(/Simulation Comparison/i)).toBeInTheDocument();
    expect(screen.getByText('Rejections Avoided:')).toBeInTheDocument();
  });

  it('names tied models and highlights a policy simulation that increases rejections', async () => {
    const user = userEvent.setup();
    const policy = { ...mockPolicy, isAmbiguous: true, exportJson: { ...mockPolicy.exportJson, tiedModels: ['fixed-window', 'token-bucket'] } };
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}/policy`]: () => jsonResponse(policy),
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/simulate-policy`]: () => jsonResponse({
        ...mockSim,
        naive: mockSim.paced,
        paced: mockSim.naive,
        improvement: { rejectionsAvoided: -10, rejectionRateReduction: -0.5, isRegression: true },
      }),
    });
    render(<PolicyAdvisorPage profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByText('Tied models · Fixed window, Token bucket')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Simulate Policy vs Naive Workload/i }));
    const warning = await screen.findByText('Regression. Pacing increased rejections.');
    expect(warning.closest('.improvement-summary')).toHaveClass('improvement-regression');
    expect(screen.getByText('Additional rejections:').parentElement).toHaveTextContent('10');
    expect(screen.queryByText('Rejections Avoided:')).not.toBeInTheDocument();
  });

  it('keeps policy and simulation results bound to the selected profile', async () => {
    const user = userEvent.setup();
    let releaseOldPolicy;
    let releaseOldSimulation;
    const oldPolicy = new Promise((resolve) => { releaseOldPolicy = resolve; });
    const oldSimulation = new Promise((resolve) => { releaseOldSimulation = resolve; });
    let policyGets = 0;
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}/policy`]: () => {
        policyGets += 1;
        return policyGets === 1 ? jsonResponse(mockPolicy) : oldPolicy;
      },
      [`GET /api/v1/api-profiles/${mockProfiles[1].id}/policy`]: () => jsonResponse({ error: { message: 'Not found' } }, 404),
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/simulate-policy`]: () => oldSimulation,
    });
    render(<PolicyAdvisorPage profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByText('1200 ms')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Simulate Policy vs Naive Workload/i }));
    await user.selectOptions(screen.getByLabelText('Select API Profile'), mockProfiles[1].id);
    expect(screen.queryByText('1200 ms')).not.toBeInTheDocument();
    await act(async () => { releaseOldSimulation(jsonResponse(mockSim)); await oldSimulation; });
    expect(screen.queryByText(/Simulation Comparison/i)).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Select API Profile'), mockProfiles[0].id);
    await user.selectOptions(screen.getByLabelText('Select API Profile'), mockProfiles[1].id);
    await act(async () => { releaseOldPolicy(jsonResponse(mockPolicy)); await oldPolicy; });
    await waitFor(() => expect(screen.queryByText('1200 ms')).not.toBeInTheDocument());
  });

  it('comparison page renders side-by-side metrics for two profiles', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      'POST /api/v1/api-profiles/compare': () => jsonResponse({
        profileA: { profile: mockProfiles[0], latestSnapshot: mockSnapshot, importCount: 1, policy: mockPolicy },
        profileB: { profile: mockProfiles[1], latestSnapshot: null, importCount: 0, policy: null },
      }),
    });

    render(<ComparisonPage profiles={mockProfiles} />);
    const compareBtn = screen.getByRole('button', { name: /Compare APIs/i });
    expect(compareBtn).not.toBeDisabled();
    await user.click(compareBtn);

    expect(await screen.findByRole('heading', { name: 'Stripe Payments API' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'GitHub GraphQL API' })).toBeInTheDocument();
  });

  it('history page lists inspection snapshots and quota change alerts', async () => {
    const snapshotsWithChange = [
      {
        id: 's2',
        httpStatus: 200,
        createdAt: new Date('2026-01-02T10:00:00Z').toISOString(),
        extractedLimits: { limit: 120, remaining: 110, resetSeconds: 1800 },
      },
      {
        id: 's1',
        httpStatus: 200,
        createdAt: new Date('2026-01-01T10:00:00Z').toISOString(),
        extractedLimits: { limit: 100, remaining: 90, resetSeconds: 3600 },
      },
    ];

    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}`]: () => jsonResponse({
        profile: mockProfiles[0],
        inspections: snapshotsWithChange,
        imports: [],
      }),
    });

    render(<HistoryPage profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    expect(await screen.findByText(/Quota limit changed from 100 to 120/i)).toBeInTheDocument();
  });

  it('updates navigation bar on authenticated session and sign out', async () => {
    const user = userEvent.setup();
    const mockUser = { id: 'u1', email: 'architect@example.test', emailVerified: true };

    globalThis.fetch = fetchFor({
      '/api/v1/auth/me': () => jsonResponse({ authenticated: true, user: mockUser, csrfToken: 'csrf-test' }),
      'POST /api/v1/auth/signout': () => jsonResponse({ success: true }),
    });

    render(<App />);

    // Authenticated state: user email and initial badge rendered
    const userEmailElements = await screen.findAllByText('architect@example.test');
    expect(userEmailElements.length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('A')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign In' })).not.toBeInTheDocument();

    // Navigate to Account page via avatar badge
    await user.click(screen.getByTitle('Account Settings'));
    expect(await screen.findByRole('heading', { name: /Account & Security Settings/i })).toBeInTheDocument();
    expect(screen.getByText('✓ Verified')).toBeInTheDocument();

    // Sign out
    const signOutBtn = screen.getByRole('button', { name: /Sign Out/i });
    await user.click(signOutBtn);

    // Unauthenticated state: "Sign In" button is restored in topbar
    expect(await screen.findByRole('button', { name: 'Sign In' })).toBeInTheDocument();
    expect(screen.queryByText('architect@example.test')).not.toBeInTheDocument();
  });

  it('reports a failed sign out and preserves the signed-in state', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      '/api/v1/auth/me': () => jsonResponse({ authenticated: true, user: { id: 'u1', email: 'architect@example.test', emailVerified: true }, csrfToken: 'csrf-test' }),
      'POST /api/v1/auth/signout': () => jsonResponse({ error: { message: 'Session service unavailable' } }, 503),
    });
    render(<App />);
    await user.click(await screen.findByTitle('Account Settings'));
    await user.click(screen.getByRole('button', { name: /Sign Out/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not sign out');
    expect(screen.getAllByText('architect@example.test').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Sign In' })).not.toBeInTheDocument();
  });

  it('clears the workspace if signout fails after clearing the browser session', async () => {
    const user = userEvent.setup();
    let signedIn = true;
    globalThis.fetch = fetchFor({
      '/api/v1/auth/me': () => jsonResponse(signedIn
        ? { authenticated: true, user: { id: 'u1', email: 'architect@example.test', emailVerified: true }, csrfToken: 'csrf-test' }
        : { authenticated: false, user: null }),
      'POST /api/v1/auth/signout': () => {
        signedIn = false;
        return jsonResponse({ error: { message: 'Session service unavailable' } }, 503);
      },
    });
    render(<App />);
    await user.click(await screen.findByTitle('Account Settings'));
    await user.click(screen.getByRole('button', { name: /Sign Out/i }));
    expect(await screen.findByRole('button', { name: 'Sign In' })).toBeInTheDocument();
    expect(screen.queryByText('architect@example.test')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Server session revocation could not be confirmed');
  });

  it('inspect page displays error banner when outbound inspection is disabled or rate limited', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/inspect`]: () =>
        jsonResponse({ error: { code: 'OUTBOUND_INSPECTION_DISABLED', message: 'Active outbound inspection is currently disabled by operator policy.' } }, 403),
    });

    render(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    const inspectBtn = await screen.findByRole('button', { name: /Run One-Shot Inspection/i });
    await user.click(await screen.findByRole('checkbox', { name: /I confirm I am authorized/i }));
    await user.click(inspectBtn);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Active outbound inspection is currently disabled/i);
  });

  it('profile switch clears authorization and ignores an older profile response', async () => {
    const user = userEvent.setup();
    let finishOld;
    const oldResponse = new Promise((resolve) => { finishOld = resolve; });
    const outbound = vi.fn(() => jsonResponse({ error: { message: 'Disabled' } }, 403));
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}`]: () => oldResponse,
      [`GET /api/v1/api-profiles/${mockProfiles[1].id}`]: () => jsonResponse({ ...mockProfiles[1], inspections: [] }),
      [`POST /api/v1/api-profiles/${mockProfiles[1].id}/inspect`]: outbound,
    });
    render(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    const checkbox = screen.getByRole('checkbox', { name: /I confirm I am authorized/i });
    expect(checkbox).toBeDisabled();
    await user.selectOptions(screen.getByLabelText('Select Registered API Profile'), mockProfiles[1].id);
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Run One-Shot Inspection' })).toBeDisabled();
    await screen.findByText(mockProfiles[1].base_url);
    expect(outbound).not.toHaveBeenCalled();
    finishOld(jsonResponse({ ...mockProfiles[0], inspections: [] }));
    expect(checkbox).not.toBeChecked();
  });

  it('does not carry confirmed authorization to another profile', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[1].id}`]: () => jsonResponse({ ...mockProfiles[1], inspections: [] }),
    });
    render(<InspectPage user={verifiedOperator} profiles={mockProfiles} activeProfileId={mockProfiles[0].id} />);
    const checkbox = await screen.findByRole('checkbox', { name: /I confirm I am authorized/i });
    await screen.findByText('Latest Inspection Snapshot');
    await user.click(checkbox);
    expect(checkbox).toBeChecked();
    await user.selectOptions(screen.getByLabelText('Select Registered API Profile'), mockProfiles[1].id);
    expect(checkbox).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Run One-Shot Inspection' })).toBeDisabled();
  });

  it('confirms Google Sign-In is absent from dashboard, overview, account settings, and main layout', async () => {
    const mockUser = { id: 'u1', email: 'architect@example.test', emailVerified: true };
    globalThis.fetch = fetchFor({
      '/api/v1/auth/me': () => jsonResponse({ authenticated: true, user: mockUser, csrfToken: 'csrf-test' }),
    });

    render(<App />);
    expect(await screen.findByText('API connected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Continue with Google/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/OR CONTINUE WITH EMAIL/i)).not.toBeInTheDocument();
  });
});

describe('Policy inference selection', () => {
  it('only submits inference and import IDs for the matching profile', async () => {
    const user = userEvent.setup();
    const inference = { bestCandidates: [{ model: 'token-bucket', parameters: { capacity: 2, refillRatePerSecond: 1 } }] };
    let submitted;
    globalThis.fetch = fetchFor({
      [`GET /api/v1/api-profiles/${mockProfiles[0].id}/policy`]: () => jsonResponse({ error: { message: 'Not found' } }, 404),
      [`POST /api/v1/api-profiles/${mockProfiles[0].id}/policy`]: (options) => {
        submitted = JSON.parse(options.body);
        return jsonResponse(mockPolicy, 201);
      },
    });
    render(<PolicyAdvisorPage profiles={mockProfiles} activeProfileId={mockProfiles[0].id} latestInference={{ id: 'run-1', result: inference }} inferenceTraceSource={{ importId: 'import-1', profileId: mockProfiles[0].id }} />);
    const confirmation = screen.getByRole('checkbox', { name: /latest inference from this profile/i });
    expect(confirmation).toBeChecked();
    await user.click(screen.getByRole('button', { name: /Synthesize Policy Advisor/i }));
    expect(await screen.findByText('1200 ms')).toBeInTheDocument();
    expect(submitted).toEqual({ inferenceId: 'run-1', importId: 'import-1' });
    await user.click(confirmation);
    await user.click(screen.getByRole('button', { name: /Synthesize Policy Advisor/i }));
    await waitFor(() => expect(submitted).toEqual({}));
    await user.selectOptions(screen.getByLabelText('Select API Profile'), mockProfiles[1].id);
    expect(screen.queryByRole('checkbox', { name: /latest inference from this profile/i })).not.toBeInTheDocument();
  });
});
