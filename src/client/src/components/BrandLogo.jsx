export function BrandLogo({ variant = 'dark', mode = 'full' }) {
  const iconOnly = mode === 'icon';
  return (
    <span className={`brand-logo brand-logo-${variant} ${iconOnly ? 'brand-logo-icon-only' : ''}`} role={iconOnly ? 'img' : undefined} aria-label={iconOnly ? 'LimitScope' : undefined}>
      <svg className="brand-logo-mark" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
        <path className="brand-logo-frame" d="M8 5v28h27" />
        <path className="brand-logo-flow" d="M9 14h13" />
        <path className="brand-logo-gate" d="M25 9v10" />
        <path className="brand-logo-exit" d="M28 14h6" />
      </svg>
      {iconOnly ? <span className="sr-only">LimitScope</span> : (
        <span className="brand-logo-wordmark">
          <span>LimitScope</span>
          <small>RATE LIMIT LAB</small>
        </span>
      )}
    </span>
  );
}
