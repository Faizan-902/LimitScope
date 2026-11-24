export function Notice({ tone = 'info', title, children, onRetry, role }) {
  return (
    <div className={`notice notice-${tone}`} role={role ?? (tone === 'error' ? 'alert' : 'status')}>
      <span className="notice-mark" aria-hidden="true">{tone === 'error' ? '!' : tone === 'success' ? '✓' : 'i'}</span>
      <div className="notice-copy">
        {title && <strong>{title}</strong>}
        <div>{children}</div>
      </div>
      {onRetry && <button className="button button-secondary notice-action" type="button" onClick={onRetry}>Try again</button>}
    </div>
  );
}

export function EmptyState({ title, children, action }) {
  return (
    <div className="empty-state" role="status">
      <span className="empty-mark" aria-hidden="true">—</span>
      <h3>{title}</h3>
      <p>{children}</p>
      {action && <div className="empty-action" style={{ marginTop: '14px' }}>{action}</div>}
    </div>
  );
}

export function PageHeader({ eyebrow, title, children, aside, headingLevel = 1 }) {
  const Heading = headingLevel === 2 ? 'h2' : 'h1';
  return (
    <header className="page-header">
      <div>
        {eyebrow && <p className="page-kicker">{eyebrow}</p>}
        <Heading>{title}</Heading>
        {children && <p className="page-description">{children}</p>}
      </div>
      {aside && <div className="page-header-aside">{aside}</div>}
    </header>
  );
}

export function SectionHeading({ title, detail, action }) {
  return (
    <div className="section-heading">
      <div>
        <h2>{title}</h2>
        {detail && <p>{detail}</p>}
      </div>
      {action}
    </div>
  );
}
