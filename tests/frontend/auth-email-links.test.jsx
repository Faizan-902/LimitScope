import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AuthPage from '../../src/client/src/pages/AuthPage.jsx';

function jsonResponse(payload, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => payload };
}

beforeEach(() => {
  globalThis.fetch = vi.fn(async (url) => {
    const path = new URL(url, 'http://localhost').pathname;
    if (path === '/api/v1/auth/google/status') return jsonResponse({ configured: false });
    return jsonResponse({ error: { code: 'NOT_FOUND', message: 'Route not found' } }, 404);
  });
});

afterEach(() => {
  window.history.replaceState({}, '', '/');
});

describe('Authentication email links', () => {
  it('opens verification directly with the token from the email link', async () => {
    window.history.replaceState({}, '', '/?page=auth&mode=verify&token=verify-token-123');
    render(<AuthPage />);

    expect(await screen.findByRole('heading', { name: 'Verify your email' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Security token/i)).toHaveValue('verify-token-123');
    expect(window.location.search).toBe('?page=auth');
    expect(screen.getByRole('button', { name: 'Verify Email' })).toBeInTheDocument();
  });

  it('opens password reset directly with the token from the email link', async () => {
    window.history.replaceState({}, '', '/?page=auth&mode=reset&token=reset-token-456');
    render(<AuthPage />);

    expect(await screen.findByRole('heading', { name: 'Set a new password' })).toBeInTheDocument();
    expect(screen.getByLabelText(/Security token/i)).toHaveValue('reset-token-456');
    expect(window.location.search).toBe('?page=auth');
    expect(screen.getByRole('button', { name: 'Update Password' })).toBeInTheDocument();
    expect(screen.getByLabelText('Password')).toHaveAttribute('autocomplete', 'new-password');
    expect(screen.getByLabelText('Password')).toHaveAttribute('maxlength', '128');
  });
});
