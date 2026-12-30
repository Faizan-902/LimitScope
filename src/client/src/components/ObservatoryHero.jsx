import { useState } from 'react';

function LimiterSculpture() {
  return (
    <svg className="limiter-sculpture" viewBox="0 0 1000 900" fill="none" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id="metal-face" x1="0" y1="0" x2="115" y2="550" gradientUnits="userSpaceOnUse"><stop stopColor="#777c7d" /><stop offset=".12" stopColor="#34383a" /><stop offset=".4" stopColor="#171a1c" /><stop offset=".72" stopColor="#090b0d" /><stop offset="1" stopColor="#262a2c" /></linearGradient>
        <linearGradient id="metal-edge"><stop stopColor="#828789" /><stop offset=".12" stopColor="#393e40" /><stop offset=".38" stopColor="#111416" /><stop offset="1" stopColor="#050708" /></linearGradient>
        <linearGradient id="metal-top" x2="1" y2="1"><stop stopColor="#a0a3a2" /><stop offset=".4" stopColor="#555b5c" /><stop offset="1" stopColor="#1b1f21" /></linearGradient>
        <linearGradient id="metal-spine"><stop stopColor="#111517" /><stop offset=".45" stopColor="#616667" /><stop offset=".55" stopColor="#24292b" /><stop offset="1" stopColor="#080b0d" /></linearGradient>
        <radialGradient id="scene-light"><stop stopColor="#91918b" stopOpacity=".3" /><stop offset="1" stopColor="#08090a" stopOpacity="0" /></radialGradient>
        <linearGradient id="signal-beam"><stop stopColor="#ff5b21" stopOpacity="0" /><stop offset=".5" stopColor="#ff5b21" /><stop offset="1" stopColor="#ff5b21" stopOpacity="0" /></linearGradient>
        <filter id="metal-grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".65" numOctaves="2" stitchTiles="stitch" /><feColorMatrix type="saturate" values="0" /><feComponentTransfer><feFuncA type="linear" slope=".12" /></feComponentTransfer><feBlend in="SourceGraphic" mode="soft-light" /></filter>
      </defs>
      <ellipse cx="620" cy="440" rx="520" ry="490" fill="url(#scene-light)" />
      <g className="sculpture-object" filter="url(#metal-grain)">
        <path d="M390 164 790 75 867 678 461 814Z" fill="#030506" />
        <path d="M447 121 504 106 603 783 547 800Z" fill="url(#metal-spine)" />
        {[0, 1, 2, 3, 4, 5, 6].map((index) => (
          <g key={index} transform={`translate(${330 + index * 66} ${120 - index * 15}) rotate(-9)`}>
            <path d="M0 50 66 0 94 14 27 65Z" fill="url(#metal-top)" />
            <path d="M27 65 94 14 94 548 27 600Z" fill="url(#metal-face)" />
            <path d="M0 50 27 65 27 600 0 585Z" fill="url(#metal-edge)" />
            <path d="M27 65 94 14" stroke="#b7b9b6" strokeOpacity=".45" strokeWidth=".75" />
            <path d="M27 65V600" stroke="#858b8d" strokeOpacity=".2" />
            <path d="M32 489 89 446" stroke="#ff5b21" strokeOpacity={.1 + index * .09} />
          </g>
        ))}
        <path d="M434 710 846 600 851 636 439 749Z" fill="url(#metal-spine)" stroke="#5b6060" strokeOpacity=".25" />
        <path d="M460 746 821 649 817 666 461 764Z" fill="#080b0d" />
        <path d="M539 775 665 742 673 805 548 841Z" fill="url(#metal-spine)" />
        <path d="M548 841 673 805 708 825 581 865Z" fill="url(#metal-top)" />
      </g>
      <path d="M180 475H965" stroke="url(#signal-beam)" strokeWidth=".7" />
      <g className="signal-packet"><path d="M220 470V480M215 475H225" stroke="#ff5b21" strokeWidth="1.5" /></g>
      <g stroke="#ff5b21" strokeWidth="1"><path d="M603 455V469M603 481V495M583 475H597M609 475H623" /><rect x="600" y="472" width="6" height="6" /></g>
      <path d="M758 680H896V727" stroke="#858987" strokeOpacity=".35" />
      <text x="899" y="746" fill="#9b9d98" fontFamily="monospace" fontSize="11" textAnchor="end">OBSERVE / INFER / ADAPT</text>
    </svg>
  );
}

export function ObservatoryHero({ onNavigate, connection, profileCount }) {
  const [paused, setPaused] = useState(false);
  return (
    <section className={`observatory-hero ${paused ? 'motion-paused' : ''}`} aria-labelledby="observatory-title">
      <div className="hero-scene"><LimiterSculpture /></div>
      <div className="hero-readout"><span className="readout-slash">//</span><p>LIMITSCOPE / BEHAVIOR OBSERVATORY<br />REFERENCE MODELS: 05<br />EVIDENCE: OBSERVABLE REQUEST OUTCOMES<br />SERVICE: {connection.state === 'online' ? 'CONNECTED' : connection.state === 'checking' ? 'CHECKING' : 'UNAVAILABLE'}</p></div>
      <div className="hero-copy">
        <div className="hero-product-tag"><span>LIMITSCOPE</span><span>API INTELLIGENCE</span></div>
        <h1 id="observatory-title">Understand<br />the limit.<br />Control the flow.</h1>
        <p>Read the signals. Find the patterns. Turn API behavior into a better client policy.</p>
        <div className="hero-actions"><button type="button" className="button button-primary" onClick={() => onNavigate(profileCount > 0 ? 'inspect' : 'observations')}>{profileCount > 0 ? 'Inspect Registered API' : 'Register an API Profile'}<span aria-hidden="true">↗</span></button><button type="button" className="button button-secondary" onClick={() => onNavigate('simulation')}>Explore the simulation<span aria-hidden="true">↗</span></button></div>
      </div>
      <div className="hero-foot"><span>SIMULATION-FIRST. EVIDENCE-DRIVEN.</span><button type="button" className="motion-control" aria-pressed={paused} onClick={() => setPaused(!paused)}>{paused ? 'Play motion' : 'Pause motion'} <span aria-hidden="true">{paused ? '▷' : 'Ⅱ'}</span></button><a href="#investigation-workflow">Explore workspace <span aria-hidden="true">↓</span></a></div>
    </section>
  );
}
