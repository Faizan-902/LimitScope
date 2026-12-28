import { useEffect, useRef, useState } from 'react';
import { BrandLogo } from './BrandLogo.jsx';

const PAGE_META = {
  overview: ['Workspace', 'Overview'],
  observations: ['Workspace', 'API observations'],
  inspect: ['Workspace', 'Inspect API'],
  inference: ['Analysis', 'Inference'],
  policy: ['Intelligence', 'Client Policy Advisor'],
  history: ['Telemetry', 'Observation History'],
  compare: ['Analysis', 'API Comparison'],
  simulation: ['Lab', 'Simulation'],
  experiments: ['Lab', 'Experiment selection'],
  benchmarks: ['Lab', 'Benchmarks'],
  account: ['Security', 'Account & Security'],
  auth: ['Authentication', 'Sign In / Sign Up'],
};

const NAV_ITEMS = ['overview', 'simulation', 'observations', 'inference', 'policy', 'history', 'compare', 'experiments', 'benchmarks', 'inspect', 'account']
  .map(id => ({ id, label: PAGE_META[id][1] }));

export function Layout({ page, onNavigate, connection, user, onShowAuth, children }) {
  const previousPage = useRef(page);
  useEffect(() => {
    if (previousPage.current === page) return;
    previousPage.current = page;
    document.getElementById('main-content')?.focus();
    document.documentElement.scrollTop = 0;
  }, [page]);
  const [group, title] = PAGE_META[page] ?? ['Workspace', 'Not Found'];
  const [expanded, setExpanded] = useState(false);
  const menuButton = useRef(null);

  return (
    <div className={`app-shell ${page === 'overview' ? 'is-overview' : ''}`}>
      <a className="skip-link" href="#main-content">Skip to workspace</a>
      <header className="instrument-header">
        <div className="instrument-masthead">
        <div className="brand-lockup">
          <BrandLogo variant="dark" mode="full" />
        </div>
        <div className="masthead-context"><span>Rate-limit analysis</span><span>Simulation workspace</span></div>
        <div className="signal-ruler" aria-hidden="true" />
        <div className="topbar-right">
          <div className={`connection-pill connection-${connection.state}`} role="status" aria-live="polite">
            <span className="connection-dot" />
            <span>{connection.state === 'checking' ? 'Checking API' : connection.state === 'online' ? 'API connected' : 'API unavailable'}</span>
            {connection.state === 'offline' && <button type="button" onClick={connection.retry}>Retry</button>}
          </div>
          {user ? <button type="button" className="user-btn" onClick={() => { setExpanded(false); onNavigate('account'); }} title="Account Settings"><span className="user-avatar-circle">{user.email[0].toUpperCase()}</span><span className="user-email-text">{user.email}</span></button>
            : page !== 'auth' ? <button type="button" className="btn-signin-topbar" onClick={() => { setExpanded(false); onShowAuth(); }}>Sign In <span aria-hidden="true">↗</span></button> : null}
        </div>
        </div>
        <button type="button" ref={menuButton} className="menu-toggle" aria-controls="workspace-nav" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <span>{expanded ? 'Close menu' : '☰  Menu'}</span><span>{title}</span>
        </button>
        <nav id="workspace-nav" className={expanded ? 'primary-nav expanded' : 'primary-nav'} aria-label="Main navigation"
          onKeyDown={event => {
            if (expanded && event.key === 'Escape') { setExpanded(false); menuButton.current.focus(); }
          }}>
          {NAV_ITEMS.map(item => (
            <button className={page === item.id ? 'nav-link is-active' : 'nav-link'} type="button" key={item.id}
              aria-current={page === item.id ? 'page' : undefined}
              onClick={() => { setExpanded(false); onNavigate(item.id); }}>
              {item.label}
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
          <span>LimitScope · API rate-limit intelligence, algorithm analysis &amp; client policy advisor.</span>
          <span>Inference scores describe fit within the supplied search space.</span>
        </footer>
      </div>
    </div>
  );
}
