import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, expect, it, vi } from 'vitest';
import App from '../../src/client/src/App.jsx';
import HistoryPage from '../../src/client/src/pages/HistoryPage.jsx';
import ComparisonPage from '../../src/client/src/pages/ComparisonPage.jsx';
import PolicyAdvisorPage from '../../src/client/src/pages/PolicyAdvisorPage.jsx';
import { api } from '../../src/client/src/api/client.js';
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
    if (url.endsWith('/auth/me')) return response({ user: null });
    return response({ items: [] });
  });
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
    if (url.endsWith('/auth/me')) return response({ user: { id: 'owner', email: 'operator@example.test' } });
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
