import { useWorkbench } from './WorkbenchContext'
import { Icon } from '../components/common/Icon'
import { WorkspaceContextBar } from './WorkspaceContextBar'

export function TopBar() {
  const { page, setPage } = useWorkbench()
  const tabs = [
    { id: 'traces', label: 'Trace Graph', icon: 'database' },
    { id: 'execution', label: 'Execution', icon: 'workflow' },
    { id: 'library', label: 'Skill', icon: 'skill' },
  ] as const

  return (
    <header className="workspace-nav">
      <div className="topbar-brand">
        <Icon name="logo" size={22} className="panel-icon" />
        <span className="brand-name">TraceRace</span>
      </div>
      <nav role="tablist" aria-label="Main navigation" className="workspace-tabs">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`${tab.id}-tab`}
            aria-controls={`${tab.id}-page`}
            aria-selected={page === tab.id}
            tabIndex={page === tab.id ? 0 : -1}
            className={`workspace-tab ${page === tab.id ? 'is-active' : ''}`}
            onClick={() => setPage(tab.id)}
            onKeyDown={(event) => {
              if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
                : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
              setPage(tabs[next].id)
              document.getElementById(`${tabs[next].id}-tab`)?.focus()
            }}
          >
            <Icon name={tab.icon} size={16} />
            {tab.label}
          </button>
        ))}
      </nav>
      <WorkspaceContextBar />
    </header>
  )
}
