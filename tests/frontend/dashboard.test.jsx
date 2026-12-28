import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from '../../src/client/src/App.jsx';
import SimulationPage from '../../src/client/src/pages/SimulationPage.jsx';
import InferencePage from '../../src/client/src/pages/InferencePage.jsx';
import ExperimentsPage from '../../src/client/src/pages/ExperimentsPage.jsx';
import BenchmarksPage from '../../src/client/src/pages/BenchmarksPage.jsx';
import ApiObservationsPage from '../../src/client/src/pages/ApiObservationsPage.jsx';
import { BrandLogo } from '../../src/client/src/components/BrandLogo.jsx';
import { buildObservableTrace } from '../../src/client/src/data/models.js';
import { benchmarkPayload, experimentPayload, inferencePayload, trace } from './fixtures.js';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

function fetchFor(routes = {}) {
  return vi.fn(async (url, options = {}) => {
    const path = new URL(url, 'http://localhost').pathname;
    const method = options.method ?? 'GET';
    const key = `${method} ${path}`;
    if (routes[key]) return routes[key](options, url);
    if (routes[path]) return routes[path](options, url);
    if (path === '/api/v1/health') return jsonResponse({ status: 'ok' });
    if (path === '/api/v1/ready') return jsonResponse({ status: 'ready' });
    if (path === '/api/v1/auth/me') return jsonResponse({ authenticated: false, user: null });
    if (path === '/api/v1/benchmarks') return jsonResponse({ items: [], limit: 5 });
    return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404);
  });
}

beforeEach(() => {
  globalThis.fetch = fetchFor();
});

describe('LimitScope brand mark', () => {
  it('keeps one geometric mark across dark, light, full, and icon-only variants', () => {
    const { container, rerender } = render(<BrandLogo variant="dark" mode="full" />);
    expect(screen.getByText('LimitScope')).toBeInTheDocument();
    expect(screen.getByText('RATE LIMIT LAB')).toBeInTheDocument();
    expect(container.querySelector('.brand-logo-frame')).toBeInTheDocument();
    expect(container.querySelector('.brand-logo-flow')).toBeInTheDocument();
    expect(container.querySelector('.brand-logo-gate')).toBeInTheDocument();
    rerender(<BrandLogo variant="light" mode="full" />);
    expect(container.querySelector('.brand-logo-light')).toBeInTheDocument();
    rerender(<BrandLogo variant="dark" mode="icon" />);
    expect(screen.getByRole('img', { name: 'LimitScope' })).toBeInTheDocument();
    expect(screen.queryByText('RATE LIMIT LAB')).not.toBeInTheDocument();
  });
});

describe('LimitScope dashboard', () => {
  it('lets a guest explore a burst without submitting requests and go straight to imports', async () => {
    const user = userEvent.setup();
    render(<App />);
    const limit = screen.getByRole('slider', { name: /Requests allowed per second/ });
    expect(screen.getByText('4 accepted')).toBeInTheDocument();
    fireEvent.change(limit, { target: { value: '8' } });
    expect(screen.getByText('8 accepted')).toBeInTheDocument();
    expect(globalThis.fetch.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Import API logs' }));
    expect(await screen.findByText('Sign In Required to Register APIs')).toBeInTheDocument();
  });

  it('moves focus to the new workspace and labels sign-in with a top-level heading', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('API connected')).toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('button', { name: 'Simulation' }));
    expect(screen.getByRole('main')).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Sign In' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome back' })).toBeInTheDocument();
    expect(screen.getByRole('main')).toHaveFocus();
  });

  it('renders navigation and switches to model-specific simulation fields', async () => {
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText('API connected')).toBeInTheDocument();
    await user.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('button', { name: 'Simulation' }));
    expect(screen.getByLabelText('Window length (ms)')).toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('Limiter model'), 'token-bucket');
    expect(screen.getByLabelText('Bucket capacity')).toBeInTheDocument();
    expect(screen.queryByLabelText('Window length (ms)')).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  it('submits a simulation once while loading and renders the observable trace', async () => {
    let resolveRequest;
    const request = new Promise((resolve) => { resolveRequest = resolve; });
    const fetchMock = fetchFor({
      'GET /api/v1/auth/me': () => jsonResponse({ authenticated: true, user: { id: 'u1', email: 'operator@example.test', emailVerified: true }, csrfToken: 'csrf-test' }),
      'POST /api/v1/simulations': async () => {
        await request;
        return jsonResponse({ id: '1b5d4335-4252-48f4-9ad0-f4c5bf7206bd', createdAt: 'now', configuration: { model: 'fixed-window', parameters: { limit: 1, windowMs: 100 } }, trace });
      },
    });
    globalThis.fetch = fetchMock;
    const user = userEvent.setup();
    render(<App />);
    await screen.findAllByText('operator@example.test');
    await user.click(within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('button', { name: 'Simulation' }));
    const submit = screen.getByRole('button', { name: 'Generate trace' });
    await user.click(submit);
    expect(screen.getByRole('button', { name: 'Generating trace…' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Generating trace…' }));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/simulations'))).toHaveLength(1);
    resolveRequest();
    expect(await screen.findByText('request-000001')).toBeInTheDocument();
    expect(screen.getAllByText('Rejected')).not.toHaveLength(0);
    expect(screen.getByText('1b5d4335-4252-48f4-9ad0-f4c5bf7206bd')).toBeInTheDocument();
  });

  it('directs guest analysis actions to sign-in without calling private APIs', async () => {
    const user = userEvent.setup();
    const onShowAuth = vi.fn();
    const fetchMock = fetchFor();
    globalThis.fetch = fetchMock;
    const simulation = render(<SimulationPage user={null} onShowAuth={onShowAuth} onSimulationComplete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Sign in to generate trace' }));
    expect(onShowAuth).toHaveBeenCalledTimes(1);
    simulation.unmount();
    const inference = render(<InferencePage user={null} onShowAuth={onShowAuth} onInferenceComplete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Sign in to run inference' }));
    expect(onShowAuth).toHaveBeenCalledTimes(2);
    inference.unmount();
    render(<ExperimentsPage user={null} onShowAuth={onShowAuth} onExperimentComplete={vi.fn()} />);
    await user.click(screen.getByRole('button', { name: 'Sign in to select an experiment' }));
    expect(onShowAuth).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.some(([url]) => /\/api\/v1\/(simulations|inference|experiments)$/.test(String(url)))).toBe(false);
  });

  it('clears completed and pending workspace results on sign out', async () => {
    const user = userEvent.setup();
    let resolvePending;
    const pending = new Promise((resolve) => { resolvePending = resolve; });
    let calls = 0;
    globalThis.fetch = fetchFor({
      'GET /api/v1/auth/me': () => jsonResponse({ authenticated: true, user: { id: 'u1', email: 'owner@example.test', emailVerified: true }, csrfToken: 'csrf-test' }),
      'POST /api/v1/auth/signout': () => jsonResponse({ success: true }),
      'POST /api/v1/simulations': async () => {
        calls += 1;
        if (calls === 2) await pending;
        return jsonResponse({ id: 'private-run', createdAt: 'now', configuration: { model: 'fixed-window', parameters: { limit: 1, windowMs: 100 } }, trace });
      },
    });
    render(<App />);
    await screen.findAllByText('owner@example.test');
    const nav = screen.getByRole('navigation', { name: 'Main navigation' });
    await user.click(within(nav).getByRole('button', { name: 'Simulation' }));
    await user.click(screen.getByRole('button', { name: 'Generate trace' }));
    expect(await screen.findByText('private-run')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Generate trace' }));
    await user.click(screen.getByTitle('Account Settings'));
    await user.click(screen.getByRole('button', { name: 'Sign Out' }));
    expect(await screen.findByRole('button', { name: 'Sign In' })).toBeInTheDocument();
    await act(async () => { resolvePending(); await pending; });
    await user.click(within(nav).getByRole('button', { name: 'Simulation' }));
    expect(screen.queryByText('private-run')).not.toBeInTheDocument();
  });

  it('validates model parameters before sending a simulation request', async () => {
    const user = userEvent.setup();
    const fetchMock = fetchFor();
    globalThis.fetch = fetchMock;
    render(<SimulationPage user={{ id: 'u1' }} onSimulationComplete={vi.fn()} onUseTrace={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Request limit'), { target: { value: '0' } });
    await user.click(screen.getByRole('button', { name: 'Generate trace' }));
    expect(await screen.findByText('Request limit must be a valid positive whole number.')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/simulations'))).toBe(false);
  });

  it('normalizes pasted traces and removes ground-truth fields before inference submission', async () => {
    const user = userEvent.setup();
    let submitted;
    const fetchMock = fetchFor({
      'POST /api/v1/inference': async (options) => {
        submitted = JSON.parse(options.body);
        return jsonResponse(inferencePayload, 201);
      },
    });
    globalThis.fetch = fetchMock;
    const traceWithHiddenData = { ...trace, groundTruth: { model: 'fixed-window' }, metadata: { ...trace.metadata, hiddenModel: 'fixed-window' } };
    function InferenceHarness() {
      const [result, setResult] = useState(null);
      return <InferencePage user={{ id: 'u1' }} latestTrace={traceWithHiddenData} latestInference={result} onInferenceComplete={(value) => setResult(value)} />;
    }
    render(<InferenceHarness />);
    await user.click(screen.getByRole('button', { name: 'Paste trace JSON' }));
    fireEvent.change(screen.getByLabelText('Observable trace JSON'), { target: { value: JSON.stringify(traceWithHiddenData) } });
    await screen.findByText(/20 candidates × 3 observations/);
    await user.click(screen.getByRole('button', { name: 'Run inference' }));
    expect(await screen.findByText('Multiple models tie')).toBeInTheDocument();
    expect(screen.getByText('Multiple configurations tie')).toBeInTheDocument();
    expect(screen.getByText('1 identical prediction group')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Inference results' })).toHaveFocus();
    expect(screen.getByText('Best agreement by model')).toBeInTheDocument();
    expect(screen.getAllByRole('meter').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Best tie').length).toBe(3);
    expect(submitted.trace).toEqual(buildObservableTrace(traceWithHiddenData));
    expect(submitted.trace.groundTruth).toBeUndefined();
    expect(submitted.trace.metadata.hiddenModel).toBeUndefined();
    expect(submitted.trace.observations).toHaveLength(3);
  });

  it('only sends the saved ID on explicit explanation requests and clears stale text', async () => {
    const user = userEvent.setup();
    let body;
    globalThis.fetch = fetchFor({
      'POST /api/v1/inference/explain': async options => {
        body = JSON.parse(options.body);
        return jsonResponse({ explanation: 'Several configurations fit.' });
      },
    });
    const page = result => <InferencePage user={{ id: 'u1' }} latestTrace={trace} latestInference={result} />;
    const { rerender } = render(page(inferencePayload));
    expect(screen.queryByText('Explain with Groq')).toBeNull();
    rerender(page({ ...inferencePayload, aiAvailable: true }));
    expect(body).toBeUndefined();
    await user.click(screen.getByText('Explain with Groq'));
    expect(await screen.findByText('Several configurations fit.')).toBeInTheDocument();
    expect(body).toEqual({ id: inferencePayload.id });
    rerender(page({ ...inferencePayload, aiAvailable: true, id: 'new' }));
    expect(screen.queryByText('Several configurations fit.')).toBeNull();
  });

  it('shows backend validation messages in the inference workspace', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      'POST /api/v1/inference': async () => jsonResponse({ error: { code: 'INVALID_REQUEST', message: 'searchSpace exceeds the candidate limit' } }, 422),
    });
    render(<InferencePage user={{ id: 'u1' }} latestTrace={trace} latestTraceLabel="Imported observations" onInferenceComplete={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Imported observations' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Run inference' }));
    expect(await screen.findByText('searchSpace exceeds the candidate limit')).toBeInTheDocument();
  });

  it('renders the recommended experiment schedule and grouped predictions', async () => {
    const user = userEvent.setup();
    let submitted;
    globalThis.fetch = fetchFor({
      'POST /api/v1/experiments': async (options) => {
        submitted = JSON.parse(options.body);
        return jsonResponse(experimentPayload, 201);
      },
    });
    function ExperimentHarness() {
      const [result, setResult] = useState(null);
      return <ExperimentsPage user={{ id: 'u1' }} latestTrace={trace} latestInference={inferencePayload} latestInferenceTrace={trace} latestExperiment={result} onExperimentComplete={setResult} />;
    }
    render(<ExperimentHarness />);
    await user.click(screen.getByRole('button', { name: 'Select an experiment' }));
    expect(await screen.findByText('Boundary schedule recommended')).toBeInTheDocument();
    expect(screen.getByText('99')).toBeInTheDocument();
    expect(screen.getByText('Group 1')).toBeInTheDocument();
    expect(screen.getByText('Group 2')).toBeInTheDocument();
    expect(submitted.inferenceResult.ranking).toHaveLength(3);
    expect(submitted.trace.groundTruth).toBeUndefined();
  });

  it('shows a clear empty benchmark history and measured metrics after a fixed run', async () => {
    const user = userEvent.setup();
    globalThis.fetch = fetchFor({
      'POST /api/v1/benchmarks': async () => jsonResponse(benchmarkPayload, 201),
    });
    render(<BenchmarksPage user={{ id: 'u1' }} onBenchmarkComplete={vi.fn()} />);
    expect(await screen.findByText('No benchmark history')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Run fixed benchmark' }));
    expect(await screen.findAllByText('100.0%')).not.toHaveLength(0);
    expect(screen.getByText('fixed-window-clean')).toBeInTheDocument();
    expect(screen.getByText(/do not establish accuracy on every possible limiter/i)).toBeInTheDocument();
  });

  it('guides guests to sign in without requesting private benchmark history', async () => {
    const user = userEvent.setup();
    const onShowAuth = vi.fn();
    const fetchMock = fetchFor();
    globalThis.fetch = fetchMock;
    render(<BenchmarksPage user={null} onShowAuth={onShowAuth} onBenchmarkComplete={vi.fn()} />);
    expect(await screen.findByText('Sign in to view saved summaries')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Sign in to run benchmark' }));
    expect(onShowAuth).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not show an authentication failure for guest overview benchmark history', async () => {
    const fetchMock = fetchFor();
    globalThis.fetch = fetchMock;
    render(<App />);
    expect(await screen.findByText('Sign in to view your saved benchmark summaries.')).toBeInTheDocument();
    expect(screen.queryByText('Could not load benchmark history')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/v1/benchmarks'))).toBe(false);
  });

  it('reports unavailable API responses in the overview', async () => {
    globalThis.fetch = vi.fn(async () => { throw new Error('offline'); });
    render(<App />);
    expect(await screen.findByText('API unavailable')).toBeInTheDocument();
    expect(screen.getByText('Backend connection failed')).toBeInTheDocument();
  });

  it('shows a hosted-safe service message when the proxy returns a gateway error', async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      json: async () => { throw new SyntaxError('Unexpected token'); },
    }));
    render(<App />);
    expect(await screen.findAllByText(/service is temporarily unavailable/i)).toHaveLength(1);
    expect(screen.getByText('Sign in to view your saved benchmark summaries.')).toBeInTheDocument();
    expect(screen.queryByText(/127\.0\.0\.1|local backend|npm start/i)).not.toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Main navigation' })).toBeInTheDocument();
  });

  it('registers a profile, previews and imports CSV, then hands the real trace to analysis', async () => {
    const user = userEvent.setup();
    const profile = { id: '1b5d4335-4252-48f4-9ad0-f4c5bf7206bd', name: 'Authorized API', created_at: 'now' };
    const preview = { trace, records: [{ requestId: 'r1', timestampMs: 0, status: 200, accepted: true, headers: {} }] };
    const onAnalyze = vi.fn();
    let listed = false;
    globalThis.fetch = fetchFor({
      'GET /api/v1/api-profiles': async () => jsonResponse({ items: listed ? [profile] : [] }),
      'POST /api/v1/api-profiles': async () => { listed = true; return jsonResponse(profile, 201); },
      [`POST /api/v1/api-profiles/${profile.id}/import-preview`]: async () => jsonResponse(preview),
      [`POST /api/v1/api-profiles/${profile.id}/imports`]: async () => jsonResponse({ ...preview, id: 'import-1', observation_count: 1 }, 201),
    });
    render(<ApiObservationsPage user={{ id: 'u1' }} onAnalyze={onAnalyze} />);
    await user.type(screen.getByLabelText('API name'), 'Authorized API');
    await user.click(screen.getByRole('button', { name: 'Register API' }));
    await user.click(await screen.findByRole('button', { name: /Authorized API/ }));
    const file = new File(['timestamp,status,authorization\n2026-01-01T00:00:00Z,200,secret'], 'observations.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: async () => 'timestamp,status,authorization\n2026-01-01T00:00:00Z,200,secret' });
    await user.upload(screen.getByLabelText(/CSV or JSON file/), file);
    await user.click(screen.getByRole('button', { name: 'Preview and validate' }));
    expect(await screen.findByText('Validated preview')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm import and analyze trace' }));
    expect(onAnalyze).toHaveBeenCalledWith(trace, { importId: 'import-1', profileId: profile.id });
  });

  it('previews pasted JSON as a report and discards it on edits', async () => {
    const user = userEvent.setup();
    const profile = { id: 'profile1', name: 'Authorized source', created_at: 'now' };
    let submitted;
    globalThis.fetch = fetchFor({
      'GET /api/v1/api-profiles': async () => jsonResponse({ items: [profile] }),
      'GET /api/v1/api-profiles/profile1': async () => jsonResponse(profile),
      'POST /api/v1/api-profiles/profile1/import-preview': async options => {
        submitted = JSON.parse(options.body);
        return jsonResponse({ records: [200, 429].map(status => ({ timestampMs: 0, status, accepted: status === 200, headers: {} })) });
      },
    });
    render(<ApiObservationsPage user={{ id: 'u1' }} />);
    await user.click(await screen.findByRole('button', { name: /Authorized source/ }));
    const input = screen.getByLabelText(/Paste or edit/);
    const content = '[{"timestamp":0,"status":200},{"timestamp":0,"status":429}]';
    fireEvent.change(input, { target: { value: content } });
    await user.click(screen.getByText('Preview and validate'));
    expect(await screen.findByText(/1 accepted · 1 rejected/)).toBeInTheDocument();
    expect(submitted).toMatchObject({ format: 'json', content });
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByText('Request outcomes over time')).toBeNull();
  });

  it('rejects an oversized file before reading its contents', async () => {
    const user = userEvent.setup();
    const profile = { id: '1b5d4335-4252-48f4-9ad0-f4c5bf7206bd', name: 'Authorized API', created_at: 'now' };
    globalThis.fetch = fetchFor({
      'GET /api/v1/api-profiles': async () => jsonResponse({ items: [profile] }),
      [`GET /api/v1/api-profiles/${profile.id}`]: async () => jsonResponse({ ...profile, imports: [] }),
    });
    render(<ApiObservationsPage user={{ id: 'u1' }} onAnalyze={vi.fn()} />);
    await user.click(await screen.findByRole('button', { name: /Authorized API/ }));
    const file = new File(['x'.repeat(256 * 1024 + 1)], 'oversized.csv', { type: 'text/csv' });
    const readText = vi.fn(async () => 'should not be read');
    Object.defineProperty(file, 'text', { value: readText });
    await user.upload(screen.getByLabelText(/CSV or JSON file/), file);
    expect(await screen.findByText(/Choose a smaller CSV or JSON file/)).toBeInTheDocument();
    expect(readText).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Preview and validate' })).toBeDisabled();
  });
});
