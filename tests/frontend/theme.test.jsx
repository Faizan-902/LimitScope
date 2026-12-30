import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { ThemeToggle } from '../../src/client/src/components/ThemeToggle.jsx';

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.removeItem('limitscope.theme');
  delete document.documentElement.dataset.theme;
});

it('starts dark, remembers light mode and lets keyboard users switch back', async () => {
  const user = userEvent.setup();
  const view = render(<ThemeToggle />);
  expect(document.documentElement.dataset.theme).toBe('dark');
  await user.click(screen.getByRole('button', { name: 'Switch to light mode' }));
  expect(window.localStorage.getItem('limitscope.theme')).toBe('light');
  view.unmount();
  render(<ThemeToggle />);
  expect(document.documentElement.dataset.theme).toBe('light');
  screen.getByRole('button', { name: 'Switch to dark mode' }).focus();
  await user.keyboard('{Enter}');
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(window.localStorage.getItem('limitscope.theme')).toBe('dark');
});

it('keeps the toggle usable when the browser blocks storage', async () => {
  const blocked = () => { throw new Error('Storage blocked'); };
  vi.stubGlobal('localStorage', { getItem: blocked, setItem: blocked });
  render(<ThemeToggle />);
  await userEvent.click(screen.getByRole('button', { name: 'Switch to light mode' }));
  expect(document.documentElement.dataset.theme).toBe('light');
});
