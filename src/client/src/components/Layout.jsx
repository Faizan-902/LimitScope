import { ThemeToggle } from './ThemeToggle.jsx';
import { useEffect, useRef } from 'react';
import { BrandLogo } from './BrandLogo.jsx';

const NAV_ITEMS = [
  { id: 'overview', label: 'Overview', icon: '⌂', section: 'primary' },
  { id: 'observations', label: 'API observations', icon: '↧', section: 'primary' },
  { id: 'inspect', label: 'Inspect API', icon: '⌕', section: 'primary' },
  { id: 'inference', label: 'Inference', icon: '◰', section: 'primary' },
  { id: 'policy', label: 'Client Policy Advisor', icon: '⚡', section: 'primary' },
  { id: 'history', label: 'Observation History', icon: '◷', section: 'primary' },
  { id: 'compare', label: 'API Comparison', icon: '⇄', section: 'primary' },
  { id: 'simulation', label: 'Simulation', icon: '◉', section: 'lab' },
  { id: 'experiments', label: 'Experiment selection', icon: '⇶', section: 'lab' },
  { id: 'benchmarks', label: 'Benchmarks', icon: '▥', section: 'lab' },
  { id: 'account', label: 'Account & Security', icon: '⚙', section: 'lab' },
];

const PAGE_META = {
  overview: ['Workspace', 'Overview'],
  observations: ['Workspace', 'API observations'],
  inspect: ['Workspace', 'Inspect API'],
  inference: ['Analysis', 'Inference'],
  policy: ['Intelligence', 'Client Policy Advisor'],
  history: ['Telemetry', 'Observation History'],
  compare: ['Analysis', 'API Comparison'],
  simulation: ['Lab', 'Simulation Sandbox'],
  experiments: ['Lab', 'Experiment selection'],
  benchmarks: ['Lab', 'Benchmarks'],
  account: ['Security', 'Account Settings'],
  auth: ['Authentication', 'Sign In / Sign Up'],
};

export function Layout({ page, onNavigate, connection, user, onShowAuth, children }) {
  const previousPage = useRef(page);
  const nav = useRef(null);
  useEffect(() => {
    // A shortcut or browser history change can select a tab outside the visible strip.
    const strip = nav.current;
    const active = strip.querySelector('[aria-current="page"]');
    if (!active || strip.scrollWidth <= strip.clientWidth) return;
    const tab = active.getBoundingClientRect();
    const bounds = strip.getBoundingClientRect();
    if (tab.left < bounds.left || tab.right > bounds.right) {
      strip.scrollLeft += tab.left - bounds.left - (bounds.width - tab.width) / 2;
    }
  }, [page]);
  useEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    document.getElementById('main-content')?.focus({ preventScroll: true });
    document.documentElement.scrollTop = 0;
  }, [page]);
  const [group, title] = PAGE_META[page] ?? ['Workspace', 'Not Found'];
  const primaryItems = NAV_ITEMS.filter((i) => i.section === 'primary');
  const labItems = NAV_ITEMS.filter((i) => i.section === 'lab');

  return (
    <div className={`app-shell ${page === 'overview' ? 'is-overview' : ''}`}>
      <a className="skip-link" href="#main-content">Skip to workspace</a>
      <header className="instrument-header">
        <div className="instrument-masthead">
        <div className="brand-lockup">
          <BrandLogo variant="dark" mode="full" />
        </div>
        <div className="masthead-context"><span>API behavior observatory</span><span>Simulation-first / v0.1</span></div>
        <div className="signal-ruler" aria-hidden="true" />
        <div className="topbar-right">
          <div className={`connection-pill connection-${connection.state}`} role="status" aria-live="polite">
            <span className="connection-dot" />
            <span>{connection.state === 'checking' ? 'Checking API' : connection.state === 'online' ? 'API connected' : 'API unavailable'}</span>
            {connection.state === 'offline' && <button type="button" onClick={connection.retry}>Retry</button>}
          </div>
          <ThemeToggle />
          {user ? <button type="button" className="user-btn" onClick={() => onNavigate('account')} title="Account Settings"><span className="user-avatar-circle">{user.email[0].toUpperCase()}</span><span className="user-email-text">{user.email}</span></button>
            : page !== 'auth' ? <button type="button" className="btn-signin-topbar" onClick={onShowAuth}>Sign In <span aria-hidden="true">↗</span></button> : null}
        </div>
        </div>
        <nav ref={nav} className="primary-nav" aria-label="Main navigation">
          {primaryItems.map((item) => (
            <button
              className={`nav-link ${page === item.id ? 'is-active' : ''}`}
              type="button"
              key={item.id}
              aria-current={page === item.id ? 'page' : undefined}
              onClick={() => onNavigate(item.id)}
            >
              <span className="nav-icon" aria-hidden="true">{item.icon}</span>
              <span>{item.label}</span>
              {page === item.id && <span className="nav-active-mark" aria-hidden="true" />}
            </button>
          ))}

          <span className="nav-divider" aria-hidden="true" />
          {labItems.map((item) => (
            <button
              className={`nav-link ${page === item.id ? 'is-active' : ''}`}
              type="button"
              key={item.id}
              aria-current={page === item.id ? 'page' : undefined}
              onClick={() => onNavigate(item.id)}
            >
              <span className="nav-icon" aria-hidden="true">{item.icon}</span>
              <span>{item.label}</span>
              {page === item.id && <span className="nav-active-mark" aria-hidden="true" />}
            </button>
          ))}
        </nav>
      </header>

      <div className="app-main">
        <div className="topbar">
          <div className="breadcrumbs">
            <span className="crumb-context">{group}</span>
            <span aria-hidden="true">/</span>
            <strong>{title}</strong>
          </div>

          <span className="workspace-mode">Observable evidence / finite search</span>
        </div>
        <main id="main-content" className="workspace-content" tabIndex={-1}>
          {children}
        </main>
        <footer className="app-footer">
          <span>LimitScope · API Rate-Limit Intelligence & Client Policy Advisor</span>
          <span>Inference scores describe fit within the supplied search space.</span>
        </footer>
      </div>
    </div>
  );
}
