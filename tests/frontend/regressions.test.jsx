import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import App from '../../src/client/src/App.jsx';
import ApiObservationsPage from '../../src/client/src/pages/ApiObservationsPage.jsx';
import BenchmarksPage from '../../src/client/src/pages/BenchmarksPage.jsx';
import ExperimentsPage from '../../src/client/src/pages/ExperimentsPage.jsx';
import SimulationPage from '../../src/client/src/pages/SimulationPage.jsx';
import HistoryPage from '../../src/client/src/pages/HistoryPage.jsx';
import ComparisonPage from '../../src/client/src/pages/ComparisonPage.jsx';
import PolicyAdvisorPage from '../../src/client/src/pages/PolicyAdvisorPage.jsx';
import { TraceTimeline } from '../../src/client/src/components/TracePanel.jsx';
import { EmptyState } from '../../src/client/src/components/Notice.jsx';
import { api, SESSION_EXPIRED_EVENT } from '../../src/client/src/api/client.js';
import { trace } from './fixtures.js';

const profiles = [{ id: 'a', name: 'API Alpha' }, { id: 'b', name: 'API Beta' }];
const response = (data) => ({ ok: true, status: 200, json: async () => data });
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url) => {
    if (url.endsWith('/health')) return response({ status: 'ok' });
    if (url.endsWith('/ready')) return response({ status: 'ready' });
    if (url.endsWith('/auth/me')) return response({ authenticated: false, user: null });
    return response({ items: [] });
  });
});

it('keeps numeric simulation drafts empty and submits a zero-count boundary workload without a seed', async () => {
  const user = userEvent.setup();
  render(<SimulationPage user={{ id: 'operator' }} onSimulationComplete={vi.fn()} />);
  const limit = screen.getByLabelText('Request limit');
  await user.clear(limit);
  expect(limit).toHaveValue(null);
  await user.click(screen.getByRole('button', { name: 'Generate trace' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Request limit must be a valid/);
  expect(globalThis.fetch).not.toHaveBeenCalled();
  await user.type(limit, '5');
  await user.selectOptions(screen.getByLabelText('Request pattern'), 'boundary');
  const count = screen.getByLabelText('Request count');
  const duration = screen.getByLabelText('Duration (ms)');
  await user.clear(count);
  await user.type(count, '0');
  await user.clear(duration);
  await user.type(duration, '0');
  await user.click(screen.getByRole('button', { name: 'Generate trace' }));
  const [url, options] = globalThis.fetch.mock.calls[0];
  expect(url).toBe('/api/v1/simulations');
  expect(JSON.parse(options.body)).toMatchObject({ parameters: { limit: 5 }, requestCount: 0, durationMs: 0, workload: { type: 'boundary' } });
  expect(JSON.parse(options.body)).not.toHaveProperty('seed');
});

it('opens experiment selection with a candidate grid when the saved ranking exceeds twenty entries', () => {
  render(<ExperimentsPage user={{ id: 'operator' }} latestTrace={trace} latestInferenceTrace={trace}
    latestInference={{ result: { ranking: Array.from({ length: 21 }, () => ({})) } }} />);
  expect(screen.getByRole('radio', { name: /Last inference result/ })).toBeDisabled();
  expect(screen.getByRole('radio', { name: /Candidate search space/ })).toBeChecked();
});

it('shows a saved-policy service error instead of the empty state and reserves emptiness for 404', async () => {
  globalThis.fetch = vi.fn(async (url) => url.endsWith('/a/policy')
    ? { ok: false, status: 503, json: async () => ({ error: { message: 'Policy storage is unavailable' } }) }
    : { ok: false, status: 404, json: async () => ({ error: { message: 'Policy not found' } }) });
  const user = userEvent.setup();
  render(<PolicyAdvisorPage profiles={profiles} activeProfileId="a" />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Policy storage is unavailable');
  expect(screen.queryByText('No Client Policy Generated Yet')).not.toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('Select API Profile'), 'b');
  expect(await screen.findByText('No Client Policy Generated Yet')).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('distinguishes a connected API from a database readiness failure', async () => {
  const defaults = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url, options) => url.endsWith('/ready')
    ? { ok: false, status: 503, json: async () => ({ status: 'unavailable' }) }
    : defaults(url, options));
  render(<App />);
  expect(await screen.findByText('API connected')).toBeInTheDocument();
  expect(screen.getByText(/Database unavailable/)).toBeInTheDocument();
  expect(screen.queryByText(/Checking database/)).not.toBeInTheDocument();
});

it('does not show a quota change when one snapshot is missing its limit', async () => {
  globalThis.fetch = vi.fn(async () => response({ inspections: [
    { id: 'new', httpStatus: 200, extractedLimits: { limit: 10 }, createdAt: '2026-01-01' },
    { id: 'old', httpStatus: 200, extractedLimits: { limit: null }, createdAt: '2025-12-31' },
  ], imports: [] }));
  render(<HistoryPage profiles={profiles} activeProfileId="a" />);
  expect(await screen.findByText('10')).toBeInTheDocument();
  expect(screen.queryByText(/Quota limit changed/)).not.toBeInTheDocument();
});

it('keeps the verification prompt visible after successful signup navigates to the workspace', async () => {
  const defaults = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url, options) => url.endsWith('/auth/signup')
    ? response({ user: { id: 'signed-up', email: 'operator@example.test', emailVerified: false } })
    : defaults(url, options));
  const user = userEvent.setup();
  render(<App initialPage="auth" />);
  await user.click(screen.getByRole('button', { name: 'Sign up' }));
  await user.type(screen.getByLabelText('Email address'), 'operator@example.test');
  const password = screen.getByLabelText('Password');
  expect(password).toHaveAttribute('maxlength', '128');
  await user.type(password, 'Passphrase123!');
  await user.click(screen.getByRole('button', { name: 'Create Account' }));
  expect(await screen.findByText('Check your email for a verification link.')).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: 'Create your account' })).not.toBeInTheDocument();
});

it('gives each trace timeline distinct accessible names and descriptions', () => {
  render(<><TraceTimeline observations={trace.observations} /><TraceTimeline observations={trace.observations} /></>);
  const charts = screen.getAllByRole('img', { name: 'Request outcome sequence' });
  expect(charts).toHaveLength(2);
  for (const attribute of ['aria-labelledby', 'aria-describedby']) {
    const ids = charts.map((chart) => chart.getAttribute(attribute));
    expect(ids[0]).not.toBe(ids[1]);
    expect(charts.every((chart, index) => chart.contains(document.getElementById(ids[index])))).toBe(true);
  }
});

it('keeps static empty states outside the live region', () => {
  render(<EmptyState title="No records saved" />);
  expect(screen.getByRole('heading', { name: 'No records saved' })).toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('keeps URL navigation reloadable from a direct workspace path and restores it on Back', async () => {
  window.history.replaceState(null, '', '/simulation');
  const user = userEvent.setup();
  const view = render(<App />);
  await screen.findByText('API connected');
  await user.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('button', { name: 'Inference' }));
  expect(window.location.pathname).toBe('/');
  expect(new URLSearchParams(window.location.search).get('page')).toBe('inference');
  view.unmount();
  render(<App />);
  expect(screen.getByRole('heading', { name: 'Compare competing explanations.' })).toBeInTheDocument();
  await act(async () => {
    window.history.replaceState(null, '', '/simulation');
    window.dispatchEvent(new PopStateEvent('popstate', { state: null }));
  });
  expect(screen.getByLabelText('Limiter model')).toBeInTheDocument();
});

it('honors a query workspace override on a direct path', async () => {
  window.history.replaceState(null, '', '/simulation?page=inference');
  render(<App />);
  expect(screen.getByRole('heading', { name: 'Compare competing explanations.' })).toBeInTheDocument();
  await screen.findByText('API connected');
});

it.each(['/missing-workspace', '/?page=missing-workspace'])('shows a recoverable 404 for %s', async (url) => {
  window.history.replaceState(null, '', url);
  const user = userEvent.setup();
  render(<App />);
  await user.click(screen.getByRole('button', { name: /Return to Overview/ }));
  expect(window.location.pathname).toBe('/');
  expect(window.location.search).toBe('');
  await screen.findByText('API connected');
});

it('does not request API profiles for a guest', async () => {
  render(<App />);
  await screen.findByText('API connected');
  expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/auth/me', expect.any(Object));
  expect(globalThis.fetch).not.toHaveBeenCalledWith('/api/v1/api-profiles', expect.any(Object));
});

it('clears the signed-in workspace after a private API request returns 401', async () => {
  const defaults = globalThis.fetch;
  globalThis.fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/auth/me')) return response({ authenticated: true, user: { id: 'owner', email: 'operator@example.test', emailVerified: true }, csrfToken: 'csrf-test' });
    if (url.endsWith('/api-profiles')) return response({ items: profiles });
    if (url.endsWith('/simulations')) return { ok: false, status: 401, json: async () => ({ error: { code: 'UNAUTHORIZED' } }) };
    return defaults(url, options);
  });
  const user = userEvent.setup();
  render(<App initialPage="simulation" />);
  await user.click(await screen.findByRole('button', { name: 'Generate trace' }));
  expect(await screen.findByRole('button', { name: 'Sign in to generate trace' })).toBeInTheDocument();
  const navigation = screen.getByRole('navigation', { name: 'Main navigation' });
  await user.click(within(navigation).getByRole('button', { name: 'Client Policy Advisor' }));
  expect(screen.queryByRole('option', { name: 'API Alpha' })).not.toBeInTheDocument();
});

it('ignores a delayed 401 from a request sent with the previous session cookie', async () => {
  const pending = deferred();
  const listener = vi.fn();
  window.addEventListener(SESSION_EXPIRED_EVENT, listener);
  globalThis.fetch = vi.fn(() => pending.promise);
  try {
    document.cookie = 'limitscope_csrf=old; path=/';
    const result = api.listApiProfiles();
    document.cookie = 'limitscope_csrf=new; path=/';
    pending.resolve({ ok: false, status: 401, json: async () => ({ error: { code: 'UNAUTHORIZED' } }) });
    await expect(result).rejects.toMatchObject({ status: 401 });
    expect(listener).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener(SESSION_EXPIRED_EVENT, listener);
    document.cookie = 'limitscope_csrf=; max-age=0; path=/';
  }
});

it('validates status mappings before preview and recovers after an unreadable file', async () => {
  globalThis.fetch = vi.fn(async (url) => url.endsWith('/api-profiles')
    ? response({ items: profiles }) : response({ ...profiles[0], imports: [], records: [] }));
  const user = userEvent.setup();
  render(<ApiObservationsPage user={{ id: 'owner' }} />);
  await user.click(await screen.findByRole('button', { name: /API Alpha/ }));
  const input = screen.getByLabelText(/CSV or JSON file/);
  const unreadable = new File(['data'], 'unreadable.csv');
  Object.defineProperty(unreadable, 'text', { value: async () => { throw new Error('file unreadable'); } });
  await user.upload(input, unreadable);
  expect(await screen.findByText('Could not read the selected file.')).toBeInTheDocument();
  const readable = new File(['data'], 'readable.csv');
  Object.defineProperty(readable, 'text', { value: async () => 'timestamp,status\n0,200' });
  await user.upload(input, readable);
  const accepted = screen.getByLabelText('Accepted status codes');
  await user.clear(accepted);
  await user.type(accepted, '200, 0xC9,');
  await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
  expect(await screen.findByText(/Accepted status codes must be comma-separated/)).toBeInTheDocument();
  expect(globalThis.fetch.mock.calls.some(([url]) => url.endsWith('/import-preview'))).toBe(false);
  await user.clear(accepted);
  await user.type(accepted, '200,');
  await user.clear(screen.getByLabelText('Rejected status codes'));
  await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
  const [, options] = globalThis.fetch.mock.calls.find(([url]) => url.endsWith('/import-preview'));
  expect(JSON.parse(options.body).statusMapping).toEqual({ accepted: [200], rejected: [] });
});

it('deletes saved imports and removes the deleted profile from other workspace views', async () => {
  const defaults = globalThis.fetch;
  const saved = { id: 'saved-import', observation_count: 3, source_format: 'csv', created_at: '2026-01-01' };
  let listedProfiles = profiles;
  globalThis.fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/auth/me')) return response({ authenticated: true, user: { id: 'owner', email: 'operator@example.test', emailVerified: true }, csrfToken: 'csrf-test' });
    if (url.endsWith('/api-profiles')) return response({ items: listedProfiles });
    if (url.endsWith('/api-profiles/a') && options.method === 'DELETE') {
      listedProfiles = [profiles[1]];
      return { ok: true, status: 204 };
    }
    if (url.endsWith('/api-profiles/a')) return response({ ...profiles[0], imports: [saved] });
    if (url.endsWith('/observation-imports/saved-import')) return { ok: true, status: 204 };
    return defaults(url, options);
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    const user = userEvent.setup();
    render(<App initialPage="observations" />);
    await user.click(await screen.findByRole('button', { name: /API Alpha/ }));
    await user.click(await screen.findByRole('button', { name: /Delete import/ }));
    await screen.findByText('Observation import deleted.');
    expect(screen.queryByRole('button', { name: /3 observations · CSV/ })).not.toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/observation-imports/saved-import', expect.objectContaining({ method: 'DELETE' }));
    await user.click(screen.getByRole('button', { name: 'Delete Profile' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /API Alpha/ })).not.toBeInTheDocument());
    const navigation = screen.getByRole('navigation', { name: 'Main navigation' });
    await user.click(within(navigation).getByRole('button', { name: 'Client Policy Advisor' }));
    expect(screen.getByRole('option', { name: 'API Beta' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'API Alpha' })).not.toBeInTheDocument();
  } finally {
    confirm.mockRestore();
  }
});

it('clears a saved simulation from the workspace only after deletion succeeds', async () => {
  const defaults = globalThis.fetch;
  const deletion = deferred();
  globalThis.fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/auth/me')) return response({ authenticated: true, user: { id: 'owner', email: 'operator@example.test', emailVerified: true }, csrfToken: 'csrf-test' });
    if (url.endsWith('/simulations')) return response({ id: 'simulation-id', trace, configuration: { model: 'fixed-window', parameters: { limit: 3, windowMs: 1000 } } });
    if (url.endsWith('/simulations/simulation-id') && options.method === 'DELETE') return deletion.promise;
    return defaults(url, options);
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  try {
    const user = userEvent.setup();
    render(<App initialPage="simulation" />);
    await user.click(await screen.findByRole('button', { name: 'Generate trace' }));
    await user.click(await screen.findByRole('button', { name: 'Delete simulation' }));
    expect(screen.getByText('Trace generated and saved')).toBeInTheDocument();
    await act(async () => deletion.resolve({ ok: true, status: 204 }));
    expect(screen.queryByText('Trace generated and saved')).not.toBeInTheDocument();
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/v1/simulations/simulation-id', expect.objectContaining({ method: 'DELETE' }));
  } finally {
    confirm.mockRestore();
  }
});

it('ignores a late benchmark detail after another summary is selected', async () => {
  const older = deferred();
  globalThis.fetch = vi.fn(async (url) => {
    if (url.includes('?limit=')) return response({ items: [
      { id: 'benchmark-a', summary: { trialCount: 1 } },
      { id: 'benchmark-b', summary: { trialCount: 2 } },
    ] });
    if (url.endsWith('/benchmark-a')) return older.promise;
    return response({ id: 'benchmark-b', summary: { trialCount: 2 } });
  });
  const user = userEvent.setup();
  render(<BenchmarksPage user={{ id: 'owner' }} />);
  await user.click(await screen.findByRole('button', { name: /benchmark-a/ }));
  await user.click(screen.getByRole('button', { name: /benchmark-b/ }));
  expect(await screen.findByText('Record benchmark-b')).toBeInTheDocument();
  await act(async () => older.resolve(response({ id: 'benchmark-a', summary: { trialCount: 1 } })));
  expect(screen.getByText('Record benchmark-b')).toBeInTheDocument();
  expect(screen.queryByText('Record benchmark-a')).not.toBeInTheDocument();
});

it('loads history when profiles arrive asynchronously and ignores an older profile response', async () => {
  const alpha = deferred();
  globalThis.fetch = vi.fn((url) => url.endsWith('/a') ? alpha.promise : Promise.resolve(response({
    inspections: [], imports: [{ id: 'beta-import', observation_count: 42, source_format: 'json', created_at: '2026-01-01' }],
  })));
  const user = userEvent.setup();
  const view = render(<HistoryPage profiles={[]} activeProfileId="" />);
  view.rerender(<HistoryPage profiles={profiles} activeProfileId="a" />);
  expect(await screen.findByRole('status')).toHaveTextContent('Loading profile history');
  await user.selectOptions(screen.getByLabelText('Select API Profile'), 'b');
  expect(await screen.findByText('42')).toBeInTheDocument();
  await act(async () => alpha.resolve(response({ inspections: [], imports: [] })));
  expect(screen.getByText('42')).toBeInTheDocument();
  view.rerender(<HistoryPage profiles={[profiles[0]]} activeProfileId="a" />);
  await waitFor(() => expect(screen.queryByText('42')).not.toBeInTheDocument());
});

it('discards a pending comparison when the selected pair changes', async () => {
  const pending = deferred();
  globalThis.fetch = vi.fn(() => pending.promise);
  const user = userEvent.setup();
  render(<ComparisonPage profiles={profiles} />);
  await user.click(screen.getByRole('button', { name: 'Compare APIs' }));
  await user.selectOptions(screen.getByLabelText('API Profile B'), 'a');
  await act(async () => pending.resolve(response({ profileA: { profile: { name: 'Stale Alpha' } }, profileB: { profile: { name: 'Stale Beta' } } })));
  expect(screen.queryByText('Stale Alpha')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Compare APIs' })).toBeDisabled();
});

it('reports clipboard failure without claiming the snippet was copied', async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('Permission denied'));
  globalThis.fetch = vi.fn(async () => response({
    leadingModel: 'fixed-window', recommendations: {}, clientCodeSnippet: 'const client = {};',
  }));
  render(<PolicyAdvisorPage profiles={profiles} activeProfileId="a" />);
  await user.click(await screen.findByRole('button', { name: 'Copy Code Snippet' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not copy the code snippet');
  expect(screen.queryByRole('button', { name: '✓ Copied' })).not.toBeInTheDocument();
});

it('still reaches the API when a CSRF cookie has malformed percent encoding', async () => {
  document.cookie = 'limitscope_csrf=%E0%A4%A; path=/';
  try {
    await expect(api.health()).resolves.toEqual({ status: 'ok' });
    expect(globalThis.fetch).toHaveBeenCalled();
  } finally {
    document.cookie = 'limitscope_csrf=; max-age=0; path=/';
  }
});

it('uses a newly generated simulation after analyzing an imported trace', async () => {
  globalThis.fetch = vi.fn(async (url) => {
    if (url.endsWith('/health')) return response({ status: 'ok' });
    if (url.endsWith('/ready')) return response({ status: 'ready' });
    if (url.endsWith('/auth/me')) return response({ authenticated: true, user: { id: 'owner', email: 'operator@example.test', emailVerified: true }, csrfToken: 'csrf-test' });
    if (url.endsWith('/api-profiles')) return response({ items: profiles });
    if (url.endsWith('/api-profiles/b')) return response({ ...profiles[1], imports: [
      { id: 'saved', observation_count: 3, source_format: 'csv', created_at: '2026-01-01' },
    ] });
    if (url.endsWith('/observation-imports/saved')) return response({ id: 'saved', profile_id: 'b', trace });
    if (url.endsWith('/simulations')) return response({ id: 'simulation', trace, configuration: { model: 'fixed-window', parameters: { limit: 3, windowMs: 1000 } } });
    return response({});
  });
  const user = userEvent.setup();
  render(<App initialPage="observations" />);
  await user.click(await screen.findByRole('button', { name: /API Beta/ }));
  await user.click(await screen.findByRole('button', { name: /3 observations · CSV/ }));
  expect(await screen.findByRole('button', { name: 'Imported observations' })).toBeInTheDocument();
  const navigation = screen.getByRole('navigation', { name: 'Main navigation' });
  await user.click(within(navigation).getByRole('button', { name: 'Client Policy Advisor' }));
  expect(screen.getByLabelText('Select API Profile')).toHaveValue('b');
  await user.click(within(navigation).getByRole('button', { name: 'Simulation' }));
  await user.click(screen.getByRole('button', { name: 'Generate trace' }));
  await user.click(await screen.findByRole('button', { name: 'Use in inference' }));
  expect(await screen.findByText('Latest simulation trace')).toBeInTheDocument();
  expect(screen.queryByText('Imported observations')).not.toBeInTheDocument();
});

it('confirms deletion by name on Overview and keeps the profile if cancelled or refused', async () => {
  const defaults = globalThis.fetch;
  const remove = vi.fn().mockResolvedValueOnce({
    ok: false, status: 403, json: async () => ({ error: { message: 'Deletion denied' } }),
  }).mockResolvedValueOnce(response({ success: true }));
  globalThis.fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/auth/me')) return response({ authenticated: true, user: { id: 'owner', email: 'owner@example.test' } });
    if (url.endsWith('/api-profiles')) return response({ items: profiles });
    if (options?.method === 'DELETE') return remove(url);
    return defaults(url, options);
  });
  const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
  const user = userEvent.setup();
  render(<App />);
  const button = await screen.findByRole('button', { name: 'Delete', description: 'API Alpha' });
  await user.click(button);
  expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/API Alpha[\s\S]*cannot be undone/));
  expect(remove).not.toHaveBeenCalled();
  await user.click(button);
  expect(await screen.findByText('Deletion denied')).toBeInTheDocument();
  await user.click(button);
  expect(await screen.findByText('API profile deleted successfully.')).toBeInTheDocument();
  expect(remove).toHaveBeenLastCalledWith('/api/v1/api-profiles/a');
  expect(screen.queryByText('API Alpha')).toBeNull();
  expect(screen.getByRole('button', { name: 'Delete', description: 'API Beta' })).toBeEnabled();
});

it('deleting a different profile preserves the selected profile and its draft', async () => {
  const user = userEvent.setup();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  globalThis.fetch = vi.fn(async (url, options) => {
    if (url.endsWith('/api-profiles')) return response({ items: profiles });
    if (options?.method === 'DELETE') return response({ success: true });
    return response(profiles[0]);
  });
  render(<ApiObservationsPage user={{ id: 'owner' }} />);
  await user.click(await screen.findByRole('button', { name: /API Alpha/ }));
  const draft = screen.getByLabelText(/Paste or edit/);
  await user.type(draft, 'timestamp,status');
  await user.click(screen.getByRole('button', { name: 'Delete', description: 'API Beta' }));
  await screen.findByText('API profile deleted successfully.');
  expect(screen.queryByText('API Beta')).toBeNull();
  expect(draft).toHaveValue('timestamp,status');
  expect(screen.getByText('For API Alpha')).toBeInTheDocument();
});
