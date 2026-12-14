import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Icon, type IconName } from './Icon'

export function Panel({
  icon,
  title,
  subtitle,
  actions,
  children,
  className,
  bodyClassName,
  expandable = true,
  collapseKey,
}: {
  icon: IconName
  title: string
  subtitle?: ReactNode
  actions?: ReactNode
  children: ReactNode
  className?: string
  bodyClassName?: string
  expandable?: boolean
  collapseKey?: string
}) {
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setExpanded(false) }, [collapseKey])
  const content = (
    <section className={`panel ${className ?? ''}`}>
      <header className="panel-head">
        <Icon name={icon} size={17} className="panel-icon" />
        <h2 className="panel-title">{title}</h2>
        {subtitle ? <span className="panel-subtitle">{subtitle}</span> : null}
        <div className="panel-actions">{actions}
          {expandable ? <button type="button" className="icon-btn panel-expand" autoFocus={expanded} aria-expanded={expanded} aria-label={expanded ? `Collapse ${title}` : `Expand ${title} details`} title={expanded ? 'Return to workbench' : 'Expand details'} onClick={() => setExpanded(v => !v)}>
            <Icon name={expanded ? 'collapse' : 'expand'} size={18} />
          </button> : null}
        </div>
      </header>
      <div className={`panel-body ${bodyClassName ?? ''}`}>{children}</div>
    </section>
  )
  if (!expanded) return content
  return <>
    <section className="panel panel-placeholder"><p>{title} · Details expanded</p></section>
    {createPortal(<div className="panel-overlay" onMouseDown={e => { if (e.target === e.currentTarget) setExpanded(false) }}>
      <div className="panel-focus" role="dialog" aria-modal="true" aria-label={title} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setExpanded(false) } }}>
        {content}
      </div>
    </div>, document.body)}
  </>
}

export function EmptyState({ icon = 'search', title, hint }: { icon?: IconName; title: string; hint?: string }) {
  return (
    <div className="empty-state">
      <Icon name={icon} size={20} />
      <p className="empty-title">{title}</p>
      {hint ? <p className="empty-hint">{hint}</p> : null}
    </div>
  )
}

export function Drawer({ open, title, onClose, children, wide }: { open: boolean; title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  if (!open) return null
  return createPortal(
    <div className="drawer-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose() }}>
      <aside className={`drawer ${wide ? 'drawer-wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose() } }}>
        <header className="drawer-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn" autoFocus onClick={onClose} aria-label="Close">
            <Icon name="close" size={14} />
          </button>
        </header>
        <div className="drawer-body">{children}</div>
      </aside>
    </div>, document.body
  )
}
