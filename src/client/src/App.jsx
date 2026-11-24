import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from './api/client.js';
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
    if (VALID_PAGES.has(qPage)) return qPage;
    if (window.location?.pathname) {
      const path = window.location.pathname.replace(/^\/+|\/+$/g, '');
      if (VALID_PAGES.has(path)) return path;
    }
  }
  return initialPage;
}

export default function App({ initialPage = 'overview' }) {
  const [page, setPage] = useState(() => getInitialPage(initialPage));

  const navigate = useCallback((newPage) => {
    const targetPage = VALID_PAGES.has(newPage) ? newPage : 'overview';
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
    const onPop = (e) => {
      const statePage = e.state?.page;
      if (statePage && VALID_PAGES.has(statePage)) {
        setPage(statePage);
      } else {
        setPage(getInitialPage('overview'));
      }
    };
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
  const [authError, setAuthError] = useState('');
  const authGeneration = useRef(0);
  const renderGeneration = authGeneration.current;

  const clearWorkspace = useCallback(() => {
    setProfiles([]); setActiveProfileId(''); setLatestSimulation(null); setLatestInference(null);
    setLatestInferenceTrace(null); setLatestSearchSpace(null); setLatestExperiment(null); setLatestBenchmark(null);
    setImportedTrace(null); setImportedTraceSource(null); setInferenceTraceSource(null);
  }, []);

  const activeTraceLabel = importedTrace ? 'Imported observations' : 'Latest simulation trace';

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

  const loadCurrentUser = useCallback(async () => {
    const generation = authGeneration.current;
    try {
      const res = await api.me();
      if (generation !== authGeneration.current) return;
      if (res?.user) {
        setUser(res.user);
      } else {
        setUser(null);
      }
    } catch {
      if (generation !== authGeneration.current) return;
      setUser(null);
    }
  }, []);

  const loadProfiles = useCallback(async () => {
    const generation = authGeneration.current;
    try {
      const res = await api.listApiProfiles();
      if (generation !== authGeneration.current) return;
      const items = Array.isArray(res?.items) ? res.items : [];
      setProfiles(items);
      setActiveProfileId((current) => {
        if (current && items.some((p) => p.id === current)) return current;
        return items[0]?.id ?? '';
      });
    } catch {
      if (generation !== authGeneration.current) return;
      setProfiles([]);
      setActiveProfileId('');
    }
  }, []);

  useEffect(() => {
    checkConnection();
    loadCurrentUser();
    loadProfiles();
  }, [checkConnection, loadCurrentUser, loadProfiles]);

  const [returnPage, setReturnPage] = useState(null);

  const showAuth = useCallback((returnTo) => {
    setReturnPage(returnTo || page);
    navigate('auth');
  }, [page, navigate]);

  const handleSignOut = useCallback(async () => {
    const generation = authGeneration.current;
    setAuthError('');
    try {
      await api.signout();
    } catch (error) {
      if (generation === authGeneration.current) setAuthError(`Could not sign out: ${error.message}`);
      return;
    }
    if (generation !== authGeneration.current) return;
    authGeneration.current += 1;
    clearWorkspace();
    setUser(null);
    navigate('overview');
  }, [clearWorkspace, navigate]);

  const handleAuthSuccess = useCallback(async (newUser) => {
    authGeneration.current += 1;
    const generation = authGeneration.current;
    clearWorkspace();
    setAuthError('');
    setUser(newUser);
    await loadProfiles();
    if (generation !== authGeneration.current) return;
    const destination = returnPage && VALID_PAGES.has(returnPage) && returnPage !== 'auth' ? returnPage : 'overview';
    setReturnPage(null);
    navigate(destination);
  }, [clearWorkspace, loadProfiles, navigate, returnPage]);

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

  let view;
  if (page === 'simulation') {
    view = (
      <SimulationPage
        user={user}
        onShowAuth={() => showAuth('simulation')}
        latestSimulation={latestSimulation}
        onSimulationComplete={handleSimulationComplete}
        onUseTrace={() => navigate('inference')}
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
      />
    );
  } else if (page === 'benchmarks') {
    view = (
      <BenchmarksPage
        user={user}
        onShowAuth={() => showAuth('benchmarks')}
        latestBenchmark={latestBenchmark}
        onBenchmarkComplete={handleBenchmarkComplete}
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
        onProfileCreated={loadProfiles}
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
      onSignOut={handleSignOut}
    >
      {authError && <div className="notice notice-error" role="alert">{authError}</div>}
      {view}
    </Layout>
  );
}
