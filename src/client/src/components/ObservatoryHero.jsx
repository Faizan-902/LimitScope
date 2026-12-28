import { useState } from 'react';
import { FixedWindowLimiter } from '../../../simulation/limiters/fixed-window.js';

export function ObservatoryHero({ onNavigate }) {
  const [limit, setLimit] = useState(4);
  const limiter = new FixedWindowLimiter({ limit, windowMs: 1000 });
  const burst = Array.from({ length: 8 }, () => limiter.process(0));
  const passed = burst.filter(item => item.accepted).length;
  return (
    <section className="start-guide" aria-labelledby="guide-title">
      <div>
        <p className="guide-tag">API RATE LIMITS</p>
        <h1 id="guide-title">Why did my API<br />reject a request?</h1>
        <p>Try a simulated burst or bring your own logs. Compare five rate-limit models and see how long to wait between requests.</p>
        <div className="guide-actions">
          <button className="button button-primary" onClick={() => onNavigate('simulation')}>Try a simulation <span aria-hidden="true">→</span></button>
          <button className="button button-secondary" onClick={() => onNavigate('observations')}>Import API logs</button>
        </div>
      </div>
      <div className="burst-demo">
        <div className="burst-title"><strong>Try it here</strong><span>Fixed window</span></div>
        <p>Eight requests arrive at once. Change the limit to see which ones get through.</p>
        <div className="burst-plot" aria-hidden="true">
          {burst.map(({ accepted }, i) => <span key={i} className={accepted ? 'allowed' : 'blocked'}>{accepted ? '✓' : '×'}<small>{i + 1}</small></span>)}
        </div>
        <div className="burst-result" role="status"><strong>{passed} accepted</strong> · {burst.length - passed} rejected {passed < burst.length && '(HTTP 429)'}</div>
        <label htmlFor="burst-limit">Requests allowed per second <b>{limit}</b></label>
        <input id="burst-limit" type="range" min="1" max="8" value={limit} onChange={event => setLimit(Number(event.target.value))} />
        <small>Runs in your browser. No account or API calls needed.</small>
      </div>
    </section>
  );
}
