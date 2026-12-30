import { useLayoutEffect, useState } from 'react';

const key = 'limitscope.theme';

function readTheme() {
  try {
    return localStorage.getItem(key) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

export function ThemeToggle() {
  const [theme, setTheme] = useState(readTheme);
  const light = theme === 'light';
  const label = light ? 'Switch to dark mode' : 'Switch to light mode';

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', light ? '#f8f8f5' : '#08090a');
  }, [theme, light]);

  function toggle() {
    const next = light ? 'dark' : 'light';
    setTheme(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      // The current tab can still switch themes when storage is blocked.
    }
  }

  return (
    <button type="button" className="theme-toggle" title={label} aria-label={label} onClick={toggle}>
      <svg width="19" height="19" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden="true">
        {light ? <path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z" /> : <>
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5" />
        </>}
      </svg>
    </button>
  );
}
