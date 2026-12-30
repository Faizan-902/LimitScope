import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, SESSION_EXPIRED_EVENT } from './api/client.js';
import { Layout } from './components/Layout.jsx';
import OverviewPage from './pages/OverviewPage.jsx';
import SimulationPage from './pages/SimulationPage.jsx';
import InferencePage from './pages/InferencePage.jsx';
import ExperimentsPage from './pages/ExperimentsPage.jsx';
import BenchmarksPage from './pages/BenchmarksPage.jsx';
import ApiObservationsPage from './pages/ApiObservationsPage.jsx';
import InspectPage from './pages/InspectPage.jsx';
import PolicyAdvisorPage from './pages/PolicyAdvisorPage.jsx';
import ComparisonPage from './pages/ComparisonPage.jsx';
import HistoryPage from './pages/HistoryPage.jsx';
import AccountPage from './pages/AccountPage.jsx';
import AuthPage from './pages/AuthPage.jsx';

const VALID_PAGES = new Set([
  'overview',
  'observations',
  'inspect',
  'inference',
  'policy',
  'history',
  'compare',
  'simulation',
  'experiments',
  'benchmarks',
  'account',
  'auth',
]);

function getInitialPage(initialPage) {
  if (typeof window !== 'undefined') {
    const qPage = new URLSearchParams(window.location.search).get('page');
    if (qPage !== null) return qPage;
    const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
    if (path) return path;
  }
  return initialPage;
}

export default function App({ initialPage = 'overview' }) {
  const [page, setPage] = useState(() => getInitialPage(initialPage));

  const navigate = useCallback((newPage) => {
    const targetPage = typeof newPage === 'string' ? newPage : 'overview';
    setPage(targetPage);
    if (typeof window !== 'undefined' && window.history?.pushState) {
      try {
        const url = new URL(window.location.href);
        url.pathname = '/';
        if (targetPage === 'overview') {
          url.searchParams.delete('page');
        } else {
          url.searchParams.set('page', targetPage);
        }
        window.history.pushState({ page: targetPage }, '', url.toString());
      } catch {
        // ignore navigation history errors in restricted environments
      }
    }
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPop = () => setPage(getInitialPage('overview'));
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const [user, setUser] = useState(null);
  const [profiles, setProfiles] = useState([]);
  const [activeProfileId, setActiveProfileId] = useState('');
  const [connection, setConnection] = useState({ state: 'checking', message: '', ready: false });
  const [latestSimulation, setLatestSimulation] = useState(null);
  const [latestInference, setLatestInference] = useState(null);
  const [latestInferenceTrace, setLatestInferenceTrace] = useState(null);
  const [latestSearchSpace, setLatestSearchSpace] = useState(null);
  const [latestExperiment, setLatestExperiment] = useState(null);
  const [latestBenchmark, setLatestBenchmark] = useState(null);
  const [importedTrace, setImportedTrace] = useState(null);
  const [importedTraceSource, setImportedTraceSource] = useState(null);
  const [inferenceTraceSource, setInferenceTraceSource] = useState(null);
  const evidence = useRef({});
  const [authError, setAuthError] = useState('');
  const [verificationPending, setVerificationPending] = useState(false);
  const authGeneration = useRef(0);
  const profileLoadVersion = useRef(0);
  const renderGeneration = authGeneration.current;

  useLayoutEffect(() => {
    evidence.current = { imported: importedTraceSource, inference: inferenceTraceSource, inferenceId: latestInference?.id };
  }, [importedTraceSource, inferenceTraceSource, latestInference?.id]);

  const clearWorkspace = useCallback(() => {
    setProfiles([]); setActiveProfileId(''); setLatestSimulation(null); setLatestInference(null);
    setLatestInferenceTrace(null); setLatestSearchSpace(null); setLatestExperiment(null); setLatestBenchmark(null);
    setImportedTrace(null); setImportedTraceSource(null); setInferenceTraceSource(null);
  }, []);

  const activeTraceLabel = importedTrace ? 'Imported observations' : 'Latest simulation trace';

  useEffect(() => {
    if (!user?.id) return;
    const expireSession = () => {
      authGeneration.current += 1;
      clearWorkspace();
      setUser(null);
      setVerificationPending(false);
      setAuthError('Your session expired. Sign in to use your saved workspace.');
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, expireSession);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, expireSession);
  }, [clearWorkspace, user?.id]);

  const checkConnection = useCallback(async () => {
    setConnection((prev) => ({ ...prev, state: 'checking', message: '' }));
    try {
      await api.health();
      let ready = false;
      try {
        const readyRes = await api.ready();
        ready = readyRes?.status === 'ready';
      } catch {
        ready = false;
      }
      setConnection({ state: 'online', message: '', ready });
    } catch (error) {
      setConnection({ state: 'offline', message: error.message, ready: false });
    }
  }, []);

  const loadCurrentUser = useCallback(async (expectedUserId = null) => {
    const generation = authGeneration.current;
    try {
      const res = await api.me();
      if (generation !== authGeneration.current) return;
      const currentUser = res?.user ?? null;
      if (expectedUserId && currentUser?.id !== expectedUserId) {
        authGeneration.current += 1;
        clearWorkspace();
      }
      setUser(currentUser);
      if (!currentUser || currentUser.emailVerified || (expectedUserId && currentUser.id !== expectedUserId)) {
        setVerificationPending(false);
      }
    } catch {
      // A transient status request failure does not invalidate an existing session.
    }
  }, [clearWorkspace]);

  const loadProfiles = useCallback(async () => {
    const generation = authGeneration.current;
    const version = ++profileLoadVersion.current;
    try {
      const res = await api.listApiProfiles();
      if (generation !== authGeneration.current || version !== profileLoadVersion.current) return;
      const items = Array.isArray(res?.items) ? res.items : [];
      setProfiles(items);
      setActiveProfileId((current) => {
        if (current && items.some((p) => p.id === current)) return current;
        return items[0]?.id ?? '';
      });
    } catch {
      if (generation !== authGeneration.current || version !== profileLoadVersion.current) return;
      setProfiles([]);
      setActiveProfileId('');
    }
  }, []);

  useEffect(() => {
    checkConnection();
    loadCurrentUser();
  }, [checkConnection, loadCurrentUser]);

  useEffect(() => {
    if (user?.id) loadProfiles();
  }, [loadProfiles, user?.id]);

  const [returnPage, setReturnPage] = useState(null);

  const showAuth = useCallback((returnTo) => {
    setReturnPage(returnTo || page);
    navigate('auth');
  }, [page, navigate]);

  const handleSignOut = useCallback(async () => {
    const generation = authGeneration.current;
    let revocationUnconfirmed = false;
    setAuthError('');
    try {
      await api.signout();
    } catch (error) {
      if (generation !== authGeneration.current) return;
      // The server can clear browser cookies before database revocation fails.
      const status = await api.me().catch(() => null);
      if (generation !== authGeneration.current) return;
      if (status?.authenticated !== false) {
        setAuthError(`Could not sign out: ${error.message}`);
        return;
      }
      revocationUnconfirmed = true;
    }
    if (generation !== authGeneration.current) return;
    authGeneration.current += 1;
    clearWorkspace();
    setUser(null);
    setVerificationPending(false);
    if (revocationUnconfirmed) {
      setAuthError('Signed out in this browser. Server session revocation could not be confirmed.');
    }
    navigate('overview');
  }, [clearWorkspace, navigate]);

  const handleAuthSuccess = useCallback((newUser, { verificationPending = false } = {}) => {
    authGeneration.current += 1;
    clearWorkspace();
    setAuthError('');
    setUser(newUser);
    setVerificationPending(verificationPending);
    const destination = returnPage && VALID_PAGES.has(returnPage) && returnPage !== 'auth' ? returnPage : 'overview';
    setReturnPage(null);
    navigate(destination);
  }, [clearWorkspace, navigate, returnPage]);

  const handleInferenceComplete = useCallback((result, trace, searchSpace, source) => {
    if (renderGeneration !== authGeneration.current) return;
    setLatestInference(result);
    setLatestInferenceTrace(trace);
    setLatestSearchSpace(searchSpace);
    setInferenceTraceSource(source);
    setLatestExperiment(null);
    navigate('inference');
  }, [navigate, renderGeneration]);

  const handleSimulationComplete = useCallback((result) => {
    if (renderGeneration !== authGeneration.current) return;
    setLatestSimulation(result);
    setImportedTrace(null);
    setImportedTraceSource(null);
    setLatestInference(null);
    setLatestInferenceTrace(null);
    setLatestSearchSpace(null);
    setLatestExperiment(null);
    setInferenceTraceSource(null);
    navigate('simulation');
    setConnection((prev) => ({ ...prev, state: 'online', message: '' }));
  }, [navigate, renderGeneration]);

  const handleExperimentComplete = useCallback((result) => {
    if (renderGeneration !== authGeneration.current) return;
    setLatestExperiment(result);
    navigate('experiments');
  }, [navigate, renderGeneration]);

  const handleBenchmarkComplete = useCallback((result) => {
    if (renderGeneration !== authGeneration.current) return;
    setLatestBenchmark(result);
    navigate('benchmarks');
  }, [navigate, renderGeneration]);

  const handleImportedTrace = useCallback((trace, source) => {
    if (renderGeneration !== authGeneration.current) return;
    setImportedTrace(trace);
    setImportedTraceSource(source ?? null);
    if (source?.profileId) setActiveProfileId(source.profileId);
    setLatestInference(null);
    setLatestInferenceTrace(null);
    setLatestSearchSpace(null);
    setLatestExperiment(null);
    setInferenceTraceSource(null);
    navigate('inference');
  }, [navigate, renderGeneration]);

  function clearRemovedEvidence(field, id) {
    if (evidence.current.imported?.[field] === id) {
      setImportedTrace(null);
      setImportedTraceSource(null);
    }
    if (evidence.current.inference?.[field] === id) clearInference();
  }

  function clearInference() {
    setLatestInference(null);
    setLatestInferenceTrace(null);
    setLatestSearchSpace(null);
    setLatestExperiment(null);
    setInferenceTraceSource(null);
  }

  function handleProfileDeleted(id) {
    if (renderGeneration !== authGeneration.current) return;
    profileLoadVersion.current += 1;
    setProfiles((current) => current.filter((item) => item.id !== id));
    setActiveProfileId((current) => current === id ? '' : current);
    clearRemovedEvidence('profileId', id);
  }

  let view;
  if (page === 'simulation') {
    view = (
      <SimulationPage
        user={user}
        onShowAuth={() => showAuth('simulation')}
        latestSimulation={latestSimulation}
        onSimulationComplete={handleSimulationComplete}
        onUseTrace={() => navigate('inference')}
        onDelete={(id) => {
          if (renderGeneration === authGeneration.current) setLatestSimulation((current) => current?.id === id ? null : current);
        }}
      />
    );
  } else if (page === 'inference') {
    view = (
      <InferencePage
        user={user}
        onShowAuth={() => showAuth('inference')}
        latestTrace={importedTrace ?? latestSimulation?.trace ?? null}
        latestTraceLabel={activeTraceLabel}
        latestTraceSource={importedTrace ? importedTraceSource : null}
        latestInference={latestInference}
        onInferenceComplete={handleInferenceComplete}
        onNavigateToPolicy={() => navigate('policy')}
        onDelete={(id) => {
          if (renderGeneration === authGeneration.current && evidence.current.inferenceId === id) clearInference();
        }}
      />
    );
  } else if (page === 'experiments') {
    view = (
      <ExperimentsPage
        user={user}
        onShowAuth={() => showAuth('experiments')}
        latestTrace={importedTrace ?? latestSimulation?.trace ?? null}
        latestTraceLabel={activeTraceLabel}
        latestInference={latestInference}
        latestInferenceTrace={latestInferenceTrace}
        latestSearchSpace={latestSearchSpace}
        latestExperiment={latestExperiment}
        onExperimentComplete={handleExperimentComplete}
        onDelete={(id) => {
          if (renderGeneration === authGeneration.current) setLatestExperiment((current) => current?.id === id ? null : current);
        }}
      />
    );
  } else if (page === 'benchmarks') {
    view = (
      <BenchmarksPage
        user={user}
        onShowAuth={() => showAuth('benchmarks')}
        latestBenchmark={latestBenchmark}
        onBenchmarkComplete={handleBenchmarkComplete}
        onDelete={(id) => {
          if (renderGeneration === authGeneration.current) setLatestBenchmark((current) => current?.id === id ? null : current);
        }}
      />
    );
  } else if (page === 'observations') {
    view = (
      <ApiObservationsPage
        key={user?.id ?? 'guest'}
        user={user}
        onShowAuth={() => showAuth('observations')}
        onNavigate={navigate}
        onAnalyze={handleImportedTrace}
        onProfileCreated={() => {
          if (renderGeneration === authGeneration.current) loadProfiles();
        }}
        onProfileDeleted={handleProfileDeleted}
        onImportDeleted={(id) => {
          if (renderGeneration === authGeneration.current) clearRemovedEvidence('importId', id);
        }}
      />
    );
  } else if (page === 'inspect') {
    view = (
      <InspectPage
        user={user}
        profiles={profiles}
        activeProfileId={activeProfileId}
        onSelectProfile={setActiveProfileId}
        onAnalyzeTrace={handleImportedTrace}
        onNavigate={navigate}
        onShowAuth={() => showAuth('inspect')}
      />
    );
  } else if (page === 'policy') {
    view = (
      <PolicyAdvisorPage
        key={user?.id ?? 'guest'}
        profiles={profiles}
        activeProfileId={activeProfileId}
        latestInference={latestInference}
        inferenceTraceSource={inferenceTraceSource}
        onNavigate={navigate}
      />
    );
  } else if (page === 'history') {
    view = (
      <HistoryPage
        profiles={profiles}
        activeProfileId={activeProfileId}
        onNavigate={navigate}
      />
    );
  } else if (page === 'compare') {
    view = (
      <ComparisonPage
        profiles={profiles}
        onNavigate={navigate}
      />
    );
  } else if (page === 'account') {
    view = (
      <AccountPage
        user={user}
        onSignOut={handleSignOut}
        onShowAuth={() => showAuth('account')}
      />
    );
  } else if (page === 'auth') {
    view = (
      <div className="auth-view-container">
        <AuthPage
          onAuthSuccess={handleAuthSuccess}
          onEmailVerified={user ? () => loadCurrentUser(user.id) : undefined}
          onCancel={() => navigate('overview')}
        />
      </div>
    );
  } else if (!VALID_PAGES.has(page)) {
    view = (
      <div className="workspace-view">
        <div className="panel empty-state" role="alert">
          <span className="empty-mark" aria-hidden="true">—</span>
          <h3>Workspace Not Found</h3>
          <p>The workspace <code>{page}</code> is not a valid route.</p>
          <div style={{ marginTop: '16px' }}>
            <button type="button" className="btn-primary" onClick={() => navigate('overview')}>
              Return to Overview →
            </button>
          </div>
        </div>
      </div>
    );
  } else {
    view = (
      <OverviewPage
        onProfileDeleted={handleProfileDeleted}
        onNavigate={navigate}
        connection={connection}
        user={user}
        profiles={profiles}
        latestSimulation={latestSimulation}
        latestInference={latestInference}
        onSelectProfile={setActiveProfileId}
      />
    );
  }

  return (
    <Layout
      page={page}
      onNavigate={navigate}
      connection={{ ...connection, retry: checkConnection }}
      user={user}
      onShowAuth={() => showAuth(page)}
    >
      {authError && <div className="notice notice-error" role="alert">{authError}</div>}
      {verificationPending && user && !user.emailVerified && (
        <div className="notice notice-info" role="status">Check your email for a verification link.</div>
      )}
      <Fragment key={`${user?.id ?? 'guest'}:${renderGeneration}`}>{view}</Fragment>
    </Layout>
  );
}
