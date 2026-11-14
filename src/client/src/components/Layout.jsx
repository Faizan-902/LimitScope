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

export function Layout({ page, onNavigate, connection, user, onShowAuth, onSignOut, children }) {
  const [group, title] = PAGE_META[page] ?? ['Workspace', 'Not Found'];
  const primaryItems = NAV_ITEMS.filter((i) => i.section === 'primary');
  const labItems = NAV_ITEMS.filter((i) => i.section === 'lab');

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">Skip to workspace</a>
      <aside className="sidebar">
        <div className="brand-lockup">
          <BrandLogo variant="dark" mode="full" />
        </div>
        <nav className="primary-nav" aria-label="Main navigation">
          <p className="nav-label">API Intelligence</p>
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

          <p className="nav-label nav-label-spaced">Simulation & Benchmarks</p>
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
        <div className="sidebar-footnote">
          <span className="simulation-glyph" aria-hidden="true">⌁</span>
          <p>Predefined models.<br />Observable evidence.</p>
        </div>
      </aside>

      <div className="app-main">
        <header className="topbar">
          <div className="breadcrumbs">
            <span className="crumb-context">{group}</span>
            <span aria-hidden="true">/</span>
            <strong>{title}</strong>
          </div>

          <div className="topbar-right">
            <div className={`connection-pill connection-${connection.state}`} role="status" aria-live="polite">
              <span className="connection-dot" />
              <span>{connection.state === 'checking' ? 'Checking API' : connection.state === 'online' ? 'API connected' : 'API unavailable'}</span>
              {connection.state === 'offline' && <button type="button" onClick={connection.retry}>Retry</button>}
            </div>

            {user ? (
              <div className="user-profile-badge">
                <button
                  type="button"
                  className="user-btn"
                  onClick={() => onNavigate('account')}
                  title="Account Settings"
                >
                  <span className="user-avatar-circle">{user.email[0].toUpperCase()}</span>
                  <span className="user-email-text">{user.email}</span>
                </button>
              </div>
            ) : page !== 'auth' ? (
              <button
                type="button"
                className="btn-signin-topbar"
                onClick={onShowAuth}
              >
                Sign In
              </button>
            ) : null}
          </div>
        </header>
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
